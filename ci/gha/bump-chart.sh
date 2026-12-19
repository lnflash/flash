#!/bin/bash
# Points the flash chart at freshly built images, the way the Concourse
# `bump-image-in-chart` job did (ci/tasks/bump-image-digest.sh and
# ci/tasks/open-charts-pr.sh). Edits the charts checkout in place and writes
# the pull request body. It does not commit, push or open anything.
#
# Needs: mikefarah yq v4, git-cliff, a full clone of flash.
# Env:
#   FLASH_DIR, CHARTS_DIR          checkouts (charts on its base branch)
#   APP_DIGEST, MIGRATE_DIGEST, WEBSOCKET_DIGEST
#   APP_VERSION                    release version, e.g. 0.9.115
#   OUT_DIR                        where body.md and the result files go
# Writes: $OUT_DIR/body.md, $OUT_DIR/ref, $OUT_DIR/chart_version,
#         $OUT_DIR/breaking (true|false), $OUT_DIR/changed (true|false)

set -euo pipefail

: "${FLASH_DIR:?}" "${CHARTS_DIR:?}" "${APP_VERSION:?}"
: "${APP_DIGEST:?}" "${MIGRATE_DIGEST:?}" "${WEBSOCKET_DIGEST:?}"
OUT_DIR="${OUT_DIR:-bump-out}"
mkdir -p "$OUT_DIR"
OUT_DIR="$(cd "$OUT_DIR" && pwd)"
CLIFF_CONFIG="${CLIFF_CONFIG:-ci/vendor/config/git-cliff.toml}"

values="$CHARTS_DIR/charts/flash/values.yaml"
chart="$CHARTS_DIR/charts/flash/Chart.yaml"

ref="$(git -C "$FLASH_DIR" rev-parse --short=7 HEAD)"
old_ref="$(yq e '.galoy.images.app.git_ref' "$values")"
echo "$ref" > "$OUT_DIR/ref"

if [[ "$old_ref" == "$ref" ]]; then
  echo "Chart already points at ${ref}; nothing to bump."
  echo false > "$OUT_DIR/changed"
  exit 0
fi

mkdir -p "$CHARTS_DIR/charts/flash/apollo-router"
cp "$FLASH_DIR/dev/apollo-federation/supergraph.graphql" \
  "$CHARTS_DIR/charts/flash/apollo-router/supergraph.graphql"

export ref APP_DIGEST MIGRATE_DIGEST WEBSOCKET_DIGEST APP_VERSION
yq -i e '.galoy.images.app.digest = strenv(APP_DIGEST)' "$values"
yq -i e '.galoy.images.app.git_ref = strenv(ref)' "$values"
yq -i e '.galoy.images.mongodbMigrate.digest = strenv(MIGRATE_DIGEST)' "$values"
yq -i e '.galoy.images.websocket.digest = strenv(WEBSOCKET_DIGEST)' "$values"
yq -i e '.appVersion = strenv(APP_VERSION)' "$chart"

# The chart's own patch version must move on every image bump. The charts repo
# publishes with a push that treats "already exists" as success, so an
# unchanged version would silently keep the old chart in the registry.
chart_version="$(yq e '.version' "$chart")"
new_chart_version="$(echo "$chart_version" | awk -F. '{ printf "%d.%d.%d", $1, $2, $3 + 1 }')"
export new_chart_version
yq -i e '.version = strenv(new_chart_version)' "$chart"
echo "$new_chart_version" > "$OUT_DIR/chart_version"

cat > "$OUT_DIR/body.md" <<BODY
# Bump flash image

The flash image will be bumped to digest:
\`\`\`
${APP_DIGEST}
\`\`\`

The mongodbMigrate image will be bumped to digest:
\`\`\`
${MIGRATE_DIGEST}
\`\`\`

The websocket image will be bumped to digest:
\`\`\`
${WEBSOCKET_DIGEST}
\`\`\`

Code diff contained in this image:

https://github.com/lnflash/flash/compare/${old_ref}...${ref}
BODY

# Label the pull request "breaking" when the commits since the chart's last
# image say so. An unknown old ref (first run, rewritten history) is not fatal.
breaking=false
if git -C "$FLASH_DIR" cat-file -e "${old_ref}^{commit}" 2>/dev/null; then
  notes="$(cd "$FLASH_DIR" && git cliff --config "$CLIFF_CONFIG" "${old_ref}..${ref}")"
  if grep -q breaking <<< "$notes"; then
    breaking=true
  fi
else
  echo "Old ref '${old_ref}' is not in the flash history; skipping the breaking check."
fi
echo "$breaking" > "$OUT_DIR/breaking"
echo true > "$OUT_DIR/changed"

echo "Chart ${chart_version} -> ${new_chart_version}, image ${old_ref} -> ${ref}, breaking=${breaking}"
