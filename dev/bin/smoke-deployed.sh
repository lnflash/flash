#!/usr/bin/env bash
# Post-deploy API smoke run against a deployed environment.
#
#   dev/bin/smoke-deployed.sh test            # after a deploy to TEST
#   dev/bin/smoke-deployed.sh prod            # after a deploy to PRODUCTION
#   dev/bin/smoke-deployed.sh test 08         # one spec only (jest name filter)
#
# Read-only by default on both: queries, a schema comparison and a static check
# of the apps' operations. Nothing is written and no money can move. For prod
# that is enforced (the suite refuses SMOKE_READ_ONLY=false there); for test,
# export SMOKE_READ_ONLY=false to also run the mutating specs.
#
# Optional, to cover the signed-in screens as well (login only, still no
# writes): export SMOKE_PHONE_A and SMOKE_CODE for an account listed under
# test_accounts in that environment. Never put them on the command line.
#
# See test/flash/smoke/README.md.
set -euo pipefail

ENV_NAME="${1:-}"
FILTER="${2:-}"

case "$ENV_NAME" in
  test) ENDPOINT="https://api.test.flashapp.me/graphql" ;;
  prod)
    ENDPOINT="https://api.flashapp.me/graphql"
    export SMOKE_READ_ONLY=true
    ;;
  *)
    echo "usage: $0 <test|prod> [spec filter]" >&2
    exit 2
    ;;
esac

cd "$(dirname "$0")/../.."

# The argument decides the target. An endpoint left exported in the shell must
# never redirect a "prod" run to another environment (or the reverse), so the
# only way around the table above is the deliberately named override.
if [ -n "${SMOKE_ENDPOINT_OVERRIDE:-}" ]; then
  echo "smoke: WARNING endpoint overridden, this run does NOT check $ENV_NAME: $SMOKE_ENDPOINT_OVERRIDE" >&2
  ENDPOINT="$SMOKE_ENDPOINT_OVERRIDE"
  if [ -n "${SMOKE_API_KEY:-}" ]; then
    # The key belongs to $ENV_NAME; it is never sent to another endpoint.
    echo "smoke: SMOKE_API_KEY ignored for the overridden endpoint" >&2
    unset SMOKE_API_KEY
  fi
fi
export SMOKE_ENDPOINT="$ENDPOINT"
# Deployed environments run a real IBEX backend, so balances resolve.
export SMOKE_BACKEND_FULL="${SMOKE_BACKEND_FULL:-true}"

echo "smoke: $ENV_NAME -> $SMOKE_ENDPOINT (read-only: ${SMOKE_READ_ONLY:-true})" >&2
TEST="$FILTER" exec yarn -s test:smoke
