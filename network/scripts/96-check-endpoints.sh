#!/usr/bin/env bash
# 端点检查：宿主端口、四个业务身份经本组织 peer 的真实查询、连接配置摘要。
. "$(dirname "$0")/lib.sh"
require_docker

FAIL=0
log "检查 peer/orderer 宿主端口（$NET_HOST）"
for p in 7050 7051 9051 11051; do
  if (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null; then
    exec 3>&- 3<&-
    printf '  [OK]   %s:%s\n' "$NET_HOST" "$p"
  else
    printf '  [FAIL] %s:%s 不可达\n' "$NET_HOST" "$p" >&2
    FAIL=1
  fi
done

log "四个业务身份经本组织 peer 查询 WhoAmI"
for pair in "orgp orgp-supervisor" "orgp orgp-agent-01" "orgs orgs-supplier-01" "orga orga-auditor"; do
  set -- $pair
  org=$1 user=$2
  out=""
  for i in $(seq 1 10); do
    if out=$(peer_as_user "$org" "$user" chaincode query -C "$CHANNEL_NAME" -n "$SELFCHECK_NAME" \
      -c '{"Args":["WhoAmI"]}' 2>/dev/null | tail -1) && [ -n "$out" ]; then break; fi
    out=""
    sleep 2
  done
  if [ -n "$out" ]; then
    printf '  [OK]   %s -> %s\n' "$user" "$(echo "$out" | sed -n 's/.*"cpRole":"\([^"]*\)".*/\1/p')"
  else
    printf '  [FAIL] %s 查询失败\n' "$user" >&2
    FAIL=1
  fi
done

log "连接配置（服务直接使用）"
for org in "${PEER_ORGS[@]}"; do
  printf '  %s: peer %s:%s（TLS 主机名 peer0.%s）\n' "$org" "$NET_HOST" "${PEER_PORT[$org]}" "${ORG_DOMAIN[$org]}"
done

if [ "$FAIL" -ne 0 ]; then
  die "端点检查未通过"
fi
log "端点检查通过"
