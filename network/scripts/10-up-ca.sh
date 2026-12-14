#!/usr/bin/env bash
# 启动 4 个 Fabric CA 与 cli 容器（其余节点待身份登记后再启动）。
. "$(dirname "$0")/lib.sh"
require_docker

log "启动 CA 与 cli 容器"
dc up -d ca_orgp ca_orgs ca_orga ca_orderer cli

# Docker Desktop 开发环境：peer 的 Docker API 版本改写代理（Linux 主机可忽略）
case "${DOCKER_ENDPOINT}" in
  *docker-api-proxy* | *host.docker.internal*)
    log "启动 docker-api-proxy"
    dc up -d docker-api-proxy
    ;;
esac

for org in orgp orgs orga orderer; do
  wait_for "CA $org" 40 "test -f $ROOT/organizations/fabric-ca/$org/tls-cert.pem"
done

log "CA 容器状态"
dc ps --format 'table {{.Name}}\t{{.Status}}'
