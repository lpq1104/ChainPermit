#!/usr/bin/env bash
set -euo pipefail
REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
source "$REPO/network/scripts/lib.sh"
peer_as orgp lifecycle chaincode querycommitted --channelID chainpermit --name chainpermit
peer_as orgp lifecycle chaincode queryinstalled
peer_as_user orgp orgp-supervisor chaincode query -C chainpermit -n cpnetcheck -c '{"Args":["WhoAmI"]}'
docker ps --format '{{.Names}} {{.Status}}'
