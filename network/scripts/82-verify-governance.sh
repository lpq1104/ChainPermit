#!/usr/bin/env bash
# 治理验证（与业务背书分开）：
#   1) 单组织（仅 OrgP）批准并背书提交新 sequence → 交易应被判 INVALID，定义不生效
#   2) 仅 OrgP 管理员签名把 Endorsement 规则降为 OR('OrgPMSP.peer') → 排序节点拒绝
. "$(dirname "$0")/lib.sh"
require_docker

mkdir -p "$ROOT/evidence"
OUT="$ROOT/evidence/governance-$(date +%Y%m%dT%H%M%S).log"
exec > >(tee "$OUT") 2>&1

NAME="${SELFCHECK_NAME}"
CUR_SEQ=$(peer_as orgp lifecycle chaincode querycommitted --channelID "$CHANNEL_NAME" --name "$NAME" 2>/dev/null \
  | sed -n 's/.*Sequence: \([0-9]*\).*/\1/p' | head -1)
CUR_VER=$(peer_as orgp lifecycle chaincode querycommitted --channelID "$CHANNEL_NAME" --name "$NAME" 2>/dev/null \
  | sed -n 's/.*Version: \([^,]*\),.*/\1/p' | head -1)
NEXT_SEQ=$((CUR_SEQ + 1))
NEXT_VER="${CUR_VER}.1"
POLICY="AND('OrgPMSP.peer','OrgSMSP.peer')"
PKG_ID=$(peer_as orgp lifecycle chaincode queryinstalled 2>/dev/null \
  | sed -n "s/^Package ID: \(${NAME}_[^:]*:[a-f0-9]*\).*/\1/p" | head -1)

log "当前定义：$NAME version=$CUR_VER sequence=$CUR_SEQ；package=$PKG_ID"

log "1) 仅 OrgP 批准 sequence $NEXT_SEQ"
if ! peer_as orgp lifecycle chaincode approveformyorg \
  -o orderer.example.com:7050 --tls --cafile "$(orderer_ca)" \
  --channelID "$CHANNEL_NAME" --name "$NAME" --version "$NEXT_VER" \
  --package-id "$PKG_ID" --sequence "$NEXT_SEQ" --signature-policy "$POLICY"; then
  warn "批准返回非 0（可能已存在相同批准），继续验证提交门槛"
fi

log "1) 仅 OrgP 背书提交（预期 INVALID，定义不生效）"
set +e
peer_as orgp lifecycle chaincode commit \
  -o orderer.example.com:7050 --tls --cafile "$(orderer_ca)" \
  --channelID "$CHANNEL_NAME" --name "$NAME" --version "$NEXT_VER" \
  --sequence "$NEXT_SEQ" --signature-policy "$POLICY" \
  --peerAddresses "$(peer_endpoint orgp)" --tlsRootCertFiles "$(peer_tls_root orgp)"
COMMIT_RC=$?
set -e
log "commit 返回码=$COMMIT_RC（非 0 或 INVALID 均表示未生效）"

log "1) 复核：链上定义仍应为 sequence $CUR_SEQ"
peer_as orgp lifecycle chaincode querycommitted --channelID "$CHANNEL_NAME" --name "$NAME"

log "2) 单组织降级背书规则（仅 OrgP 管理员签名）"
WORK="/work/channel-artifacts/gov"
mkdir -p "$ROOT/channel-artifacts/gov"
dc exec -T \
  -e CORE_PEER_TLS_ENABLED=true \
  -e CORE_PEER_LOCALMSPID=OrgPMSP \
  -e CORE_PEER_MSPCONFIGPATH="/work/organizations/peerOrganizations/orgp.example.com/users/orgp-admin@orgp.example.com/msp" \
  -e CORE_PEER_ADDRESS="peer0.orgp.example.com:7051" \
  -e CORE_PEER_TLS_ROOTCERT_FILE="$(peer_tls_root orgp)" \
  cli bash /work/tools/gov-lower-endorsement.sh "$CHANNEL_NAME" "$WORK"

log "2) 提交降级更新（预期被排序节点拒绝）"
set +e
peer_as orgp channel update -f "$WORK/update_envelope.pb" -c "$CHANNEL_NAME" \
  -o orderer.example.com:7050 --tls --cafile "$(orderer_ca)"
UPDATE_RC=$?
set -e
log "channel update 返回码=$UPDATE_RC（非 0 表示拒绝）"

log "2) 复核：Endorsement 规则应仍为 $POLICY"
dc exec -T cli sh -c "jq -r '.channel_group.groups.Application.policies.Endorsement.policy.value.rule' $WORK/config.json"

if [ $COMMIT_RC -eq 0 ] || [ $UPDATE_RC -eq 0 ]; then
  die "治理门槛未生效：单组织操作未被拒绝"
fi
log "治理验证通过：单组织提交与单组织降级均被拒绝（证据：$OUT）"
