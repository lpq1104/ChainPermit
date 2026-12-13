#!/usr/bin/env bash
# 拉取网络所需镜像。Docker Hub 不可直连时经 IMAGE_MIRROR 拉取后重打标准标签。
. "$(dirname "$0")/lib.sh"
require_docker

pull_one() {
  local name=$1
  local official
  case "$name" in
    peer|orderer|tools) official="hyperledger/fabric-$name:$FABRIC_VERSION" ;;
    ca) official="hyperledger/fabric-ca:$FABRIC_CA_VERSION" ;;
    nodeenv) official="hyperledger/fabric-nodeenv:$NODEENV_VERSION" ;;
  esac
  if docker image inspect "$official" >/dev/null 2>&1; then
    log "已存在 $official"
    return 0
  fi
  if [ -n "$IMAGE_MIRROR" ]; then
    local mirrored="$IMAGE_MIRROR/$official"
    log "拉取 $mirrored"
    if docker pull "$mirrored"; then
      docker tag "$mirrored" "$official"
      log "重打标签 -> $official"
      return 0
    fi
    warn "镜像源拉取失败，回退官方仓库"
  fi
  log "拉取 $official"
  docker pull "$official"
}

for image in peer orderer tools ca nodeenv; do
  pull_one "$image"
done

log "本地镜像"
docker images --format '{{.Repository}}:{{.Tag}}  {{.ID}}  {{.Size}}' | grep 'hyperledger/fabric' || true

