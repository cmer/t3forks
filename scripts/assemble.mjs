#!/usr/bin/env node
/**
 * Assembles an upstream T3 Code release tag plus all configured fork branches
 * and direct upstream PRs from branches.json, using automatic merge rules for
 * pnpm-lock.yaml and i18n JSON translation files.
 *
 * Usage:
 *   node scripts/assemble.mjs --workdir <dir> [--manifest branches.json] [--tag v0.1.17] [--version 0.1.1700] [--label "custom"] [--fingerprint <hex>]
 */

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

function parseArgs(argv) {
  const args = {
    manifestPath: path.join(rootDir, "branches.json"),
    workdir: path.join(rootDir, "work/t3code"),
    tag: "",
    version: "",
    fingerprint: "",
    label: null,
    outDir: path.join(rootDir, "work/meta"),
    only: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--manifest") args.manifestPath = path.resolve(argv[++i]);
    else if (arg === "--workdir") args.workdir = path.resolve(argv[++i]);
    else if (arg === "--tag") args.tag = argv[++i];
    else if (arg === "--version") args.version = argv[++i];
    else if (arg === "--fingerprint") args.fingerprint = argv[++i];
    else if (arg === "--label") args.label = (argv[++i] || "").trim();
    else if (arg === "--out-dir") args.outDir = path.resolve(argv[++i]);
    else if (arg === "--only") {
      args.only = new Set(argv[++i].split(",").map((s) => s.trim()).filter(Boolean));
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

function run(cmd, args, { cwd, allowFail = false, stdio = "pipe" } = {}) {
  const res = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (!allowFail && res.status !== 0) {
    const detail = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(" ")}\n${detail}`);
  }
  return res;
}

function git(cwd, args, opts = {}) {
  return run("git", args, { cwd, ...opts });
}

async function ghApi(endpoint) {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "t3forks-assembler",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`https://api.github.com/${endpoint}`, { headers });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub API ${res.status} on ${endpoint}`);
  return res.json();
}

async function resolveLatestStableTag(upstreamRepo) {
  const releases = await ghApi(`repos/${upstreamRepo}/releases?per_page=30`);
  const match = releases.find(
    (r) => !r.draft && !r.prerelease && /^v\d+\.\d+\.\d+$/.test(r.tag_name),
  );
  if (!match) throw new Error(`No stable release found in ${upstreamRepo}`);
  return match.tag_name;
}

function setupMergeDrivers(workdir) {
  const mergeJsonScript = path.join(__dirname, "merge-json.mjs");

  git(workdir, ["config", "user.name", "t3forks"]);
  git(workdir, ["config", "user.email", "t3forks@users.noreply.github.com"]);
  git(workdir, ["config", "merge.ours.name", "Always keep upstream version"]);
  git(workdir, ["config", "merge.ours.driver", "true"]);
  git(workdir, ["config", "merge.json-merge.name", "3-way JSON object merge"]);
  git(workdir, ["config", "merge.json-merge.driver", `node "${mergeJsonScript}" %O %A %B %P`]);

  const infoDir = path.join(workdir, ".git/info");
  fs.mkdirSync(infoDir, { recursive: true });
  const attributes = [
    "pnpm-lock.yaml merge=ours",
    "**/translations/*.json merge=json-merge",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(infoDir, "attributes"), attributes, "utf8");
}

function unmergedFiles(workdir) {
  const out = git(workdir, ["diff", "--name-only", "--diff-filter=U"]).stdout.trim();
  return out ? out.split("\n").filter(Boolean) : [];
}

function cherryPickCommit(workdir, sha, entryLabel) {
  const subject = git(workdir, ["show", "-s", "--format=%s", sha]).stdout.trim();
  console.log(`  Cherry-picking ${sha.slice(0, 8)}: ${subject}`);

  const cp = git(workdir, ["cherry-pick", sha], { allowFail: true });
  if (cp.status === 0) {
    return { sha, shortSha: sha.slice(0, 8), subject, status: "applied" };
  }

  const combinedErr = `${cp.stdout || ""}\n${cp.stderr || ""}`;
  const conflicts = unmergedFiles(workdir);

  if (
    conflicts.length === 0 &&
    (combinedErr.includes("previous cherry-pick is now empty") ||
      combinedErr.includes("nothing to commit"))
  ) {
    console.log(`  Skipping ${sha.slice(0, 8)} (already applied upstream)`);
    git(workdir, ["cherry-pick", "--skip"], { allowFail: true });
    return { sha, shortSha: sha.slice(0, 8), subject, status: "already-upstream" };
  }

  if (conflicts.length === 1 && conflicts[0] === "pnpm-lock.yaml") {
    console.log("  Auto-resolving pnpm-lock.yaml with upstream copy");
    git(workdir, ["checkout", "--ours", "pnpm-lock.yaml"]);
    git(workdir, ["add", "pnpm-lock.yaml"]);
    const cont = git(workdir, ["cherry-pick", "--continue", "--no-edit"], { allowFail: true });
    if (cont.status === 0) {
      return { sha, shortSha: sha.slice(0, 8), subject, status: "applied" };
    }
  }

  if (conflicts.length === 0) {
    git(workdir, ["cherry-pick", "--abort"], { allowFail: true });
    throw new Error(
      `git cherry-pick failed unexpectedly for ${entryLabel} commit ${sha.slice(0, 8)}:\n${combinedErr.trim()}`,
    );
  }

  const remainingConflicts = unmergedFiles(workdir);
  const diffPreview = git(workdir, ["diff"], { allowFail: true }).stdout.slice(0, 12000);
  git(workdir, ["cherry-pick", "--abort"], { allowFail: true });

  const error = new Error(
    `Merge conflict applying ${entryLabel} commit ${sha.slice(0, 8)} (${subject})`,
  );
  error.conflictDetails = {
    branch: entryLabel,
    sha,
    shortSha: sha.slice(0, 8),
    subject,
    files: remainingConflicts,
    diffPreview,
  };
  throw error;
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

function formatEntryLabel(item) {
  if (item.isDirectPr) return `PR #${item.upstreamPr}`;
  return `${item.repo}:${item.ref}`;
}

function formatConflictReport({ upstreamRepo, upstreamTag, builderRepo, details }) {
  const repoDisplay = builderRepo || "<your-user>/t3code-builds";
  const conflictKey = `${upstreamTag}:${details.shortSha}`;
  const meta = {
    upstreamRepo,
    upstreamTag,
    builderRepo: builderRepo || null,
    source: details.branch,
    repo: details.repo,
    ref: details.ref,
    isDirectPr: details.isDirectPr,
    upstreamPr: details.upstreamPr ?? null,
    branchTip: details.branchTip ?? null,
    commitSha: details.sha,
    shortSha: details.shortSha,
    subject: details.subject,
    files: details.files,
  };

  const fileListInline = details.files.map((f) => `\`${f}\``).join(", ") || "reported conflicted files";

  const agentPrompt = details.isDirectPr
    ? [
        `Resolve the T3Forks merge conflict for upstream PR \`${upstreamRepo}#${details.upstreamPr}\` against \`${upstreamRepo}@${upstreamTag}\`.`,
        "",
        `This entry tracks an upstream PR directly rather than a fork branch. In \`${repoDisplay}\`, pick one:`,
        `1. Set \`"enabled": false\` on PR #${details.upstreamPr} in \`branches.json\`, verify \`GH_TOKEN="$(gh auth token)" node scripts/assemble.mjs --tag ${upstreamTag}\`, commit, and push so the remaining branches can ship until the PR author rebases.`,
        `2. Or fork \`${upstreamRepo}\`, rebase \`refs/pull/${details.upstreamPr}/head\` onto \`${upstreamTag}\`, run tests for the touched files, verify \`assemble.mjs --tag ${upstreamTag}\`, and update \`branches.json\` to point to your fork branch.`,
        `3. Comment on this issue with what you changed. The workflow will auto-close this issue once the next build publishes.`,
      ].join("\n")
    : [
        `Resolve the T3Forks merge conflict for \`${details.repo}:${details.ref}\` against \`${upstreamRepo}@${upstreamTag}\`.`,
        "",
        `1. Clone \`https://github.com/${details.repo}.git\` into a fresh working directory and check out \`${details.ref}\`.`,
        `2. Add \`https://github.com/${upstreamRepo}.git\` as \`upstream\`, fetch \`refs/tags/${upstreamTag}\`, and rebase \`${details.ref}\` onto \`${upstreamTag}\`.`,
        `3. Resolve the conflict in ${fileListInline} while preserving the intended behavior of commit \`${details.shortSha}\` ("${details.subject}").`,
        `4. Run the relevant unit tests, formatter, and typecheck for the touched packages.`,
        `5. Clone or open \`${repoDisplay}\` and verify assembly cleanly with: \`GH_TOKEN="$(gh auth token)" node scripts/assemble.mjs --tag ${upstreamTag} --workdir /tmp/t3forks-verify --out-dir /tmp/t3forks-verify-meta\`.`,
        `6. Push the rebased branch with \`git push --force-with-lease origin ${details.ref}\`.`,
        `7. Trigger a rebuild with \`gh workflow run build.yml --repo ${repoDisplay}\` and comment on this issue with the new commit SHA and test results. The workflow will auto-close this issue once the build publishes.`,
      ].join("\n");

  const lines = [
    `# Merge conflict building against \`${upstreamTag}\``,
    "",
    `- **Source:** \`${details.branch}\``,
    `- **Commit:** \`${details.sha}\` (${details.subject})`,
    "- **Conflicting files:**",
    ...details.files.map((f) => `  - \`${f}\``),
    "",
    "## Fix with a coding agent",
    "",
    "Paste this prompt into T3 Code, Claude Code, or Codex, or let a scheduled T3 Code task pick up open `merge-conflict` issues automatically:",
    "",
    "```text",
    agentPrompt,
    "```",
    "",
    "## Conflict diff preview",
    "",
    "```diff",
    details.diffPreview,
    "```",
    "",
    `<!-- t3forks-conflict-key:${conflictKey} -->`,
    `<!-- t3forks-conflict:${JSON.stringify(meta)} -->`,
    "",
  ];

  return {
    markdown: lines.join("\n"),
    meta: { ...meta, conflictKey },
  };
}

function formatReleaseNotes({
  upstreamRepo,
  upstreamTag,
  upstreamSha,
  buildLabel,
  customVersion,
  fingerprint,
  branches,
}) {
  const lines = [];
  lines.push(
    `Custom T3 Code macOS arm64 build based on \`${upstreamRepo}@${upstreamTag}\` (\`${upstreamSha.slice(0, 8)}\`).`,
  );
  lines.push("");
  lines.push("### Included changes");
  lines.push("");
  lines.push("| Source | Status | Commits | Notes |");
  lines.push("| --- | --- | --- | --- |");

  for (const item of branches) {
    const label = item.isDirectPr
      ? `[\`${upstreamRepo}#${item.upstreamPr}\`](https://github.com/${upstreamRepo}/pull/${item.upstreamPr})`
      : `\`${item.repo}:${item.ref}\`${item.upstreamPr ? ` ([PR #${item.upstreamPr}](https://github.com/${upstreamRepo}/pull/${item.upstreamPr}))` : ""}`;
    const commitList =
      item.appliedCommits.length > 0
        ? item.appliedCommits.map((c) => `\`${c.shortSha}\``).join(", ")
        : "none";
    lines.push(`| ${label} | ${item.status} | ${commitList} | ${item.notes || ""} |`);
  }

  const skippedMerged = branches.filter((s) => s.status === "skipped-merged-upstream");
  if (skippedMerged.length > 0) {
    lines.push("");
    lines.push("### Merged upstream");
    lines.push("");
    for (const item of skippedMerged) {
      lines.push(
        `- \`${formatEntryLabel(item)}\` (PR #${item.upstreamPr}) is now in \`${upstreamTag}\` and can be removed from \`branches.json\`.`,
      );
    }
  }

  lines.push("");
  lines.push(`- Upstream release: https://github.com/${upstreamRepo}/releases/tag/${upstreamTag}`);
  if (customVersion) {
    lines.push(`- Custom version: \`${customVersion}\``);
  }
  if (buildLabel && buildLabel.toLowerCase() !== "none") {
    lines.push(`- About label: \`${buildLabel}\``);
  }
  if (fingerprint) {
    lines.push("");
    lines.push(`<!-- build-fingerprint:${fingerprint} -->`);
  }

  return lines.join("\n") + "\n";
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const manifest = JSON.parse(fs.readFileSync(args.manifestPath, "utf8"));
  const upstreamRepo = manifest.upstream;
  const upstreamTag = args.tag || (await resolveLatestStableTag(upstreamRepo));
  const buildLabel =
    args.label !== null
      ? args.label
      : process.env.CUSTOM_BUILD_LABEL !== undefined && process.env.CUSTOM_BUILD_LABEL.trim() !== ""
        ? process.env.CUSTOM_BUILD_LABEL.trim()
        : (manifest.buildLabel || "").trim();

  fs.mkdirSync(args.outDir, { recursive: true });
  if (fs.existsSync(args.workdir)) {
    fs.rmSync(args.workdir, { recursive: true, force: true });
  }
  fs.mkdirSync(path.dirname(args.workdir), { recursive: true });

  console.log(`[assemble] Cloning ${upstreamRepo} at ${upstreamTag} (blobless partial clone)...`);
  const upstreamUrl = `https://github.com/${upstreamRepo}.git`;

  run("git", ["init", args.workdir]);
  git(args.workdir, ["remote", "add", "upstream", upstreamUrl]);
  git(args.workdir, ["config", "remote.upstream.promisor", "true"]);
  git(args.workdir, ["config", "remote.upstream.partialclonefilter", "blob:none"]);

  git(args.workdir, [
    "fetch",
    "--filter=blob:none",
    "--no-tags",
    "upstream",
    `refs/tags/${upstreamTag}:refs/tags/${upstreamTag}`,
    "refs/heads/main:refs/remotes/upstream/main",
  ]);

  // Exclude vendored .repos/ gitlinks just like upstream CI.
  git(args.workdir, ["sparse-checkout", "set", "--no-cone", "/*", "!/.repos/"]);
  git(args.workdir, ["checkout", "-B", "custom-build", `refs/tags/${upstreamTag}`]);

  const upstreamSha = git(args.workdir, ["rev-parse", "HEAD"]).stdout.trim();
  console.log(`[assemble] Base ${upstreamTag} is ${upstreamSha.slice(0, 8)}`);

  setupMergeDrivers(args.workdir);

  const summary = [];
  let lockfileTouched = false;

  try {
    for (const entry of manifest.branches) {
      const isDirectPr = !entry.repo && !entry.ref && Boolean(entry.upstreamPr);
      if (!isDirectPr && (!entry.repo || !entry.ref)) {
        throw new Error(
          `Invalid entry in branches.json: specify either { repo, ref } or { upstreamPr }. Got: ${JSON.stringify(entry)}`,
        );
      }

      const key = isDirectPr ? `pr-${entry.upstreamPr}` : entry.ref;
      const label = isDirectPr ? `${upstreamRepo}#${entry.upstreamPr}` : `${entry.repo}:${entry.ref}`;

      if (entry.enabled === false || (args.only && !args.only.has(key) && !args.only.has(String(entry.upstreamPr || "")))) {
        console.log(`\n[assemble] Skipping ${label} (disabled)`);
        summary.push({
          ...entry,
          isDirectPr,
          status: "disabled",
          appliedCommits: [],
        });
        continue;
      }

      console.log(`\n[assemble] Processing ${label}...`);

      if (entry.upstreamPr) {
        const pr = await ghApi(`repos/${upstreamRepo}/pulls/${entry.upstreamPr}`);
        if (pr?.merged_at && pr.merge_commit_sha) {
          const isAncestor = git(
            args.workdir,
            ["merge-base", "--is-ancestor", pr.merge_commit_sha, upstreamSha],
            { allowFail: true },
          );
          if (isAncestor.status === 0) {
            console.log(`[assemble] PR #${entry.upstreamPr} is already in ${upstreamTag}, skipping.`);
            summary.push({
              ...entry,
              isDirectPr,
              status: "skipped-merged-upstream",
              appliedCommits: [],
            });
            continue;
          }
        }
      }

      const fetchUrl = isDirectPr ? upstreamUrl : `https://github.com/${entry.repo}.git`;
      const fetchRef = isDirectPr ? `refs/pull/${entry.upstreamPr}/head` : `refs/heads/${entry.ref}`;

      git(args.workdir, ["fetch", "--filter=blob:none", "--no-tags", fetchUrl, fetchRef]);
      const branchTip = git(args.workdir, ["rev-parse", "FETCH_HEAD"]).stdout.trim();

      const revListRaw = git(args.workdir, [
        "rev-list",
        "--reverse",
        "--no-merges",
        branchTip,
        "--not",
        upstreamSha,
        "refs/remotes/upstream/main",
      ]).stdout.trim();

      const excludePrefixes = (entry.excludeCommits || []).map((s) => s.toLowerCase());
      const commits = (revListRaw ? revListRaw.split("\n") : []).filter((sha) => {
        const excluded = excludePrefixes.some((p) => sha.toLowerCase().startsWith(p));
        if (excluded) {
          console.log(`  Excluding ${sha.slice(0, 8)} (listed in excludeCommits)`);
        }
        return !excluded;
      });

      if (commits.length === 0) {
        console.log(`[assemble] No unique commits left on ${label}, skipping.`);
        summary.push({
          ...entry,
          isDirectPr,
          branchTip,
          status: "no-unique-commits",
          appliedCommits: [],
        });
        continue;
      }

      const appliedCommits = [];
      for (const sha of commits) {
        const touchedFiles = git(args.workdir, [
          "diff-tree",
          "--no-commit-id",
          "--name-only",
          "-r",
          sha,
        ]).stdout;
        if (/package\.json|pnpm-lock\.yaml/.test(touchedFiles)) {
          lockfileTouched = true;
        }
        try {
          const res = cherryPickCommit(args.workdir, sha, label);
          if (res.status === "applied") {
            appliedCommits.push(res);
          }
        } catch (err) {
          if (err.conflictDetails) {
            err.conflictDetails = {
              ...err.conflictDetails,
              repo: isDirectPr ? upstreamRepo : entry.repo,
              ref: isDirectPr ? `pull/${entry.upstreamPr}/head` : entry.ref,
              isDirectPr,
              upstreamPr: entry.upstreamPr ?? null,
              branchTip,
            };
          }
          throw err;
        }
      }

      summary.push({
        ...entry,
        isDirectPr,
        branchTip,
        status: appliedCommits.length > 0 ? "applied" : "already-upstream",
        appliedCommits,
      });
    }
  } catch (err) {
    if (err.conflictDetails) {
      const reportPath = path.join(args.outDir, "conflict-report.md");
      const metaPath = path.join(args.outDir, "conflict-meta.json");
      const builderRepo = inferBuilderRepo();
      const { markdown, meta } = formatConflictReport({
        upstreamRepo,
        upstreamTag,
        builderRepo,
        details: err.conflictDetails,
      });
      fs.writeFileSync(reportPath, markdown, "utf8");
      fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n", "utf8");
      console.error(`[assemble] Conflict report written to ${reportPath}`);
    }
    throw err;
  }

  console.log("\n[assemble] Applying macOS signing compatibility patch...");
  execFileSync("node", [path.join(__dirname, "patch-signing.mjs"), args.workdir], {
    stdio: "inherit",
  });

  const appliedDisplayNames = summary
    .filter((item) => item.status === "applied")
    .map((item) => (item.isDirectPr ? `PR #${item.upstreamPr}` : item.ref));

  if (buildLabel && buildLabel.toLowerCase() !== "none") {
    console.log(`\n[assemble] Applying custom About branding ("${buildLabel}")...`);
    execFileSync(
      "node",
      [
        path.join(__dirname, "patch-about.mjs"),
        args.workdir,
        "--label",
        buildLabel,
        "--upstream-tag",
        upstreamTag,
        "--branches",
        appliedDisplayNames.join(","),
      ],
      { stdio: "inherit" },
    );
  }

  const buildManifest = {
    upstreamRepo,
    upstreamTag,
    upstreamSha,
    buildLabel: buildLabel || null,
    customVersion: args.version || null,
    fingerprint: args.fingerprint || null,
    lockfileTouched,
    assembledAt: new Date().toISOString(),
    branches: summary,
  };

  const manifestPath = path.join(args.outDir, "build-manifest.json");
  const notesPath = path.join(args.outDir, "release-notes.md");

  fs.writeFileSync(manifestPath, JSON.stringify(buildManifest, null, 2) + "\n", "utf8");
  fs.writeFileSync(notesPath, formatReleaseNotes(buildManifest), "utf8");

  console.log(`\n[assemble] Done! Manifest: ${manifestPath}`);
  console.log(`[assemble] Release notes: ${notesPath}`);
  console.log(`[assemble] Lockfile refresh needed: ${lockfileTouched}`);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
