#!/usr/bin/env bash
# 部署网络自检链码 cpnetcheck（非业务链码），背书策略 AND(OrgP.peer,OrgS.peer)。
. "$(dirname "$0")/lib.sh"
require_docker

NAME="${SELFCHECK_NAME}"
VERSION="${SELFCHECK_VERSION:-1.0}"
SEQUENCE="${SELFCHECK_SEQUENCE:-1}"
LABEL="${NAME}_${VERSION}"
PKG="/work/channel-artifacts/${NAME}.tar.gz"
POLICY="AND('OrgPMSP.peer','OrgSMSP.peer')"

log "打包 $NAME $VERSION（node，运行时由 fabric-nodeenv:${NODEENV_VERSION} 提供 Node 22）"
dc exec -T cli peer lifecycle chaincode package "$PKG" \
  --path /work/selfcheck --lang node --label "$LABEL"

for org in "${PEER_ORGS[@]}"; do
  if peer_as "$org" lifecycle chaincode queryinstalled 2>/dev/null | grep -q "Label: ${LABEL}"; then
    log "peer0.${ORG_DOMAIN[$org]} 已安装 $LABEL，跳过"
  else
    log "安装到 peer0.${ORG_DOMAIN[$org]}"
    peer_as "$org" lifecycle chaincode install "$PKG"
  fi
done

PKG_ID=$(peer_as orgp lifecycle chaincode queryinstalled 2>/dev/null \
  | sed -n "s/^Package ID: \(${LABEL}:[a-f0-9]*\).*/\1/p" | head -1)
[ -n "$PKG_ID" ] || die "未取得 package id"
log "package id: $PKG_ID"

# OrgA 的批准只用于让本组织 peer 能执行链码（审计查询）；
# 提交门槛由 LifecycleEndorsement=AND(OrgP,OrgS) 决定，OrgA 不在门槛内。
for org in orgp orgs orga; do
  log "批准 $NAME（$org）"
  peer_as "$org" lifecycle chaincode approveformyorg \
    -o orderer.example.com:7050 --tls --cafile "$(orderer_ca)" \
    --channelID "$CHANNEL_NAME" --name "$NAME" --version "$VERSION" \
    --package-id "$PKG_ID" --sequence "$SEQUENCE" --signature-policy "$POLICY"
done

log "checkcommitreadiness"
peer_as orgp lifecycle chaincode checkcommitreadiness \
  --channelID "$CHANNEL_NAME" --name "$NAME" --version "$VERSION" \
  --sequence "$SEQUENCE" --signature-policy "$POLICY" --output json

if peer_as orgp lifecycle chaincode querycommitted --channelID "$CHANNEL_NAME" --name "$NAME" 2>/dev/null \
  | grep -q "Sequence: ${SEQUENCE},"; then
  log "定义已提交（sequence $SEQUENCE），跳过 commit"
else
  log "提交链码定义（需 OrgP 与 OrgS 双背书）"
  peer_as orgp lifecycle chaincode commit \
    -o orderer.example.com:7050 --tls --cafile "$(orderer_ca)" \
    --channelID "$CHANNEL_NAME" --name "$NAME" --version "$VERSION" \
    --sequence "$SEQUENCE" --signature-policy "$POLICY" \
    --peerAddresses "$(peer_endpoint orgp)" --tlsRootCertFiles "$(peer_tls_root orgp)" \
    --peerAddresses "$(peer_endpoint orgs)" --tlsRootCertFiles "$(peer_tls_root orgs)"
fi

log "已提交定义"
peer_as orgp lifecycle chaincode querycommitted --channelID "$CHANNEL_NAME" --name "$NAME"
