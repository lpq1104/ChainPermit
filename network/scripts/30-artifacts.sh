#!/usr/bin/env bash
# 生成通道创世块（无系统通道）。
. "$(dirname "$0")/lib.sh"
require_docker

mkdir -p "$ROOT/channel-artifacts"

log "校验 MSP 是否齐备"
for org in "${PEER_ORGS[@]}"; do
  test -d "$ROOT/organizations/peerOrganizations/${ORG_DOMAIN[$org]}/msp/cacerts" \
    || die "缺少 ${ORG_DOMAIN[$org]} 的 MSP，先运行 20-enroll.sh"
done
test -d "$ROOT/organizations/ordererOrganizations/orderer.example.com/msp/cacerts" \
  || die "缺少 OrdererOrg MSP，先运行 20-enroll.sh"
test -f "$ROOT/organizations/ordererOrganizations/orderer.example.com/orderers/orderer.example.com/tls/server.crt" \
  || die "缺少 orderer TLS 证书，先运行 20-enroll.sh"

log "configtxgen 生成 $CHANNEL_NAME 创世块"
dc exec -T -e FABRIC_CFG_PATH=/work cli configtxgen \
  -profile ChainPermitGenesis \
  -channelID "$CHANNEL_NAME" \
  -outputBlock "/work/channel-artifacts/$CHANNEL_NAME.block"

log "创世块已生成：channel-artifacts/$CHANNEL_NAME.block"
ls -l "$ROOT/channel-artifacts"

