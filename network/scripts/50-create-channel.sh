#!/usr/bin/env bash
# 排序节点加入通道、三组织 peer 加入通道，并核对通道信息。
. "$(dirname "$0")/lib.sh"
require_docker

BLOCK="/work/channel-artifacts/$CHANNEL_NAME.block"
[ -f "$ROOT/channel-artifacts/$CHANNEL_NAME.block" ] || die "缺少创世块，先运行 30-artifacts.sh"

log "osnadmin：排序节点加入 $CHANNEL_NAME"
osnadmin() {
  dc exec -T cli osnadmin "$@" \
    -o orderer.example.com:7053 \
    --ca-file "$(orderer_ca)" \
    --client-cert /work/organizations/ordererOrganizations/orderer.example.com/users/orderer-admin@orderer.example.com/tls/server.crt \
    --client-key /work/organizations/ordererOrganizations/orderer.example.com/users/orderer-admin@orderer.example.com/tls/server.key
}
if osnadmin channel list 2>/dev/null | grep -q "\"name\": \"$CHANNEL_NAME\""; then
  log "排序节点已在通道 $CHANNEL_NAME 中，跳过"
else
  osnadmin channel join --channelID "$CHANNEL_NAME" --config-block "$BLOCK"
fi

for org in "${PEER_ORGS[@]}"; do
  log "peer0.${ORG_DOMAIN[$org]} 加入通道"
  if peer_as "$org" channel getinfo -c "$CHANNEL_NAME" >/dev/null 2>&1; then
    log "peer0.${ORG_DOMAIN[$org]} 已在通道中，跳过"
  else
    peer_as "$org" channel join -b "$BLOCK"
  fi
done

log "通道信息（OrgP peer）"
peer_as orgp channel getinfo -c "$CHANNEL_NAME"

log "通道加入完成"
