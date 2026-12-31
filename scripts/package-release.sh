#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
version=$(node -p "require('./package.json').version")
if [[ ! $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ || ${1:-} != "v$version" ]]; then
  echo "Expected release tag v$version from package.json" >&2
  exit 1
fi

mkdir -p dist
awk -v heading="## [$version]" '
  /^## / { if (found) exit; found = ($0 == heading); next }
  found { print }
' CHANGELOG.md > dist/notes.md
if ! grep -q '[^[:space:]]' dist/notes.md; then
  echo "Missing release notes for $version in CHANGELOG.md" >&2
  exit 1
fi
npm pack --ignore-scripts --pack-destination dist
