---
name: t3forks-setup
description: Set up an automated personal macOS build and auto-update pipeline for custom forks and PRs of pingdotgg/t3code using cmer/t3forks.
---

# T3Forks setup

Use this skill when a user wants to build and auto-update their own custom macOS version of `pingdotgg/t3code` with selected fork branches or unmerged upstream PRs.

## Instructions

Read and follow `AGENT_SETUP.md` in this repository (or fetch the latest copy from `https://raw.githubusercontent.com/cmer/t3forks/main/AGENT_SETUP.md`) step by step:

1. Check prerequisites (`gh auth status`, `git`, `node`).
2. Ask the four intake questions in one concise message: branches/PRs to include, builder repo name, custom About label, and whether they have a paid Apple Developer account.
3. Audit any user fork for stray `main` commits, overlapping commits across branches, and upstream PR merge status.
4. Create the user's public builder repo from `cmer/t3forks` and populate `branches.json`.
5. Run a live local dry run of `scripts/resolve-build.mjs` and `scripts/assemble.mjs` before pushing, surfacing any real code conflicts from `work/meta/conflict-report.md`.
6. Configure Apple Developer ID signing and notarization automatically via browser + OpenSSL + `gh secret set` if they have an Apple Developer account (always exporting `.p12` with `/usr/bin/openssl` or `-legacy`, verifying with a disposable keychain, and deleting local key files afterward). If they do not, explain the three exact unsigned tradeoffs, set `ALLOW_UNSIGNED=true`, and show them `./scripts/update-local.sh`.
7. Push `branches.json`, verify the first GitHub Actions run starts on `macos-26`, hand back the repo, run, and release links, and optionally offer to set up a recurring T3 Code schedule to resolve open `merge-conflict` issues automatically.
