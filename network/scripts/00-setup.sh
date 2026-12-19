#!/usr/bin/env bash
# 一键部署：环境检查 → 拉镜像 → 重建网络与身份 → 通道 → 自检链码 → 身份映射/连接配置
#           → 部署业务链码 chainpermit → 记录部署信息 → peer 同步检查
# 用法：bash scripts/00-setup.sh
. "$(dirname "$0")/lib.sh"
require_docker
. "$ROOT/scripts/state-guard.sh"
case "${1:-}" in
  '') require_fresh_network ;;
  --reset) ;;
  *) die "Usage: 00-setup.sh [--reset]" ;;
esac

log "==> 00-doctor.sh"
bash "$ROOT/scripts/00-doctor.sh" || die "环境检查未通过"

log "==> 05-bootstrap.sh（首次部署；仅显式 --reset 才重置）"
bash "$ROOT/scripts/05-bootstrap.sh" "${1:---no-reset}" || die "网络重建失败"

log "==> 72-deploy-business.sh（部署 chainpermit）"
bash "$ROOT/scripts/72-deploy-business.sh" || die "业务链码部署失败"

log "==> 91-record-env.sh"
bash "$ROOT/scripts/91-record-env.sh" || die "部署记录失败"

log "==> 96-check-endpoints.sh"
bash "$ROOT/scripts/96-check-endpoints.sh" || die "端点检查失败"

cat <<EOF

部署完成。以下信息可直接用于服务配置：
  - 连接配置：network/connections/{orgp,orgs,orga}.json
  - 身份映射：network/identities/identity-map.json
  - 部署记录：network/evidence/deploy-info.json
  - 采购服务：SERVICE_MODE=real，ORGP_CONNECTION_PROFILE=../../network/connections/orgp.json
EOF
