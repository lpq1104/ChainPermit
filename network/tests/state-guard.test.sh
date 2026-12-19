#!/usr/bin/env bash
set -euo pipefail
SOURCE=$(cd "$(dirname "$0")/.." && pwd)
ROOT=$(mktemp -d /tmp/chainpermit-guard-XXXXXX)
trap 'case "$ROOT" in /tmp/chainpermit-guard-*) rm -rf -- "$ROOT" ;; esac' EXIT
. "$SOURCE/scripts/state-guard.sh"
die() { echo "$*" >&2; exit 1; }
MOCK_STATE=empty
docker() {
  case "$MOCK_STATE" in
    empty) return 0 ;;
    containers) if [ "$1" = ps ]; then echo existing; fi ;;
    volumes) if [ "$1" = volume ]; then echo ledger; fi ;;
    failed) return 1 ;;
  esac
}
require_fresh_network
for MOCK_STATE in containers volumes failed; do
  if (require_fresh_network); then echo "guard failed: $MOCK_STATE"; exit 1; fi
done
MOCK_STATE=empty
mkdir "$ROOT/organizations"
printf preserved > "$ROOT/organizations/sentinel"
if (require_fresh_network); then echo 'guard failed: identity'; exit 1; fi
[ "$(cat "$ROOT/organizations/sentinel")" = preserved ]
echo 'STATE_GUARD_OK: fresh, containers, volumes, inspect failure, identity preservation'
