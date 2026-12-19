#!/usr/bin/env bash
# 记录本次部署的 Git 版本、镜像、链码 version/sequence、端点，写入 evidence/deploy-info.json。
. "$(dirname "$0")/lib.sh"
require_docker

mkdir -p "$ROOT/evidence"
OUT="$ROOT/evidence/deploy-info.json"

git_sha=$(git -C "$ROOT/.." rev-parse HEAD 2>/dev/null || echo unknown)
git_branch=$(git -C "$ROOT/.." rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown)
git_dirty=$(if git -C "$ROOT/.." diff --quiet 2>/dev/null; then echo false; else echo true; fi)
docker_ver=$(docker version --format '{{.Server.Version}}' 2>/dev/null || echo unknown)
height=$(peer_as orgp channel getinfo -c "$CHANNEL_NAME" 2>/dev/null \
  | sed -n 's/.*"height":\([0-9]*\).*/\1/p' | tail -1)

read_version_sequence() {
  peer_as orgp lifecycle chaincode querycommitted --channelID "$CHANNEL_NAME" --name "$1" 2>/dev/null \
    | sed -n 's/^Version: \([^,]*\), Sequence: \([0-9]*\),.*/\1 \2/p' | head -1
}

read -r self_ver self_seq <<<"$(read_version_sequence "$SELFCHECK_NAME")"
read -r cc_ver cc_seq <<<"$(read_version_sequence "$CC_NAME")"

images=$(docker images --format '{{.Repository}}:{{.Tag}}={{.ID}}' 2>/dev/null \
  | grep -E '^hyperledger/fabric-(peer|orderer|tools|ca|nodeenv):' | sort | paste -sd ',' - | sed 's/,/", "/g')

cat >"$OUT" <<EOF
{
  "schemaVersion": 1,
  "generatedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "git": { "commit": "$git_sha", "branch": "$git_branch", "workingTreeModified": $git_dirty },
  "host": {
    "wsl": "$(grep -qi microsoft /proc/version 2>/dev/null && echo true || echo false)",
    "dockerServerVersion": "$docker_ver"
  },
  "fabric": {
    "peerOrdererTools": "$FABRIC_VERSION",
    "ca": "$FABRIC_CA_VERSION",
    "nodeenv": "$NODEENV_VERSION",
    "channel": "$CHANNEL_NAME",
    "height": ${height:-0}
  },
  "chaincodes": [
    { "name": "$SELFCHECK_NAME", "version": "${self_ver:-?}", "sequence": ${self_seq:-0} },
    { "name": "$CC_NAME", "version": "${cc_ver:-?}", "sequence": ${cc_seq:-0} }
  ],
  "images": ["$images"],
  "endpoints": {
    "orderer": "localhost:7050",
    "orgp": "localhost:${PEER_PORT[orgp]}",
    "orgs": "localhost:${PEER_PORT[orgs]}",
    "orga": "localhost:${PEER_PORT[orga]}"
  },
  "files": {
    "connections": "network/connections",
    "identityMap": "network/identities/identity-map.json",
    "peerTlsCa": "network/organizations/peerOrganizations/<org>/peers/peer0.<org>/tls/ca.crt"
  }
}
EOF

log "部署信息已写入 evidence/deploy-info.json"
cat "$OUT"
