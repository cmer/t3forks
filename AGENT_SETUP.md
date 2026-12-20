# T3Forks agent setup guide

You are setting up an automated macOS `arm64` build pipeline for custom builds of `pingdotgg/t3code` using the `cmer/t3forks` template repository.

Follow these steps in order. Do not skip the local dry run, never print private keys or passwords into chat or logs, and delete every temporary key file from disk once secrets are uploaded.

## Prerequisites

Run a quick check in the terminal:

```bash
gh auth status
git --version
node --version
```

- `gh` must be authenticated with `repo` and `workflow` scopes. If not, ask the user to run `gh auth login`.
- Node 20+ is required for `scripts/resolve-build.mjs` and `scripts/assemble.mjs`.

## Step 1: Gather user preferences

Ask the user these four questions in one concise message before creating anything:

1. **Changes to include.** Which fork branches (like `youruser/t3code:my-branch`) or upstream `pingdotgg/t3code` PR numbers (like `#46969`) do you want folded into your builds? You can mix fork branches and direct upstream PRs without needing a fork for community PRs.
2. **Builder repository name.** Where should the automation repo live? Recommend `<github-user>/t3code-builds` as a **public** repository. Explain that public visibility lets `electron-updater` fetch `latest-mac.yml` and release archives without embedding a GitHub token inside the app.
3. **Custom About label.** What text should appear in macOS About T3 Code and Settings > About so you can tell you are running your custom build? Suggest `<github-user> custom`, or `none` to disable.
4. **Apple Developer account.** Do you have a paid Apple Developer Program membership ($99/year) for signing and notarizing macOS builds?

Wait for the user's answers before continuing.

## Step 2: Audit the user's fork and PRs

If the user has a fork of `pingdotgg/t3code`:

1. Check whether their fork's `main` is ahead of `pingdotgg/t3code:main`:
   ```bash
   gh api repos/<user>/t3code/compare/pingdotgg:main...<user>:main --jq '{status, ahead_by, behind_by}'
   ```
   Let them know if stray commits live on `main` or if `main` is clean.
2. List branches on their fork and inspect the unique commits on each requested branch against `pingdotgg:main`.
3. Watch for duplicate commits across branches (for example, an older commit copied onto a second branch). Record overlapping commit SHA prefixes in `excludeCommits` inside `branches.json` so branches do not conflict with each other.
4. Check whether any linked upstream PRs are already open, merged, or conflicting.

## Step 3: Create the builder repository from the template

Create the public companion repo from `cmer/t3forks` and clone it locally:

```bash
gh repo create <user>/<builder-repo> --template cmer/t3forks --public --clone
cd <builder-repo>
```

GitHub populates template repositories asynchronously. If the cloned directory starts empty, wait 3 seconds and run `git pull origin main`. If `--template` is unavailable or fails, clone `https://github.com/cmer/t3forks.git`, remove `.git`, initialize a fresh `main` branch, and push with `gh repo create <user>/<builder-repo> --public --source=. --remote=origin --push`.

Populate `branches.json`:

- Set `"buildLabel"` to the user's chosen label (or `"none"`).
- Add each fork branch as:
  ```json
  {
    "repo": "<user>/t3code",
    "ref": "<branch-name>",
    "enabled": true,
    "upstreamPr": 12345,
    "notes": "Short human description of why this branch is included"
  }
  ```
  Omit `upstreamPr` if there is no upstream PR, and add `excludeCommits` if needed to drop duplicate commits.
- Add any direct upstream PR (no fork required) as:
  ```json
  {
    "upstreamPr": 46969,
    "enabled": true,
    "notes": "Short description of this upstream PR"
  }
  ```

## Step 4: Run a local assembly dry run before pushing

Verify that `resolve-build.mjs` and `assemble.mjs` apply every enabled branch cleanly against the latest upstream stable tag:

```bash
GH_TOKEN="$(gh auth token)" node scripts/resolve-build.mjs
GH_TOKEN="$(gh auth token)" node scripts/assemble.mjs --workdir "$PWD/work/t3code" --out-dir "$PWD/work/meta"
```

- `assemble.mjs` automatically keeps upstream's `pnpm-lock.yaml` (rebuilt later during CI) and runs `scripts/merge-json.mjs` for format-preserving 3-way merges on all `**/translations/*.json` files.
- If a branch hits a real code conflict, read `work/meta/conflict-report.md`. Show the user the exact conflicting files and ask whether to:
  1. Rebase that branch onto upstream now, or
  2. Set `"enabled": false` on that entry in `branches.json` so the clean branches can ship immediately.
- Delete `work/` once the dry run finishes (`rm -rf work`).

## Step 5A: If the user HAS an Apple Developer account

Automate macOS Developer ID signing and notarization so in-app auto-updates work out of the box.

### 1. Check local machine first

Check whether the user already has a valid `Developer ID Application` identity or App Store Connect `.p8` key locally:

```bash
security find-identity -v -p codesigning
```

If they already have a Developer ID cert with its private key in Keychain and want to reuse it, export it to a `.p12`. Otherwise, generating a dedicated CI certificate with a local CSR is cleaner and avoids Keychain GUI prompts.

### 2. Generate RSA private key and CSR locally

Create a private `0700` scratch directory and generate the key and CSR with `umask 077`:

```bash
SIGN_DIR="$(mktemp -d "${TMPDIR:-/tmp}/t3forks-signing.XXXXXXXX")"
chmod 700 "$SIGN_DIR"
(umask 077 && openssl req -new -newkey rsa:2048 -nodes \
  -keyout "$SIGN_DIR/developer-id.key" \
  -out "$SIGN_DIR/developer-id.csr" \
  -subj "/CN=T3Forks CI/C=US")
```

### 3. Issue Developer ID Application certificate in the browser

1. Open `https://developer.apple.com/account/resources/certificates/list` in your browser tool.
2. If Apple shows a Sign In screen, pause and ask the user to complete Apple ID login and 2FA in the browser panel. Do not ask for their Apple ID password in chat.
3. Once signed in, navigate to `https://developer.apple.com/account/resources/certificates/add`.
4. Select **Developer ID Application**, click **Continue**, upload `$SIGN_DIR/developer-id.csr`, click **Continue**, and click **Download** to save `developerID_application.cer`.
5. Copy `developerID_application.cer` into `$SIGN_DIR` or convert it before closing the browser tab. Managed agent browsers often delete their temporary downloads directory as soon as the tab closes.

Note on key rotation: Apple Developer Portal does not allow self-service revocation of Developer ID Application certificates, only Download. To rotate a CI signing key, shred the old private key and `.p12`, remove the old GitHub secrets, and issue a new Developer ID Application certificate.

### 4. Build a macOS-compatible `.p12` and verify Keychain import

Important: OpenSSL 3 and OpenSSL 4 default to PBES2/AES-256-CBC/SHA-256 encryption, which causes macOS `security import` to fail with `MAC verification failed during PKCS12 import`. Always export using macOS's `/usr/bin/openssl` (LibreSSL) or pass `-legacy` on OpenSSL 3/4, and verify with a disposable keychain before uploading:

```bash
openssl x509 -inform DER -in "$CER_PATH" -out "$SIGN_DIR/developer-id.pem"
PASS="$(openssl rand -hex 24)"
(umask 077 && printf '%s' "$PASS" > "$SIGN_DIR/p12.pass")

if [[ -x /usr/bin/openssl ]]; then
  (umask 077 && /usr/bin/openssl pkcs12 -export \
    -inkey "$SIGN_DIR/developer-id.key" \
    -in "$SIGN_DIR/developer-id.pem" \
    -out "$SIGN_DIR/developer-id.p12" \
    -passout "file:$SIGN_DIR/p12.pass")
else
  (umask 077 && openssl pkcs12 -export -legacy \
    -inkey "$SIGN_DIR/developer-id.key" \
    -in "$SIGN_DIR/developer-id.pem" \
    -out "$SIGN_DIR/developer-id.p12" \
    -passout "file:$SIGN_DIR/p12.pass")
fi

# Verify macOS security import succeeds on a disposable keychain
TEST_KC="$SIGN_DIR/test.keychain-db"
security create-keychain -p "testpass" "$TEST_KC"
security unlock-keychain -p "testpass" "$TEST_KC"
security import "$SIGN_DIR/developer-id.p12" -k "$TEST_KC" -P "$PASS" -T /usr/bin/codesign
security find-identity -p codesigning "$TEST_KC"
security delete-keychain "$TEST_KC"

# Upload secrets directly without echoing values
base64 -i "$SIGN_DIR/developer-id.p12" | tr -d '\n' | gh secret set CSC_LINK --repo "<user>/<builder-repo>"
printf '%s' "$PASS" | gh secret set CSC_KEY_PASSWORD --repo "<user>/<builder-repo>"
```

### 5. Create App Store Connect API key for notarization

1. Navigate the same signed-in browser tab to `https://appstoreconnect.apple.com/access/integrations/api`.
2. Copy the **Issuer ID** UUID and set it:
   ```bash
   printf '%s' "$ISSUER_ID" | gh secret set APPLE_API_ISSUER --repo "<user>/<builder-repo>"
   ```
3. Click the **+** button next to Active Team Keys, enter a name like `t3code-builds`, select the **Developer** role (minimum privilege needed for `notarytool`), and click **Generate**.
4. Copy the new **Key ID** and set it:
   ```bash
   printf '%s' "$KEY_ID" | gh secret set APPLE_API_KEY_ID --repo "<user>/<builder-repo>"
   ```
5. Click **Download** on the new key row. App Store Connect only allows downloading a `.p8` key once. Keep the browser tab open until the upload command below finishes with exit code 0, because closing a managed browser tab immediately deletes its temporary downloads directory. Pipe the downloaded file directly to GitHub:
   ```bash
   test -s "$P8_PATH" && gh secret set APPLE_API_KEY --repo "<user>/<builder-repo>" < "$P8_PATH"
   ```
   Never close the browser tab in parallel with `gh secret set`.

### 6. Verify secrets and shred local keys

```bash
gh secret list --repo "<user>/<builder-repo>"
rm -rf "$SIGN_DIR" "$CER_PATH" "$P8_PATH"
```

Confirm all five secrets appear (`APPLE_API_ISSUER`, `APPLE_API_KEY`, `APPLE_API_KEY_ID`, `CSC_KEY_PASSWORD`, `CSC_LINK`) and close the browser tab you opened.

Note: `scripts/patch-signing.mjs` automatically makes upstream's `T3CODE_MACOS_PROVISIONING_PROFILE` optional so standard Developer ID signing and notarization work without owning Ping's `com.t3tools.t3code` provisioning profile.

## Step 5B: If the user does NOT have an Apple Developer account

Before configuring unsigned builds, clearly tell the user the three things they will miss without Apple signing:

1. **No in-app auto-updates.** macOS Squirrel.Mac (`electron-updater`) refuses to install unsigned updates automatically.
2. **Gatekeeper quarantine warning.** Opening a freshly downloaded DMG or ZIP from a browser triggers macOS's unidentified developer warning unless quarantine attributes are cleared.
3. **macOS privacy permissions reset across updates.** Permissions like Full Disk Access, Screen Recording, Notifications, and Keychain access reset when an unsigned `.app` bundle is replaced.

Then automate everything else:

1. Enable unsigned builds on the builder repo via repository variable:
   ```bash
   gh variable set ALLOW_UNSIGNED --body true --repo "<user>/<builder-repo>"
   ```
2. Show the user how to install and update with one command once a release finishes:
   ```bash
   ./scripts/update-local.sh <user>/<builder-repo>
   ```
   That script downloads the latest `*-arm64.zip` from GitHub Releases, strips `com.apple.quarantine`, quits T3 Code if running, and replaces `/Applications/T3 Code (Beta).app`.

## Step 6: Push, trigger the first build, and hand back

1. Commit `branches.json` and push to `main`:
   ```bash
   git add branches.json
   git commit -m "chore: configure custom T3 Code branches"
   git push origin main
   ```
2. Check that `.github/workflows/build.yml` started cleanly:
   ```bash
   gh run list --repo "<user>/<builder-repo>" --limit 1 --json databaseId,url,status
   ```
3. Summarize for the user:
   - The new builder repo URL, active Actions run URL, and Releases URL.
   - Which branches and PRs are enabled, and which are disabled pending rebase if any.
   - Whether signed auto-updates or unsigned local updates (`./scripts/update-local.sh`) are configured.
   - How to add, remove, or toggle branches in `branches.json` later, and how to change `buildLabel` or `CUSTOM_BUILD_LABEL`.
   - Remind them that the workflow checks every 6 hours for new upstream stable releases or branch commits, skips builds in ~10 seconds when nothing changed, and opens a `merge-conflict` issue with a ready-to-run agent fix prompt if an upstream refactor ever breaks a branch. Once a rebased build publishes, CI automatically closes the issue.
   - Optionally offer to create a recurring T3 Code schedule that checks `gh issue list --repo <user>/<builder-repo> --label merge-conflict --state open` and resolves fork branch conflicts automatically without storing LLM API keys or cross-repo tokens in GitHub Actions.
