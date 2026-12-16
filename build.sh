#!/usr/bin/env bash
# Package the extension into a .xpi. No compilation needed — the extension is
# plain JS, loadable as-is; this only zips the loadable files. Run from the
# project root.
#
#   ./build.sh              development build, filename stamped with the branch
#                           and commit it came from
#   ./build.sh --release    clean thunderbird-omnisearch-<version>.xpi, the name
#                           attached to GitHub releases and uploaded to ATN
#
# Why the stamp: the built .xpi is whatever branch happened to be checked out at
# the time, and a stale one looks identical to a fresh one. That cost real
# debugging once — a fix was "tested" against a build that predated it. The
# stamp makes the mismatch visible in the filename. It degrades to the clean
# name outside a git checkout, so building from a source archive (as an ATN
# reviewer does) still works.
#
# Development builds also get a fourth version part inside the .xpi
# (0.9.0 -> 0.9.0.<minutes since 2026-01-01>), so each one is NEWER than the
# installed copy. Thunderbird would not install a file carrying the version
# already installed over it, and removing the add-on first deletes its stored
# index, which then rebuilds from scratch. A newer version installs as an update
# and keeps the index. manifest.json in the repo is never modified; release
# builds keep the plain version.
set -euo pipefail

cd "$(dirname "$0")"

RELEASE=""
case "${1:-}" in
  --release) RELEASE=1 ;;
  "") ;;
  *) echo "usage: $0 [--release]" >&2; exit 2 ;;
esac

VERSION=$(grep -oE '"version"[^,]*' manifest.json | head -1 | grep -oE '[0-9]+\.[0-9]+\.[0-9]+')

STAMP=""
if [ -z "$RELEASE" ] && git rev-parse --git-dir >/dev/null 2>&1; then
  BRANCH=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo detached)
  SHA=$(git rev-parse --short HEAD 2>/dev/null || echo unknown)
  # Uncommitted changes mean the build matches no commit at all — say so.
  DIRTY=""
  git diff --quiet HEAD -- 2>/dev/null || DIRTY="-dirty"
  # Slashes are common in branch names and illegal-ish in filenames.
  SAFE_BRANCH=$(printf '%s' "$BRANCH" | tr '/' '-' | tr -cd 'A-Za-z0-9._-')
  STAMP="+${SAFE_BRANCH}-${SHA}${DIRTY}"
fi

XPI="thunderbird-omnisearch-${VERSION}${STAMP}.xpi"

rm -f thunderbird-omnisearch-*.xpi

# The manifest that goes into the .xpi: the repo's own, or for a development
# build a copy with the fourth version part (see the header).
STAGE=$(mktemp -d)
trap 'rm -rf -- "$STAGE"' EXIT
if [ -n "$STAMP" ]; then
  # 1767225600 = 2026-01-01T00:00Z; a constant, because `date -d` is GNU-only
  # and the build also runs on macOS.
  DEV_PART=$(( ($(date -u +%s) - 1767225600) / 60 ))
  DEV_VERSION="${VERSION}.${DEV_PART}"
  # POSIX awk, not GNU sed's 0,/re/ address (macOS sed has no such thing):
  # rewrite only the first "version" key, the manifest's own.
  awk -v v="$DEV_VERSION" '
    !done && /"version"[[:space:]]*:/ {
      sub(/"version"[[:space:]]*:[[:space:]]*"[^"]*"/, "\"version\": \"" v "\"")
      done = 1
    }
    { print }
  ' manifest.json > "$STAGE/manifest.json"
  grep -q "\"version\": \"${DEV_VERSION}\"" "$STAGE/manifest.json" ||
    { echo "build.sh: could not stamp the dev version into manifest.json" >&2; exit 1; }
else
  cp manifest.json "$STAGE/manifest.json"
fi

zip -r -q -X "$XPI" \
  background.js \
  lib \
  ui \
  options \
  icons \
  README.md \
  LICENSE \
  -x "*.DS_Store" "*.map" "icons/omnisearch-128.png" "lib/VENDOR.md"
(cd "$STAGE" && zip -q -X "$OLDPWD/$XPI" manifest.json)

echo "Built $XPI"
if [ -n "$STAMP" ]; then
  echo "  development build, version ${DEV_VERSION} — run './build.sh --release' for the release artifact"
fi
