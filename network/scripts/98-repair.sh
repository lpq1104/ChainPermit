#!/usr/bin/env bash
# 重启/排障后的修复：确保容器在运行并预热链码；若首次调用失败（例如 Docker Desktop
# 重启后 peer 连接不到 Docker 端点），自动重启代理与三个 peer 后再试。
. "$(dirname "$0")/lib.sh"
require_docker

log "确保网络容器运行"
dc up -d >/dev/null

wait_for "orderer" 40 "test \"\$(docker inspect -f '{{.State.Running}}' orderer.example.com)\" = true"
for org in "${PEER_ORGS[@]}"; do
  name="peer0.${ORG_DOMAIN[$org]}"
  wait_for "$name" 60 "test \"\$(docker inspect -f '{{.State.Running}}' $name)\" = true"
done

warmup() {
  peer_as_user orgp orgp-supervisor chaincode query -C "$CHANNEL_NAME" -n "$SELFCHECK_NAME" \
    -c '{"Args":["WhoAmI"]}' >/dev/null 2>&1
}

for i in $(seq 1 8); do
  if warmup; then
    log "链码可正常调用（第 $i 次探测）"
    exit 0
  fi
  sleep 3
done

log "链码调用失败，重启 docker-api-proxy 与三个 peer 后重试"
dc restart docker-api-proxy >/dev/null
dc restart peer0.orgp.example.com peer0.orgs.example.com peer0.orga.example.com >/dev/null
sleep 8
for org in "${PEER_ORGS[@]}"; do
  name="peer0.${ORG_DOMAIN[$org]}"
  wait_for "$name" 60 "test \"\$(docker inspect -f '{{.State.Running}}' $name)\" = true"
done
for i in $(seq 1 20); do
  if warmup; then
    log "修复完成，链码可正常调用（第 $i 次探测）"
    exit 0
  fi
  sleep 3
done
die "重启后链码仍不可用；请查看 docker logs peer0.orgp.example.com 与 docker logs docker-api-proxy"
