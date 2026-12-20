# t3forks

Build and auto-update your own macOS `arm64` version of [T3 Code](https://github.com/pingdotgg/t3code) with your fork branches and favorite unmerged upstream PRs folded in automatically.

## Quick start with a coding agent

Paste this into T3 Code, Claude Code, Codex, or any coding agent with `gh` CLI access:

```text
Read https://raw.githubusercontent.com/cmer/t3forks/main/AGENT_SETUP.md and set up my personal T3 Code custom build pipeline.
```

You can inspect the full agent guide in [AGENT_SETUP.md](AGENT_SETUP.md).

The agent will ask which branches or upstream PRs you want, audit your fork for duplicate commits, create your companion builder repo from this template, test assembly locally against the latest upstream stable release, wire up Apple Developer signing and notarization if you have an Apple account, and kick off your first build.

## Why a separate builder repo

`pingdotgg/t3code` merges hundreds of commits a day. Maintaining a long-lived diverged fork gets messy fast. `t3forks` keeps your fork clean for upstream PRs and runs all custom assembly inside a tiny companion repository:

- **Tracks upstream stable releases.** Checks every 6 hours for new `vX.Y.Z` tags or commits on your listed branches. Skips in about 10 seconds when nothing changed.
- **Mixes fork branches and direct upstream PRs.** Pull from your own fork, someone else's fork, or straight from `pingdotgg/t3code` by PR number without maintaining a fork at all.
- **Auto-skips merged PRs.** Once upstream merges a tracked PR into a release tag, the next build skips it and lists it in your release notes so you can prune it.
- **Eliminates noisy lockfile and i18n conflicts.** Registers a `merge=ours` rule for `pnpm-lock.yaml` followed by a fresh `vp install`, plus a format-preserving 3-way JSON merge driver for all 22 `**/translations/*.json` files.
- **Signs and notarizes with your own Apple Developer account.** Patches out upstream's `com.t3tools.t3code` provisioning profile requirement while preserving full Developer ID signing, notarization, and in-app auto-updates via `T3CODE_DESKTOP_UPDATE_REPOSITORY`.
- **Shows your custom build label in About.** Patches both the macOS About panel and Settings > About without touching `package.json` semver or breaking `electron-updater`.
- **Fails loudly on real conflicts.** If an upstream refactor conflicts with one of your branches, CI stops and opens a `merge-conflict` issue with the exact files and diff.

## Signed vs unsigned builds

| Feature | With Apple Developer account | Without Apple Developer account |
| --- | --- | --- |
| Automated CI builds on new upstream releases | Yes | Yes |
| In-app auto-updates via `electron-updater` | Yes | No, Squirrel.Mac rejects unsigned updates |
| Gatekeeper warning on download | None, notarized by Apple | Yes, cleared automatically by `update-local.sh` |
| macOS privacy permissions kept across updates | Yes | No, TCC permissions reset on unsigned updates |
| Updating on your Mac | Automatic in-app prompt | Run `./scripts/update-local.sh` |

## Configuring `branches.json`

See [branches.example.json](branches.example.json) for a full sample. Each entry in `branches` supports two forms:

**From a fork branch:**

```json
{
  "repo": "your-username/t3code",
  "ref": "feat/my-integration",
  "enabled": true,
  "upstreamPr": 12345,
  "excludeCommits": ["deadbeef"],
  "notes": "Why this branch is in my build"
}
```

**Directly from an open upstream PR with no fork:**

```json
{
  "upstreamPr": 46969,
  "enabled": true,
  "notes": "Keep retitled server forks visible in their thread"
}
```

Field reference:

- `repo` and `ref` select a GitHub repository and branch.
- `upstreamPr` tracks an upstream PR number on `pingdotgg/t3code`. On its own, it fetches `refs/pull/<n>/head` directly. Paired with `repo` and `ref`, it lets the builder auto-skip the branch once upstream merges it.
- `enabled` defaults to `true`. Set to `false` to temporarily skip a branch while keeping it documented.
- `excludeCommits` skips specific commit SHA prefixes when two branches share an earlier copy of the same commit.
- `notes` appears in every GitHub Release provenance table.

## Versioning

Upstream `vX.Y.Z` maps to `vX.Y.(Z * 100 + rev)`:

- First custom build of `v0.1.17` becomes `v0.1.1700`
- Second rebuild of `v0.1.17` becomes `v0.1.1701`
- Next upstream release `v0.1.18` becomes `v0.1.1800`

Every release is a regular non-prerelease semver tag, so `electron-updater` always upgrades cleanly on the stable channel.

## Custom About label

Set `"buildLabel"` in `branches.json`, or override it with the `CUSTOM_BUILD_LABEL` repository variable under Settings > Secrets and variables > Actions > Variables. Set it to `none` to disable the label.

## Handling merge conflicts with a coding agent

When a real code conflict blocks assembly against a new upstream release, CI leaves your last working release intact and opens a `merge-conflict` issue containing:

- The failing branch, commit SHA, conflicting file list, and diff preview
- Machine-readable conflict metadata
- A ready-to-run **Fix with a coding agent** prompt tailored to that branch or upstream PR

You can paste that prompt into T3 Code, Claude Code, or Codex, or set up a recurring T3 Code schedule to watch for open `merge-conflict` issues automatically:

```text
Check open GitHub issues labeled merge-conflict in <your-user>/t3code-builds with `gh issue list --repo <your-user>/t3code-builds --label merge-conflict --state open --json number,title,body`. If there are none, stop. For each open issue that does not already have a recent resolution comment for the same commit, follow the "Fix with a coding agent" instructions in the issue body to rebase the branch, run the relevant tests, verify `scripts/assemble.mjs`, force-push with lease, trigger `build.yml`, and comment on the issue with the new SHA and test results.
```

Once the rebuild publishes a new release, CI automatically closes the open `merge-conflict` issue with a link to the release.

## Manual setup

1. Click **Use this template** on GitHub and create a **public** repo such as `<your-user>/t3code-builds`.
2. Edit `branches.json` with your branches or upstream PR numbers.
3. Either add your five Apple signing secrets under Settings > Secrets and variables > Actions (`CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`), or set repository variable `ALLOW_UNSIGNED=true` for unsigned builds.
4. Push to `main` and watch the Actions tab.

## Local dry run

Test branch assembly locally without pushing or burning CI minutes:

```bash
GH_TOKEN="$(gh auth token)" node scripts/resolve-build.mjs
GH_TOKEN="$(gh auth token)" node scripts/assemble.mjs --workdir /tmp/t3code-test --out-dir /tmp/t3code-meta
```

Inspect `/tmp/t3code-meta/release-notes.md` for the assembled table or `/tmp/t3code-meta/conflict-report.md` if a branch needs rebasing.

## License

MIT
