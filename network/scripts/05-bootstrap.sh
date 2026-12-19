#!/usr/bin/env bash
# 从干净环境一键重建开发网络：CA → 身份 → 创世块 → 节点 → 通道 → 业务身份 → 自检链码 → 验证。
# 用法：scripts/05-bootstrap.sh [--no-reset]
. "$(dirname "$0")/lib.sh"
require_docker
. "$ROOT/scripts/state-guard.sh"
case "${1:-}" in
  ''|--no-reset) require_fresh_network ;;
  --reset) ;;
  *) die "Usage: 05-bootstrap.sh [--reset]" ;;
esac

mkdir -p "$ROOT/evidence"
STAMP=$(date +%Y%m%dT%H%M%S)
LOG="$ROOT/evidence/bootstrap-$STAMP.log"

run_step() {
  local script=$1
  log "==> $script"
  if ! bash "$ROOT/scripts/$script" 2>&1 | tee -a "$LOG"; then
    die "$script 失败，完整日志：$LOG"
  fi
}

if [ "${1:-}" = "--reset" ]; then
  log "==> 重置环境"
  bash "$ROOT/scripts/00-reset.sh" 2>&1 | tee -a "$LOG"
fi

run_step 00-pull-images.sh
run_step 10-up-ca.sh
run_step 20-enroll.sh
run_step 30-artifacts.sh
run_step 40-up-network.sh
run_step 50-create-channel.sh
run_step 60-identities.sh
run_step 70-deploy-selfcheck.sh
run_step 80-verify-identity.sh

# 身份映射必须在证书生成之后刷新（证书指纹随登记实例变化）
# 用 nodeenv 容器内的 Node 运行，避免依赖宿主机的 node
log "==> 85-identity-map.mjs"
if ! docker run --rm -v "$ROOT:/work" -w /work --entrypoint node \
  "hyperledger/fabric-nodeenv:${NODEENV_VERSION}" scripts/85-identity-map.mjs 2>&1 | tee -a "$LOG"; then
  die "85-identity-map.mjs 失败，完整日志：$LOG"
fi

run_step 90-gen-connections.sh

log "启动完成，日志：evidence/bootstrap-$STAMP.log"
