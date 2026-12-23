#!/usr/bin/env bash
# 用四个业务身份各自连本组织 peer 查询真实身份与证书属性。
. "$(dirname "$0")/lib.sh"
require_docker

mkdir -p "$ROOT/evidence"
OUT="$ROOT/evidence/identity-whoami.json"
echo "{" >"$OUT"
first=1

check() {
  local org=$1 user=$2
  log "WhoAmI: $user（$org）"
  local out="" i
  # 链码容器首次启动需要时间：有限重试，避免 bootstrap 首次运行偶发失败
  for i in $(seq 1 20); do
    if out=$(peer_as_user "$org" "$user" chaincode query -C "$CHANNEL_NAME" -n "$SELFCHECK_NAME" \
      -c '{"Args":["WhoAmI"]}' 2>/dev/null | tail -1) && [ -n "$out" ]; then
      break
    fi
    out=""
    sleep 3
  done
  [ -n "$out" ] || die "WhoAmI 查询失败：$user（$org）"
  echo "$out"
  [ $first -eq 1 ] || echo "," >>"$OUT"
  first=0
  printf '  "%s": %s' "$user" "$out" >>"$OUT"
}

check orgp orgp-supervisor
check orgp orgp-agent-01
for n in 01 02 03; do check orgs "orgs-supplier-$n"; done
check orga orga-auditor

echo "" >>"$OUT"
echo "}" >>"$OUT"
log "结果已保存：evidence/identity-whoami.json"
cat "$OUT"
