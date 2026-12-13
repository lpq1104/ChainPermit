#!/usr/bin/env bash
# 启动排序节点与三个 peer（身份登记之后）。
. "$(dirname "$0")/lib.sh"
require_docker

log "启动 orderer 与三个 peer"
dc up -d orderer.example.com peer0.orgp.example.com peer0.orgs.example.com peer0.orga.example.com

wait_for "orderer" 40 "test \"\$(docker inspect -f '{{.State.Running}}' orderer.example.com)\" = true"
for org in "${PEER_ORGS[@]}"; do
  name="peer0.${ORG_DOMAIN[$org]}"
  wait_for "$name" 60 "test \"\$(docker inspect -f '{{.State.Running}}' $name)\" = true"
done

log "容器状态"
dc ps --format 'table {{.Name}}\t{{.Status}}'
