#!/usr/bin/env bash
# Print release notes for a tag: the commit messages since the previous tag (leaving out
# npm version's "1.0.2"-style bump commits), then a link to the full comparison.
# Usage: .github/release-notes.sh v1.0.2
set -euo pipefail

tag="$1"
repo="${GITHUB_REPOSITORY:-$(gh repo view --json nameWithOwner --jq .nameWithOwner)}"
prev=$(git describe --tags --abbrev=0 "$tag^" 2>/dev/null || true)

echo "## Changes"
echo
git log --no-merges --reverse --format='- %s (%h)' -E --invert-grep --grep='^[0-9]+\.[0-9]+\.[0-9]+$' "${prev:+$prev..}$tag"

if [ -n "$prev" ]; then
  echo
  echo "**Full Changelog**: https://github.com/$repo/compare/$prev...$tag"
fi
