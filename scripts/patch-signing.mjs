#!/usr/bin/env node
/**
 * Makes macOS passkey provisioning profile optional in upstream's
 * scripts/build-desktop-artifact.ts so a personal Developer ID certificate can
 * sign and notarize builds without owning upstream's com.t3tools.t3code
 * provisioning profile.
 */

import fs from "node:fs";
import path from "node:path";

const targetRepo = process.argv[2];
if (!targetRepo) {
  console.error("Usage: patch-signing.mjs <t3code-workdir>");
  process.exit(1);
}

const filePath = path.join(targetRepo, "scripts/build-desktop-artifact.ts");
const source = fs.readFileSync(filePath, "utf8");

if (source.includes("configuredMacPasskeySigning") && source.includes("hasMacPasskeyProfile")) {
  console.log("[patch-signing] Already patched, skipping.");
  process.exit(0);
}

const targetSnippet = `  const configuredMacPasskeySigning =
    options.platform === "mac" && options.signed
      ? yield* Effect.try({
          try: () => resolveMacPasskeySigningConfiguration(loadRepoEnv({ repoRoot })),
          catch: MacPasskeySigningConfigurationResolutionError.fromCause,
        })
      : undefined;`;

const replacement = `  const repoEnvForMacPasskey =
    options.platform === "mac" && options.signed ? loadRepoEnv({ repoRoot }) : undefined;
  const hasMacPasskeyProfile = Boolean(
    repoEnvForMacPasskey?.T3CODE_MACOS_PROVISIONING_PROFILE?.trim(),
  );
  const configuredMacPasskeySigning =
    options.platform === "mac" && options.signed && hasMacPasskeyProfile
      ? yield* Effect.try({
          try: () => resolveMacPasskeySigningConfiguration(repoEnvForMacPasskey!),
          catch: MacPasskeySigningConfigurationResolutionError.fromCause,
        })
      : undefined;`;

if (!source.includes(targetSnippet)) {
  console.error(
    `[patch-signing] Could not find expected macPasskeySigning block in ${filePath}. Upstream may have changed it.`,
  );
  process.exit(1);
}

fs.writeFileSync(filePath, source.replace(targetSnippet, replacement), "utf8");
console.log("[patch-signing] Made macOS passkey provisioning profile optional when unset.");
