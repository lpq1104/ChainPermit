#!/usr/bin/env bash
# 验证业务背书策略 AND(OrgP.peer, OrgS.peer)：
#   1) 两组织齐备 → 写入成功
#   2) 停掉 OrgS peer → 写入失败（不产生新结果）
#   3) 恢复 OrgS peer → 写入成功
. "$(dirname "$0")/lib.sh"
require_docker

KEY="cpnetcheck_endorse_$(date +%s)"
invoke_both() {
  peer_as orgp chaincode invoke -o orderer.example.com:7050 --tls --cafile "$(orderer_ca)" \
    -C "$CHANNEL_NAME" -n "$SELFCHECK_NAME" \
    -c "{\"Args\":[\"Put\",\"$KEY\",\"$1\"]}" \
    --waitForEvent --waitForEventTimeout 20s \
    --peerAddresses "$(peer_endpoint orgp)" --tlsRootCertFiles "$(peer_tls_root orgp)" \
    --peerAddresses "$(peer_endpoint orgs)" --tlsRootCertFiles "$(peer_tls_root orgs)"
}

log "1) 双组织齐备：写入 $KEY"
invoke_both "both-up" || die "双组织齐备时写入应成功"

log "2) 停止 OrgS peer"
dc stop peer0.orgs.example.com >/dev/null
sleep 2
set +e
OUT=$(invoke_both "orgs-down" 2>&1)
RC=$?
set -e
echo "$OUT" | tail -5
if [ $RC -eq 0 ]; then
  die "OrgS peer 停止后写入不应成功"
fi
log "已确认：缺 OrgS 背书时写入失败"

log "3) 恢复 OrgS peer"
dc start peer0.orgs.example.com >/dev/null
wait_for "peer0.orgs.example.com" 60 "test \"\$(docker inspect -f '{{.State.Running}}' peer0.orgs.example.com)\" = true"
sleep 3
invoke_both "orgs-back" || die "恢复后写入应成功"
log "背书策略验证通过"

