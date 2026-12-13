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
  local out
  out=$(peer_as_user "$org" "$user" chaincode query -C "$CHANNEL_NAME" -n "$SELFCHECK_NAME" \
    -c '{"Args":["WhoAmI"]}' 2>/dev/null | tail -1)
  echo "$out"
  [ $first -eq 1 ] || echo "," >>"$OUT"
  first=0
  printf '  "%s": %s' "$user" "$out" >>"$OUT"
}

check orgp orgp-supervisor
check orgp orgp-agent-01
check orgs orgs-supplier-01
check orga orga-auditor

echo "" >>"$OUT"
echo "}" >>"$OUT"
log "结果已保存：evidence/identity-whoami.json"
cat "$OUT"

