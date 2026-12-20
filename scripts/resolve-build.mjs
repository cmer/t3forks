#!/usr/bin/env node
/**
 * Resolves the target upstream release, checks each fork branch or upstream PR
 * in branches.json, computes a build fingerprint, and determines the next
 * semver custom version.
 *
 * Writes GitHub Actions outputs when GITHUB_OUTPUT is set, and prints JSON to stdout.
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

function parseArgs(argv) {
  const args = { manifestPath: path.join(rootDir, "branches.json") };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--manifest") args.manifestPath = path.resolve(argv[++i]);
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  return args;
}

function inferBuilderRepo() {
  if (process.env.BUILDER_REPO) return process.env.BUILDER_REPO.trim();
  if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY.trim();
  try {
    const remote = execFileSync("git", ["remote", "get-url", "origin"], {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const match = remote.match(/github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/);
    if (match) return match[1];
  } catch {
    // Ignore when running outside a git checkout.
  }
  return "";
}

const cliArgs = parseArgs(process.argv.slice(2));
const manifest = JSON.parse(fs.readFileSync(cliArgs.manifestPath, "utf8"));

const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";
const builderRepo = inferBuilderRepo();
const upstreamTagOverride = (process.env.UPSTREAM_TAG || "").trim();
const forceRebuild = process.env.FORCE_REBUILD === "true";
const buildLabel =
  process.env.CUSTOM_BUILD_LABEL !== undefined && process.env.CUSTOM_BUILD_LABEL.trim() !== ""
    ? process.env.CUSTOM_BUILD_LABEL.trim()
    : (manifest.buildLabel || "").trim();

async function ghApi(endpoint, { allow404 = false } = {}) {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "t3forks-orchestrator",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const url = endpoint.startsWith("https://") ? endpoint : `https://api.github.com/${endpoint}`;
  const res = await fetch(url, { headers });
  if (allow404 && res.status === 404) return null;
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`GitHub API ${res.status} for ${endpoint}: ${body.slice(0, 300)}`);
  }
  return res.json();
}

async function resolveUpstreamTag() {
  if (upstreamTagOverride) {
    const normalized = upstreamTagOverride.startsWith("v")
      ? upstreamTagOverride
      : `v${upstreamTagOverride}`;
    const release = await ghApi(`repos/${manifest.upstream}/releases/tags/${normalized}`, {
      allow404: true,
    });
    return {
      tag: normalized,
      publishedAt: release?.published_at ?? null,
    };
  }

  const releases = await ghApi(`repos/${manifest.upstream}/releases?per_page=30`);
  const wantNightly = manifest.track === "nightly";
  const match = releases.find((r) => {
    if (r.draft) return false;
    if (wantNightly) return r.prerelease && /-nightly\./.test(r.tag_name);
    return !r.prerelease && /^v\d+\.\d+\.\d+$/.test(r.tag_name);
  });

  if (!match) {
    throw new Error(`Could not find a ${manifest.track} release in ${manifest.upstream}`);
  }

  return {
    tag: match.tag_name,
    publishedAt: match.published_at,
  };
}

function parseSemver(tag) {
  const m = tag.match(/^v?(\d+)\.(\d+)\.(\d+)$/);
  if (!m) {
    throw new Error(`Upstream tag "${tag}" is not a standard vX.Y.Z stable semver tag.`);
  }
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
  };
}

async function main() {
  const upstream = await resolveUpstreamTag();
  const baseSemver = parseSemver(upstream.tag);

  const tagCommit = await ghApi(`repos/${manifest.upstream}/commits/${upstream.tag}`);
  const upstreamSha = tagCommit.sha;

  const resolvedBranches = [];
  for (const entry of manifest.branches) {
    if (entry.enabled === false) {
      continue;
    }

    const isDirectPr = !entry.repo && !entry.ref && Boolean(entry.upstreamPr);
    if (!isDirectPr && (!entry.repo || !entry.ref)) {
      throw new Error(
        `Invalid entry in branches.json: specify either { repo, ref } or { upstreamPr }. Got: ${JSON.stringify(entry)}`,
      );
    }

    let prMerged = false;
    let prState = null;
    let prHeadSha = null;

    if (entry.upstreamPr) {
      const pr = await ghApi(`repos/${manifest.upstream}/pulls/${entry.upstreamPr}`, {
        allow404: true,
      });
      if (!pr && isDirectPr) {
        throw new Error(`Upstream PR #${entry.upstreamPr} not found in ${manifest.upstream}`);
      }
      if (pr) {
        prState = pr.state;
        prHeadSha = pr.head?.sha ?? null;
        if (pr.merged_at) {
          if (pr.merge_commit_sha) {
            const cmp = await ghApi(
              `repos/${manifest.upstream}/compare/${pr.merge_commit_sha}...${upstreamSha}`,
              { allow404: true },
            );
            prMerged = cmp?.status === "ahead" || cmp?.status === "identical";
          } else {
            prMerged = true;
          }
        }
      }
    }

    let sha = prHeadSha;
    if (!isDirectPr) {
      const branchCommit = await ghApi(
        `repos/${entry.repo}/commits/${encodeURIComponent(entry.ref)}`,
      );
      sha = branchCommit.sha;
    }

    resolvedBranches.push({
      repo: entry.repo ?? manifest.upstream,
      ref: entry.ref ?? `pull/${entry.upstreamPr}/head`,
      isDirectPr,
      sha,
      upstreamPr: entry.upstreamPr ?? null,
      prState,
      prMerged,
      excludeCommits: entry.excludeCommits ?? [],
      notes: entry.notes ?? "",
    });
  }

  const fingerprintPayload = {
    upstream: manifest.upstream,
    upstreamTag: upstream.tag,
    upstreamSha,
    buildLabel,
    branches: resolvedBranches.map((b) => ({
      repo: b.repo,
      ref: b.ref,
      sha: b.sha,
      prMerged: b.prMerged,
      excludeCommits: b.excludeCommits,
    })),
  };

  const fingerprint = crypto
    .createHash("sha256")
    .update(JSON.stringify(fingerprintPayload))
    .digest("hex")
    .slice(0, 16);

  const existingReleases = builderRepo
    ? ((await ghApi(`repos/${builderRepo}/releases?per_page=50`, { allow404: true })) ?? [])
    : [];

  const alreadyBuiltRelease = existingReleases.find((r) =>
    (r.body || "").includes(`<!-- build-fingerprint:${fingerprint} -->`),
  );

  // Encode custom revisions as major.minor.(patch * 100 + rev) so every build
  // is a strictly increasing non-prerelease semver tag for electron-updater.
  const patchBase = baseSemver.patch * 100;
  let maxRev = -1;
  const tagPrefix = `v${baseSemver.major}.${baseSemver.minor}.`;
  for (const rel of existingReleases) {
    if (!rel.tag_name.startsWith(tagPrefix)) continue;
    const patchNum = Number(rel.tag_name.slice(tagPrefix.length));
    if (!Number.isInteger(patchNum)) continue;
    if (patchNum >= patchBase && patchNum < patchBase + 100) {
      maxRev = Math.max(maxRev, patchNum - patchBase);
    }
  }

  const nextRev = maxRev + 1;
  if (nextRev >= 100) {
    throw new Error(`Exceeded 100 custom revisions for ${upstream.tag}`);
  }

  const customVersion = `${baseSemver.major}.${baseSemver.minor}.${patchBase + nextRev}`;
  const customTag = `v${customVersion}`;
  const hasConfiguredBranches = Array.isArray(manifest.branches) && manifest.branches.length > 0;
  const skipReason =
    !hasConfiguredBranches && !forceRebuild
      ? "branches.json has no entries yet; add a branch or upstreamPr, or trigger with force_rebuild=true"
      : alreadyBuiltRelease && !forceRebuild
        ? `already built as ${alreadyBuiltRelease.tag_name}`
        : null;
  const shouldBuild = forceRebuild || (hasConfiguredBranches && !alreadyBuiltRelease);

  const result = {
    upstreamRepo: manifest.upstream,
    builderRepo: builderRepo || null,
    upstreamTag: upstream.tag,
    upstreamSha,
    buildLabel,
    customVersion,
    customTag,
    fingerprint,
    shouldBuild,
    skipReason,
    alreadyBuiltTag: alreadyBuiltRelease?.tag_name ?? null,
    branches: resolvedBranches,
  };

  if (process.env.GITHUB_OUTPUT) {
    const lines = [
      `upstream_tag=${result.upstreamTag}`,
      `upstream_sha=${result.upstreamSha}`,
      `build_label=${result.buildLabel}`,
      `custom_version=${result.customVersion}`,
      `custom_tag=${result.customTag}`,
      `fingerprint=${result.fingerprint}`,
      `should_build=${result.shouldBuild}`,
      `skip_reason=${result.skipReason ?? ""}`,
      `already_built_tag=${result.alreadyBuiltTag ?? ""}`,
    ];
    fs.appendFileSync(process.env.GITHUB_OUTPUT, lines.join("\n") + "\n", "utf8");
  }

  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
