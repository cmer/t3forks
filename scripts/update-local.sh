#!/usr/bin/env bash
# Local updater for unsigned macOS builds from your custom t3forks builder repo.
# Downloads the latest arm64 ZIP from GitHub Releases, clears Gatekeeper's
# quarantine flag, and replaces the app bundle in /Applications.
#
# Usage:
#   ./scripts/update-local.sh [owner/repo] [tag]

set -euo pipefail

usage() {
  cat <<'EOF'
Usage: ./scripts/update-local.sh [owner/repo] [tag]

Downloads the latest macOS arm64 ZIP release from your custom T3 Code builder
repo, strips com.apple.quarantine, and installs the .app bundle into /Applications.

Arguments:
  owner/repo  GitHub repository holding your releases (defaults to origin remote)
  tag         Optional release tag (defaults to latest)
EOF
}

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  usage
  exit 0
fi

REPO="${1:-}"
TAG="${2:-}"

if [[ -z "$REPO" ]]; then
  remote="$(git remote get-url origin 2>/dev/null || true)"
  if [[ "$remote" =~ github\.com[:/]([^/]+/[^/.]+)(\.git)?$ ]]; then
    REPO="${BASH_REMATCH[1]}"
  fi
fi

if [[ -z "$REPO" ]]; then
  echo "Could not infer GitHub repo from git origin. Pass owner/repo as the first argument." >&2
  exit 1
fi

if ! command -v gh >/dev/null 2>&1; then
  echo "GitHub CLI (gh) is required. Install it with: brew install gh" >&2
  exit 1
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/t3forks-update.XXXXXXXX")"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "Fetching release from $REPO${TAG:+ ($TAG)}..."
if [[ -n "$TAG" ]]; then
  gh release download "$TAG" --repo "$REPO" --pattern "*-arm64.zip" --dir "$TMP_DIR"
else
  gh release download --repo "$REPO" --pattern "*-arm64.zip" --dir "$TMP_DIR"
fi

ZIP_FILE="$(find "$TMP_DIR" -maxdepth 1 -name "*-arm64.zip" | head -n 1)"
if [[ -z "$ZIP_FILE" ]]; then
  echo "No *-arm64.zip asset found in release." >&2
  exit 1
fi

echo "Extracting $(basename "$ZIP_FILE")..."
EXTRACT_DIR="$TMP_DIR/extracted"
mkdir -p "$EXTRACT_DIR"
ditto -x -k "$ZIP_FILE" "$EXTRACT_DIR"

APP_SRC="$(find "$EXTRACT_DIR" -maxdepth 2 -name "*.app" -type d | head -n 1)"
if [[ -z "$APP_SRC" ]]; then
  echo "No .app bundle found inside $(basename "$ZIP_FILE")." >&2
  exit 1
fi

APP_NAME="$(basename "$APP_SRC")"
APP_DEST="/Applications/$APP_NAME"

# Quit running instance cleanly if open.
APP_PROCESS="${APP_NAME%.app}"
if pgrep -x "$APP_PROCESS" >/dev/null 2>&1; then
  echo "Quitting running $APP_NAME..."
  osascript -e "tell application \"$APP_PROCESS\" to quit" >/dev/null 2>&1 || true
  sleep 2
fi

echo "Installing to $APP_DEST..."
rm -rf "$APP_DEST"
ditto "$APP_SRC" "$APP_DEST"
xattr -dr com.apple.quarantine "$APP_DEST" 2>/dev/null || true

echo "Installed $APP_NAME cleanly. Opening app..."
open "$APP_DEST"
