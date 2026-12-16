#!/usr/bin/env bash
# 业务链码的离线写入验证：缺任一必需背书组织时，业务写交易不能生效。
#   1) 双组织齐备：CreateGrant 提交 VALID
#   2) 停 OrgP peer：仅 OrgS 背书提交同一类写入 → 不生效
#   3) 恢复后再次提交 → VALID
. "$(dirname "$0")/lib.sh"
require_docker

mkdir -p "$ROOT/evidence"
OUT="$ROOT/evidence/business-offline-$(date +%Y%m%dT%H%M%S).log"
exec > >(tee "$OUT") 2>&1

NAME="${CC_NAME:-chainpermit}"
AGENT=$(dc exec -T cli jq -r '.identities[] | select(.role=="agent") | .canonicalIdentity' \
  /work/identities/identity-map.json)
[ -n "$AGENT" ] || die "identity-map.json 中找不到 agent 身份"

grant_json() {
  local prefix=$1
  printf '{"grantId":"%s_grant","taskId":"%s_task","agentIdentity":"%s","allowedSuppliers":["supplier_01"],"allowedActions":["CREATE_ORDER"],"budgetLimit":200000,"policyVersion":"v1"}' \
    "$prefix" "$prefix" "$AGENT"
}

create_grant() {
  local prefix=$1
  shift
  local payload
  payload=$(dc exec -T cli jq -cn --arg g "$(grant_json "$prefix")" '{Args:["CreateGrant",$g]}')
  # 业务链码按注册表校验签名身份，必须用 supervisor 而不是网络管理员
  peer_as_user orgp orgp-supervisor chaincode invoke -o orderer.example.com:7050 --tls --cafile "$(orderer_ca)" \
    -C "$CHANNEL_NAME" -n "$NAME" -c "$payload" \
    --waitForEvent --waitForEventTimeout 20s "$@"
}

STAMP=$(date +%s)

log "1) 双组织齐备：CreateGrant"
create_grant "bizoff_${STAMP}_base" \
  --peerAddresses "$(peer_endpoint orgp)" --tlsRootCertFiles "$(peer_tls_root orgp)" \
  --peerAddresses "$(peer_endpoint orgs)" --tlsRootCertFiles "$(peer_tls_root orgs)" \
  || die "基线业务写入失败"

log "2) 停 OrgP peer，仅用 OrgS 背书提交业务写入（预期不生效）"
dc stop peer0.orgp.example.com >/dev/null
sleep 2
set +e
create_grant "bizoff_${STAMP}_noorgp" \
  --peerAddresses "$(peer_endpoint orgs)" --tlsRootCertFiles "$(peer_tls_root orgs)"
RC=$?
set -e
log "缺 OrgP 背书时业务写入返回码=$RC（非 0 表示未生效）"

log "3) 恢复 OrgP peer 后重试"
dc start peer0.orgp.example.com >/dev/null
wait_for "peer0.orgp.example.com" 60 "test \"\$(docker inspect -f '{{.State.Running}}' peer0.orgp.example.com)\" = true"
retry_until "OrgP 恢复后可写" 15 create_grant "bizoff_${STAMP}_back" \
  --peerAddresses "$(peer_endpoint orgp)" --tlsRootCertFiles "$(peer_tls_root orgp)" \
  --peerAddresses "$(peer_endpoint orgs)" --tlsRootCertFiles "$(peer_tls_root orgs)"

[ $RC -ne 0 ] || die "缺 OrgP 背书时业务写入不应成功"
log "业务链码离线验证通过（证据：$OUT）"
