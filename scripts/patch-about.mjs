#!/usr/bin/env node
/**
 * Patches T3 Code's two About surfaces (macOS About panel and Settings > About)
 * to display a configurable custom build label, upstream tag, and included
 * branches without altering APP_VERSION or package.json semver.
 *
 * Usage:
 *   node scripts/patch-about.mjs <t3code-workdir> --label "my custom build" --upstream-tag v0.1.17 --branches "a,b"
 */

import fs from "node:fs";
import path from "node:path";

function parseArgs(argv) {
  const workdir = argv[0];
  if (!workdir) {
    console.error("Usage: patch-about.mjs <t3code-workdir> --label <label> --upstream-tag <tag> [--branches <csv>]");
    process.exit(1);
  }
  const args = { workdir, label: "", upstreamTag: "", branches: [] };
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--label") args.label = (argv[++i] || "").trim();
    else if (arg === "--upstream-tag") args.upstreamTag = (argv[++i] || "").trim();
    else if (arg === "--branches") {
      args.branches = (argv[++i] || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

const { workdir, label, upstreamTag, branches } = parseArgs(process.argv.slice(2));

if (!label || label.toLowerCase() === "none") {
  console.log("[patch-about] No custom build label configured, skipping.");
  process.exit(0);
}

// 1. Patch macOS native About panel in apps/desktop/src/app/DesktopAppIdentity.ts
const desktopIdentityPath = path.join(workdir, "apps/desktop/src/app/DesktopAppIdentity.ts");
const desktopSource = fs.readFileSync(desktopIdentityPath, "utf8");

const desktopTarget = `    yield* electronApp.setAboutPanelOptions({
      applicationName: environment.displayName,
      applicationVersion: environment.appVersion,
      version: Option.getOrElse(commitHash, () => "unknown"),
    });`;

const creditsLines = [
  `Custom build: ${label}`,
  ...(upstreamTag ? [`Upstream: ${upstreamTag}`] : []),
  ...(branches.length > 0 ? ["Included changes:", ...branches.map((b) => `- ${b}`)] : []),
];
const creditsText = creditsLines.join("\n");
const versionPrefix = upstreamTag ? `${upstreamTag} · ` : "";

const desktopReplacement = `    yield* electronApp.setAboutPanelOptions({
      applicationName: environment.displayName,
      applicationVersion: \`\${environment.appVersion} (${label.replace(/[`$\\]/g, "\\$&")})\`,
      version: \`${versionPrefix.replace(/[`$\\]/g, "\\$&")}\${Option.getOrElse(commitHash, () => "unknown")}\`,
      credits: ${JSON.stringify(creditsText)},
    });`;

if (!desktopSource.includes(desktopTarget)) {
  console.error(`[patch-about] Could not find setAboutPanelOptions block in ${desktopIdentityPath}`);
  process.exit(1);
}

fs.writeFileSync(desktopIdentityPath, desktopSource.replace(desktopTarget, desktopReplacement), "utf8");
console.log(`[patch-about] Patched ${desktopIdentityPath}`);

// 2. Patch in-app Settings > About in apps/web/src/components/settings/AboutVersionTitle.tsx
const webAboutPath = path.join(workdir, "apps/web/src/components/settings/AboutVersionTitle.tsx");
const webSource = fs.readFileSync(webAboutPath, "utf8");

const webTarget = `      </code>
    </span>`;

const badgeText = upstreamTag ? `${label} · upstream ${upstreamTag}` : label;
const webReplacement = `      </code>
      <span className="text-2xs text-muted-foreground">${badgeText}</span>
    </span>`;

if (!webSource.includes(webTarget)) {
  console.error(`[patch-about] Could not find closing version block in ${webAboutPath}`);
  process.exit(1);
}

fs.writeFileSync(webAboutPath, webSource.replace(webTarget, webReplacement), "utf8");
console.log(`[patch-about] Patched ${webAboutPath}`);
