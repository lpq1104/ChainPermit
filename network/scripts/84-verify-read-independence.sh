#!/usr/bin/env bash
# 读可用性与重启收敛：
#   A) 停 OrgP peer / 停排序节点时，OrgA 审计身份仍可独立查询既有状态
#   B) 停 OrgS peer 期间不能写（AND 策略），恢复后三个 peer 高度一致
. "$(dirname "$0")/lib.sh"
require_docker

mkdir -p "$ROOT/evidence"
OUT="$ROOT/evidence/read-independence-$(date +%Y%m%dT%H%M%S).log"
exec > >(tee "$OUT") 2>&1

query_auditor() {
  peer_as_user orga orga-auditor chaincode query -C "$CHANNEL_NAME" -n "$SELFCHECK_NAME" \
    -c '{"Args":["WhoAmI"]}' 2>&1 | tail -1
}
height() {
  peer_as "$1" channel getinfo -c "$CHANNEL_NAME" 2>/dev/null \
    | sed -n 's/.*"height":\([0-9]*\).*/\1/p' | tail -1
}

log "基线：审计身份查询"
query_auditor || die "基线审计查询失败"

log "A1) 停 OrgP peer 后，OrgA 仍可查询"
dc stop peer0.orgp.example.com >/dev/null
sleep 2
query_auditor || die "OrgP 停机时审计查询应仍可用"
dc start peer0.orgp.example.com >/dev/null
wait_for "peer0.orgp.example.com" 60 "test \"\$(docker inspect -f '{{.State.Running}}' peer0.orgp.example.com)\" = true"

log "A2) 停排序节点后，OrgA 仍可查询（读不依赖排序）"
dc stop orderer.example.com >/dev/null
sleep 2
query_auditor || die "排序停机时审计查询应仍可用"
dc start orderer.example.com >/dev/null
wait_for "orderer" 40 "test \"\$(docker inspect -f '{{.State.Running}}' orderer.example.com)\" = true"

log "A3) 排序节点恢复后等待 Raft 就绪（重试一次双组织写入）"
probe_write() {
  peer_as orgp chaincode invoke -o orderer.example.com:7050 --tls --cafile "$(orderer_ca)" \
    -C "$CHANNEL_NAME" -n "$SELFCHECK_NAME" \
    -c "{\"Args\":[\"Put\",\"read_independence_probe_$(date +%s)\",\"ok\"]}" \
    --waitForEvent --waitForEventTimeout 10s \
    --peerAddresses "$(peer_endpoint orgp)" --tlsRootCertFiles "$(peer_tls_root orgp)" \
    --peerAddresses "$(peer_endpoint orgs)" --tlsRootCertFiles "$(peer_tls_root orgs)"
}
retry_until "排序节点写入" 12 probe_write

log "B) 停 OrgS peer 后恢复，三个 peer 高度一致（缺背书组织的写入失败由 83 验证）"
dc stop peer0.orgs.example.com >/dev/null
sleep 2
dc start peer0.orgs.example.com >/dev/null
wait_for "peer0.orgs.example.com" 60 "test \"\$(docker inspect -f '{{.State.Running}}' peer0.orgs.example.com)\" = true"
sleep 8

H_ORGP=$(height orgp)
H_ORGS=$(height orgs)
H_ORGA=$(height orga)
log "高度：OrgP=$H_ORGP OrgS=$H_ORGS OrgA=$H_ORGA"
[ "$H_ORGP" = "$H_ORGS" ] && [ "$H_ORGS" = "$H_ORGA" ] || die "恢复后高度不一致"
log "读可用性与重启收敛验证通过（证据：$OUT）"
