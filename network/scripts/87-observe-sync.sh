#!/usr/bin/env bash
# peer 同步观察：打印三个组织 peer 的通道高度与当前区块哈希，发现不一致时给出提示。
# 用法：bash scripts/87-observe-sync.sh [--watch 秒数]
. "$(dirname "$0")/lib.sh"
require_docker

WATCH=${2:-0}

observe_once() {
  local -a hashes=()
  local -a heights=()
  printf '\n[%s] 通道 %s 各 peer 状态\n' "$(date +%H:%M:%S)" "$CHANNEL_NAME"
  for org in "${PEER_ORGS[@]}"; do
    local info height hash
    info=$(peer_as "$org" channel getinfo -c "$CHANNEL_NAME" 2>/dev/null | tail -1)
    height=$(echo "$info" | sed -n 's/.*"height":\([0-9]*\).*/\1/p')
    hash=$(echo "$info" | sed -n 's/.*"currentBlockHash":"\([^"]*\)".*/\1/p')
    printf '  %-8s %-24s height=%-6s hash=%s\n' "$org" "peer0.${ORG_DOMAIN[$org]}" "${height:-?}" "${hash:-?}"
    heights+=("$height")
    hashes+=("$hash")
  done
  if [ "${hashes[0]}" = "${hashes[1]}" ] && [ "${hashes[1]}" = "${hashes[2]}" ]; then
    printf '  结论：三个 peer 区块哈希一致（height=%s）\n' "${heights[0]}"
  else
    printf '  结论：存在差异；peer 可能落后，需等待 gossip 同步或检查网络连通\n'
  fi
}

observe_once
if [ "$WATCH" != "0" ]; then
  log "每 ${WATCH}s 刷新一次，Ctrl+C 结束"
  while true; do
    sleep "$WATCH"
    observe_once
  done
fi
