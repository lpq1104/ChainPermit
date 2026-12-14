#!/usr/bin/env bash
# 通用链码部署：打包 → 三组织安装 → 三组织批准 → 双组织背书提交；支持升级（sequence 递增）。
#
# 必填：DEPLOY_NAME、DEPLOY_VERSION、DEPLOY_SEQUENCE
# 可选：
#   DEPLOY_PATH       容器内源码路径（默认 /work/selfcheck）
#   DEPLOY_HOST_PATH  宿主源码路径（默认 $ROOT/selfcheck，构建时使用）
#   DEPLOY_BUILD      1 = 先用 nodeenv 容器执行 npm ci && npm run build（TypeScript 链码）
#   DEPLOY_POLICY     背书策略（默认 AND('OrgPMSP.peer','OrgSMSP.peer')）
#   DEPLOY_LABEL      包标签（默认 <name>_<version>）
# 说明：不使用 CC_* 前缀，避免与 .env 中的业务链码名 CC_NAME 冲突。
. "$(dirname "$0")/lib.sh"
require_docker

NAME=${DEPLOY_NAME:?需要 DEPLOY_NAME}
VERSION=${DEPLOY_VERSION:?需要 DEPLOY_VERSION}
SEQUENCE=${DEPLOY_SEQUENCE:?需要 DEPLOY_SEQUENCE}
SRC=${DEPLOY_PATH:-/work/selfcheck}
HOST_SRC=${DEPLOY_HOST_PATH:-$ROOT/selfcheck}
POLICY=${DEPLOY_POLICY:-"AND('OrgPMSP.peer','OrgSMSP.peer')"}
LABEL=${DEPLOY_LABEL:-${NAME}_${VERSION}}
PKG="/work/channel-artifacts/${NAME}_${VERSION}.tar.gz"

if [ "${DEPLOY_BUILD:-0}" = "1" ]; then
  log "构建 $NAME $VERSION（nodeenv ${NODEENV_VERSION}：npm ci + npm run build）"
  docker run --rm -v "$HOST_SRC:/src" -w /src \
    --entrypoint sh "hyperledger/fabric-nodeenv:${NODEENV_VERSION}" -c '
      set -e
      if [ ! -f package-lock.json ]; then npm install --package-lock-only --no-audit --no-fund; fi
      npm ci --no-audit --no-fund
      npm run build
      rm -rf node_modules
    '
fi

log "打包 $NAME $VERSION（label=$LABEL）"
dc exec -T cli peer lifecycle chaincode package "$PKG" --path "$SRC" --lang node --label "$LABEL"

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
[ -n "$PKG_ID" ] || die "未取得 package id（label=$LABEL）"
log "package id: $PKG_ID"

for org in "${PEER_ORGS[@]}"; do
  log "批准 $NAME $VERSION（$org）"
  if ! peer_as "$org" lifecycle chaincode approveformyorg \
    -o orderer.example.com:7050 --tls --cafile "$(orderer_ca)" \
    --channelID "$CHANNEL_NAME" --name "$NAME" --version "$VERSION" \
    --package-id "$PKG_ID" --sequence "$SEQUENCE" --signature-policy "$POLICY"; then
    warn "$org 批准返回非 0（可能已存在相同批准），继续"
  fi
done

if peer_as orgp lifecycle chaincode querycommitted --channelID "$CHANNEL_NAME" --name "$NAME" 2>/dev/null \
  | grep -q "Sequence: ${SEQUENCE},"; then
  log "定义已是 sequence $SEQUENCE，跳过 commit"
else
  log "提交定义（OrgP + OrgS 双背书）"
  peer_as orgp lifecycle chaincode commit \
    -o orderer.example.com:7050 --tls --cafile "$(orderer_ca)" \
    --channelID "$CHANNEL_NAME" --name "$NAME" --version "$VERSION" \
    --sequence "$SEQUENCE" --signature-policy "$POLICY" \
    --peerAddresses "$(peer_endpoint orgp)" --tlsRootCertFiles "$(peer_tls_root orgp)" \
    --peerAddresses "$(peer_endpoint orgs)" --tlsRootCertFiles "$(peer_tls_root orgs)"
fi

log "已提交定义"
peer_as orgp lifecycle chaincode querycommitted --channelID "$CHANNEL_NAME" --name "$NAME"
