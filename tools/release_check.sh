#!/usr/bin/env bash
# Is there something to release, and is it ready? Used by release.yml (on main)
# and release-check.yml (on pull requests into main), so a merge can never
# again finish green without publishing the code it carries.
#
#   tools/release_check.sh [ref]      # ref = the commit to check (default HEAD)
#
# `result=release` — package.json's version has no v<version> tag yet and
#   CHANGELOG.md has its `## <version>` section (and no `## Unreleased` above it)
# `result=nothing` — the version is already released and no package code changed
#   since its tag (README / docs / CI / tests only)
# Exits 1 when package code (src/, package.json, tsup.config.ts) changed since the
# released tag without a version bump, or the CHANGELOG isn't ready. Needs the
# tags fetched (actions/checkout: fetch-depth 0).
set -euo pipefail
REF="${1:-HEAD}"
cd "$(dirname "$0")/.."

out() { echo "$1=$2"; [ -n "${GITHUB_OUTPUT:-}" ] && echo "$1=$2" >> "$GITHUB_OUTPUT"; return 0; }
fail() { echo "::error::$1"; exit 1; }

VERSION=$(git show "$REF:package.json" | sed -n 's/^  "version": *"\(.*\)",*$/\1/p' | head -1)
[ -n "$VERSION" ] || fail "No version in package.json."
TAG="v$VERSION"
out version "$VERSION"

if git rev-parse -q --verify "refs/tags/$TAG" >/dev/null; then
  CHANGED=$(git diff --name-only "$TAG" "$REF" -- src package.json tsup.config.ts || true)
  if [ -n "$CHANGED" ]; then
    echo "Package files changed since $TAG:"
    echo "$CHANGED" | sed 's/^/  /' | head -30
    fail "The package changed since $TAG, but package.json still says $VERSION, so nothing would be published. On dev run: node tools/release.mjs patch|minor|major — it bumps the version and turns CHANGELOG's Unreleased section into it — then merge again."
  fi
  echo "::notice::$TAG is already released and no package code changed since — nothing to publish."
  out result nothing
  exit 0
fi

CHANGELOG=$(git show "$REF:CHANGELOG.md")
# Here-strings, not `echo … | grep`: with pipefail, grep stopping early (-m1 / -q) breaks echo's pipe on a long
# CHANGELOG and fails the check although the heading is there (seen in nexus_flutter 1.19.0).
FIRST=$(grep -m1 -E '^## ' <<<"$CHANGELOG" || true)
[ "$FIRST" != "## Unreleased" ] || fail "CHANGELOG.md still starts with '## Unreleased'. Run node tools/release.mjs — it renames it to '## $VERSION'."
grep -qxF "## $VERSION" <<<"$CHANGELOG" || fail "CHANGELOG.md has no '## $VERSION' section for the new version."
echo "::notice::Ready to release $VERSION."
out result release
