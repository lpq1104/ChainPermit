#!/usr/bin/env bash
# 升级治理验证：单组织升级不生效；双组织批准升级生效。
# 前置：cpnetcheck 已部署（任意 sequence），本脚本在其上再升一个 sequence。
. "$(dirname "$0")/lib.sh"
require_docker

mkdir -p "$ROOT/evidence"
OUT="$ROOT/evidence/upgrade-$(date +%Y%m%dT%H%M%S).log"
exec > >(tee "$OUT") 2>&1

NAME="${SELFCHECK_NAME}"
CUR=$(peer_as orgp lifecycle chaincode querycommitted --channelID "$CHANNEL_NAME" --name "$NAME" 2>/dev/null)
CUR_SEQ=$(echo "$CUR" | sed -n 's/.*Sequence: \([0-9]*\).*/\1/p' | head -1)
CUR_VER=$(echo "$CUR" | sed -n 's/.*Version: \([^,]*\),.*/\1/p' | head -1)
NEXT_SEQ=$((CUR_SEQ + 1))
NEXT_VER="1.${NEXT_SEQ}"
POLICY="AND('OrgPMSP.peer','OrgSMSP.peer')"
PKG_ID=$(peer_as orgp lifecycle chaincode queryinstalled 2>/dev/null \
  | sed -n "s/^Package ID: \(${NAME}_[^:]*:[a-f0-9]*\).*/\1/p" | head -1)

log "当前定义：$NAME version=$CUR_VER sequence=$CUR_SEQ；package=$PKG_ID"

log "A) 仅 OrgP 批准并背书提交 $NEXT_VER / sequence $NEXT_SEQ（预期不生效）"
if ! peer_as orgp lifecycle chaincode approveformyorg \
  -o orderer.example.com:7050 --tls --cafile "$(orderer_ca)" \
  --channelID "$CHANNEL_NAME" --name "$NAME" --version "$NEXT_VER" \
  --package-id "$PKG_ID" --sequence "$NEXT_SEQ" --signature-policy "$POLICY"; then
  warn "批准返回非 0（可能已存在），继续"
fi
set +e
peer_as orgp lifecycle chaincode commit \
  -o orderer.example.com:7050 --tls --cafile "$(orderer_ca)" \
  --channelID "$CHANNEL_NAME" --name "$NAME" --version "$NEXT_VER" \
  --sequence "$NEXT_SEQ" --signature-policy "$POLICY" \
  --peerAddresses "$(peer_endpoint orgp)" --tlsRootCertFiles "$(peer_tls_root orgp)"
RC_SINGLE=$?
set -e
log "单组织提交返回码=$RC_SINGLE（非 0 表示未生效）"
peer_as orgp lifecycle chaincode querycommitted --channelID "$CHANNEL_NAME" --name "$NAME"

log "B) OrgP + OrgS 双批准双背书提交同一升级（预期生效）"
if ! peer_as orgs lifecycle chaincode approveformyorg \
  -o orderer.example.com:7050 --tls --cafile "$(orderer_ca)" \
  --channelID "$CHANNEL_NAME" --name "$NAME" --version "$NEXT_VER" \
  --package-id "$PKG_ID" --sequence "$NEXT_SEQ" --signature-policy "$POLICY"; then
  warn "OrgS 批准返回非 0（可能已存在），继续"
fi
peer_as orgp lifecycle chaincode commit \
  -o orderer.example.com:7050 --tls --cafile "$(orderer_ca)" \
  --channelID "$CHANNEL_NAME" --name "$NAME" --version "$NEXT_VER" \
  --sequence "$NEXT_SEQ" --signature-policy "$POLICY" \
  --peerAddresses "$(peer_endpoint orgp)" --tlsRootCertFiles "$(peer_tls_root orgp)" \
  --peerAddresses "$(peer_endpoint orgs)" --tlsRootCertFiles "$(peer_tls_root orgs)"

AFTER=$(peer_as orgp lifecycle chaincode querycommitted --channelID "$CHANNEL_NAME" --name "$NAME" 2>/dev/null)
echo "$AFTER"
echo "$AFTER" | grep -q "Sequence: $NEXT_SEQ," || die "双组织升级未生效"
[ "$RC_SINGLE" -ne 0 ] || die "单组织升级不应生效"

log "C) OrgA 对已提交的新 sequence 补批准（让审计 peer 能执行新版本；不改变提交门槛）"
if ! peer_as orga lifecycle chaincode approveformyorg \
  -o orderer.example.com:7050 --tls --cafile "$(orderer_ca)" \
  --channelID "$CHANNEL_NAME" --name "$NAME" --version "$NEXT_VER" \
  --package-id "$PKG_ID" --sequence "$NEXT_SEQ" --signature-policy "$POLICY"; then
  warn "OrgA 补批准返回非 0（可能已生效），继续"
fi
# 审计 peer 首次拉起新版本链码容器可能较慢，有限重试
AUDITOR_OK=""
for i in $(seq 1 20); do
  if AUDITOR_OK=$(peer_as_user orga orga-auditor chaincode query -C "$CHANNEL_NAME" -n "$NAME" \
    -c '{"Args":["WhoAmI"]}' 2>/dev/null | tail -1) && [ -n "$AUDITOR_OK" ]; then
    break
  fi
  AUDITOR_OK=""
  sleep 3
done
[ -n "$AUDITOR_OK" ] || die "OrgA 审计身份查询新版本失败"
echo "$AUDITOR_OK"
log "升级治理验证通过：单组织不生效、双组织生效（证据：$OUT）"
