#!/usr/bin/env bash
# 停止并移除容器与网络（保留证书与账本卷，便于快速重启）。
. "$(dirname "$0")/lib.sh"
require_docker
dc down --remove-orphans
log "已停止"

