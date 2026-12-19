#!/bin/bash
# Works out the next release version and its notes, the way the Concourse
# `release` job did (ci/tasks/vendor/prep-release-src.sh), but reads the last
# version from the newest release tag instead of the GCS semver file.
#
# Needs: a full clone with tags, git-cliff on PATH.
# Writes: $OUT_DIR/version, $OUT_DIR/notes.md, $OUT_DIR/action
#   action = release  : cut $version at HEAD
#   action = existing : HEAD already carries release tag $version (a re-run)
#   action = stale    : a newer commit was already released; do nothing

set -euo pipefail

OUT_DIR="${OUT_DIR:-release-out}"
CLIFF_CONFIG="${CLIFF_CONFIG:-ci/config/vendor/git-cliff.toml}"
mkdir -p "$OUT_DIR"

head_sha="$(git rev-parse HEAD)"

# Release tags are bare semver (0.9.114), no "v" prefix.
semver='^[0-9]+\.[0-9]+\.[0-9]+$'
prev_version="$(git tag --merged HEAD --list --sort=-v:refname | grep -E "$semver" | head -n1 || true)"
newest_version="$(git tag --list --sort=-v:refname | grep -E "$semver" | head -n1 || true)"

if [[ -z "$prev_version" ]]; then
  echo "No release tag found in the history of HEAD. Refusing to guess a first version." >&2
  exit 1
fi

prev_sha="$(git rev-list -n 1 "$prev_version")"
echo "Previous version: ${prev_version} (${prev_sha})"

# A newer release tag that HEAD does not contain. Either HEAD is an older
# commit (a re-run of an old build), or the tag sits off this branch, where
# it would otherwise collide with the next version number.
if [[ "$newest_version" != "$prev_version" ]]; then
  newest_sha="$(git rev-list -n 1 "$newest_version")"
  if git merge-base --is-ancestor "$head_sha" "$newest_sha"; then
    echo "Release ${newest_version} already contains HEAD, so HEAD is older than the last release."
    echo "$newest_version" > "$OUT_DIR/version"
    : > "$OUT_DIR/notes.md"
    echo stale > "$OUT_DIR/action"
    exit 0
  fi
  echo "Release tag ${newest_version} (${newest_sha}) is not in the history of HEAD." >&2
  echo "Refusing to release until that tag is removed or its commit is merged." >&2
  exit 1
fi

if [[ "$prev_sha" == "$head_sha" ]]; then
  echo "HEAD is already released as ${prev_version}."
  echo "$prev_version" > "$OUT_DIR/version"
  : > "$OUT_DIR/notes.md"
  echo existing > "$OUT_DIR/action"
  exit 0
fi

git cliff --config "$CLIFF_CONFIG" "${prev_sha}..${head_sha}" > "$OUT_DIR/notes.md"

echo "CHANGELOG:"
echo "-------------------------------"
cat "$OUT_DIR/notes.md"
echo "-------------------------------"

IFS=. read -r major minor patch <<< "$prev_version"

# Same rule as Concourse, kept word for word so version numbers continue
# unchanged: a minor bump only when the notes contain the lowercase word
# "breaking" or "feature". The "### Features" heading does not match, so a
# feat: commit is a patch bump unless its subject says "feature".
if grep -q breaking "$OUT_DIR/notes.md" || grep -q feature "$OUT_DIR/notes.md"; then
  echo "Breaking change / feature addition found, bumping minor version."
  version="${major}.$((minor + 1)).0"
else
  echo "Only patches and fixes found, bumping patch version."
  version="${major}.${minor}.$((patch + 1))"
fi

echo "Release version: ${version}"
echo "$version" > "$OUT_DIR/version"
echo release > "$OUT_DIR/action"
