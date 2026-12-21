#!/usr/bin/env bash
# 治理窗口执行与记录：先验证单组织不生效（82），再验证双组织批准后生效（86），
# 记录起止时间、前后 version/sequence 与是否回滚。
#
# 只影响自检链码 cpnetcheck 的 sequence；业务链码 chainpermit 不应变化（脚本会断言）。
# 用法：bash scripts/89-governance-window.sh
. "$(dirname "$0")/lib.sh"
require_docker

mkdir -p "$ROOT/evidence"
STAMP=$(date +%Y%m%dT%H%M%S)
OUT="$ROOT/evidence/governance-window-$STAMP.json"
LOG="$ROOT/evidence/governance-window-$STAMP.log"

# 预检：确保容器/链码可调用，并预热三个组织 peer 的链码容器
log "预检：修复与身份检查（预热各组织 peer 的链码容器）"
bash "$ROOT/scripts/98-repair.sh" >/dev/null 2>&1 || true
if ! bash "$ROOT/scripts/80-verify-identity.sh" >"$ROOT/evidence/governance-window-$STAMP-preflight.log" 2>&1; then
  die "预检失败：80-verify-identity.sh 未通过，见 evidence/governance-window-$STAMP-preflight.log（常见原因：.env 的 DOCKER_ENDPOINT 未改为 tcp://docker-api-proxy:2375 且 peer 未重建）"
fi

read_cc() {
  peer_as orgp lifecycle chaincode querycommitted --channelID "$CHANNEL_NAME" --name "$1" 2>/dev/null \
    | sed -n 's/^Version: \([^,]*\), Sequence: \([0-9]*\),.*/\1 \2/p' | head -1
}

read -r CP_BEFORE_VER CP_BEFORE_SEQ <<<"$(read_cc "$SELFCHECK_NAME")"
read -r CC_BEFORE_VER CC_BEFORE_SEQ <<<"$(read_cc "$CC_NAME")"
STARTED=$(date -u +%Y-%m-%dT%H:%M:%SZ)

log "治理窗口开始：$STARTED（执行人：${GOV_EXECUTOR:-2号}）"
log "前：$SELFCHECK_NAME ${CP_BEFORE_VER}/${CP_BEFORE_SEQ}；$CC_NAME ${CC_BEFORE_VER}/${CC_BEFORE_SEQ}"

set +e
bash "$ROOT/scripts/82-verify-governance.sh" >"$LOG" 2>&1
RC82=$?
bash "$ROOT/scripts/86-verify-upgrade.sh" >>"$LOG" 2>&1
RC86=$?
set -e

read -r CP_AFTER_VER CP_AFTER_SEQ <<<"$(read_cc "$SELFCHECK_NAME")"
read -r CC_AFTER_VER CC_AFTER_SEQ <<<"$(read_cc "$CC_NAME")"
FINISHED=$(date -u +%Y-%m-%dT%H:%M:%SZ)

cat >"$OUT" <<EOF
{
  "schemaVersion": 1,
  "kind": "governance-window",
  "executor": "${GOV_EXECUTOR:-2号}",
  "startedAt": "$STARTED",
  "finishedAt": "$FINISHED",
  "channel": "$CHANNEL_NAME",
  "selfCheckChaincode": {
    "name": "$SELFCHECK_NAME",
    "before": { "version": "$CP_BEFORE_VER", "sequence": $CP_BEFORE_SEQ },
    "after": { "version": "$CP_AFTER_VER", "sequence": $CP_AFTER_SEQ }
  },
  "businessChaincode": {
    "name": "$CC_NAME",
    "before": { "version": "$CC_BEFORE_VER", "sequence": $CC_BEFORE_SEQ },
    "after": { "version": "$CC_AFTER_VER", "sequence": $CC_AFTER_SEQ },
    "unchanged": $([ "$CC_BEFORE_VER/$CC_BEFORE_SEQ" = "$CC_AFTER_VER/$CC_AFTER_SEQ" ] && echo true || echo false)
  },
  "scripts": {
    "82-verify-governance.sh": $RC82,
    "86-verify-upgrade.sh": $RC86
  },
  "rollback": false,
  "note": "Fabric 生命周期 sequence 只能递增；本测试只递增自检链码 $SELFCHECK_NAME，业务链码 $CC_NAME 不变。失败分支日志见 $(basename "$LOG")。"
}
EOF

log "后：$SELFCHECK_NAME ${CP_AFTER_VER}/${CP_AFTER_SEQ}；$CC_NAME ${CC_AFTER_VER}/${CC_AFTER_SEQ}"
log "记录已写入 evidence/$(basename "$OUT")"

[ "$RC82" -eq 0 ] || die "82-verify-governance.sh 失败，见 evidence/$(basename "$LOG")"
[ "$RC86" -eq 0 ] || die "86-verify-upgrade.sh 失败，见 evidence/$(basename "$LOG")"
[ "$CC_BEFORE_VER/$CC_BEFORE_SEQ" = "$CC_AFTER_VER/$CC_AFTER_SEQ" ] \
  || die "业务链码 $CC_NAME 被意外改动，请检查 evidence/$(basename "$LOG")"
log "治理窗口验证通过：单组织不生效、双组织生效；业务链码未变"
