#!/usr/bin/env bash
# 离线可用性验证：
#   A) 排序节点停机 → 写交易不能提交；恢复后写入成功
#   B) OrgP peer 停机 → 仅有 OrgS 背书无法满足 AND 策略，写交易不生效；恢复后成功
. "$(dirname "$0")/lib.sh"
require_docker

mkdir -p "$ROOT/evidence"
OUT="$ROOT/evidence/offline-$(date +%Y%m%dT%H%M%S).log"
exec > >(tee "$OUT") 2>&1

KEY="cpnetcheck_offline_$(date +%s)"
invoke() {
  local key=$1 value=$2
  shift 2
  peer_as orgp chaincode invoke -o orderer.example.com:7050 --tls --cafile "$(orderer_ca)" \
    -C "$CHANNEL_NAME" -n "$SELFCHECK_NAME" \
    -c "{\"Args\":[\"Put\",\"$key\",\"$value\"]}" \
    --waitForEvent --waitForEventTimeout 20s "$@"
}
both() {
  invoke "$1" "$2" \
    --peerAddresses "$(peer_endpoint orgp)" --tlsRootCertFiles "$(peer_tls_root orgp)" \
    --peerAddresses "$(peer_endpoint orgs)" --tlsRootCertFiles "$(peer_tls_root orgs)"
}

log "基线：双组织齐备写入"
both "${KEY}_base" "ok" || die "基线写入失败"

log "A) 停止排序节点"
dc stop orderer.example.com >/dev/null
sleep 2
set +e
both "${KEY}_noorderer" "x"
RC_ORDERER=$?
set -e
log "排序停机时写入返回码=$RC_ORDERER（非 0 表示未提交）"
dc start orderer.example.com >/dev/null
wait_for "orderer" 40 "test \"\$(docker inspect -f '{{.State.Running}}' orderer.example.com)\" = true"
# 单节点 Raft 重新选主需要数秒，重试直到写入成功
retry_until "排序恢复后可写" 15 both "${KEY}_afterorderer" "ok"

log "B) 停止 OrgP peer，只用 OrgS 背书提交"
dc stop peer0.orgp.example.com >/dev/null
sleep 2
set +e
invoke "${KEY}_noorgp" "x" \
  --peerAddresses "$(peer_endpoint orgs)" --tlsRootCertFiles "$(peer_tls_root orgs)"
RC_ORGP=$?
set -e
log "缺 OrgP 背书写入返回码=$RC_ORGP（非 0 表示未生效）"
dc start peer0.orgp.example.com >/dev/null
wait_for "peer0.orgp.example.com" 60 "test \"\$(docker inspect -f '{{.State.Running}}' peer0.orgp.example.com)\" = true"
retry_until "OrgP 恢复后可写" 15 both "${KEY}_afterorgp" "ok"

if [ $RC_ORDERER -eq 0 ] || [ $RC_ORGP -eq 0 ]; then
  die "离线场景未按预期失败"
fi
log "离线验证通过（证据：$OUT）"
