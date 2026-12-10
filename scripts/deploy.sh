#!/usr/bin/env bash
set -euo pipefail

export PATH="/opt/homebrew/opt/node@22/bin:$PATH"

assert_content_type() {
  local url="$1"
  local expected="$2"
  local headers content_type

  headers="$(curl -fsSI "$url" | tr -d '\r')"
  content_type="$(printf '%s\n' "$headers" | awk -F': ' 'tolower($1)=="content-type"{print tolower($2); exit}')"

  if [[ -z "$content_type" || "$content_type" != *"$expected"* ]]; then
    echo "Unexpected Content-Type for $url: ${content_type:-<missing>}" >&2
    return 1
  fi
}

assert_status() {
  local url="$1"
  local expected="$2"
  local status

  status="$(curl -sSI -o /dev/null -w '%{http_code}' "$url")"
  if [[ "$status" != "$expected" ]]; then
    echo "Unexpected status for $url: $status (expected $expected)" >&2
    return 1
  fi
}

DEPLOY_HOST="${DEPLOY_HOST:-haukka}"
: "${DEPLOY_PATH:=/var/www/tuner.fi/}"
DEPLOY_URL="${DEPLOY_URL:-}"
if [[ -z "$DEPLOY_URL" ]]; then
  if [[ "$DEPLOY_HOST" == "haukka" ]]; then
    DEPLOY_URL="https://tuner.fi"
  else
    echo "Set DEPLOY_URL to the public URL being deployed, e.g. https://tuner.fi" >&2
    exit 2
  fi
fi
DEPLOY_URL="${DEPLOY_URL%/}"
RSYNC_EXCLUDES=(--exclude '.DS_Store' --exclude '.well-known/')

npm ci
npm run test
npm run build

if [[ "${1:-}" == "--dry-run" ]]; then
  rsync -az --delete "${RSYNC_EXCLUDES[@]}" --dry-run dist/ "${DEPLOY_HOST}:${DEPLOY_PATH}"
  exit 0
fi

# --delay-updates + --delete-delay: defer BOTH file renames and extraneous-file
# deletions until the whole transfer completes, then apply them together at the
# end. An interrupted rsync therefore leaves the previous tree fully intact:
# no half-mixed HTML/JS, and no old hashed asset deleted before its replacement
# is live. (.well-known/ is preserved by RSYNC_EXCLUDES regardless.)
rsync -az --delete --delay-updates --delete-delay "${RSYNC_EXCLUDES[@]}" dist/ "${DEPLOY_HOST}:${DEPLOY_PATH}"
curl -fsS "${DEPLOY_URL}/" >/dev/null
curl -fsS "${DEPLOY_URL}/app/" >/dev/null

hashed_js_path="$(
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    const manifest = JSON.parse(readFileSync("dist/release-manifest.json", "utf8"));
    if (!manifest.mainJs) process.exit(1);
    process.stdout.write(manifest.mainJs);
  '
)"
worklet_js_path="$(
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    const manifest = JSON.parse(readFileSync("dist/release-manifest.json", "utf8"));
    if (!manifest.worklet) process.exit(1);
    process.stdout.write(manifest.worklet);
  '
)"

assert_content_type "${DEPLOY_URL}/sw.js" "javascript"
assert_content_type "${DEPLOY_URL}${hashed_js_path}" "javascript"
assert_content_type "${DEPLOY_URL}${worklet_js_path}" "javascript"
assert_content_type "${DEPLOY_URL}/version.json" "json"
assert_content_type "${DEPLOY_URL}/release-manifest.json" "json"
assert_status "${DEPLOY_URL}/audio/guitar/E2.m4a" "404"
assert_status "${DEPLOY_URL}/assets/does-not-exist.js" "404"
assert_status "${DEPLOY_URL}/.env" "404"
assert_status "${DEPLOY_URL}/.DS_Store" "404"
