#!/usr/bin/env bash
# 彻底重置：容器、网络、账本卷、生成的证书与通道产物全部清除。
. "$(dirname "$0")/lib.sh"
require_docker
dc down -v --remove-orphans || true
docker network rm chainpermit >/dev/null 2>&1 || true
rm -rf "$ROOT/organizations" "$ROOT/channel-artifacts" "$ROOT/data"
log "已重置：organizations/、channel-artifacts/、data/ 与容器卷均已删除"
