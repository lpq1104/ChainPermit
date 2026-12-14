#!/usr/bin/env bash
# 生成给 1/5/7 号服务的连接配置（按 .env 的 NET_HOST 与端口）。
. "$(dirname "$0")/lib.sh"

mkdir -p "$ROOT/connections"

gen() {
  local org=$1 domain="${ORG_DOMAIN[$1]}" msp="${ORG_MSP[$1]}" port="${PEER_PORT[$1]}" out="$ROOT/connections/$1.json"
  local orgusers="network/organizations/peerOrganizations/$domain/users"
  local tls="network/organizations/peerOrganizations/$domain/peers/peer0.$domain/tls/ca.crt"
  local orderer_ca="network/organizations/ordererOrganizations/orderer.example.com/msp/cacerts/ca.orderer.example.com-cert.pem"

  case "$org" in
    orgp) users=(supervisor orgp-supervisor agent orgp-agent-01) ;;
    orgs) users=(supplier orgs-supplier-01) ;;
    orga) users=(auditor orga-auditor) ;;
  esac

  local ident_json=""
  local i=0
  while [ $i -lt ${#users[@]} ]; do
    local role="${users[$i]}" alias="${users[$((i+1))]}"
    local entry
    entry=$(printf '    "%s": {\n      "alias": "%s",\n      "mspId": "%s",\n      "certPath": "%s/%s@%s/msp/signcerts/cert.pem",\n      "keyDir": "%s/%s@%s/msp/keystore"\n    }' \
      "$role" "$alias" "$msp" "$orgusers" "$alias" "$domain" "$orgusers" "$alias" "$domain")
    if [ -n "$ident_json" ]; then ident_json="$ident_json,"; fi
    ident_json="$ident_json
$entry"
    i=$((i + 2))
  done

  cat >"$out" <<EOF
{
  "schemaVersion": 1,
  "generatedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "channel": "$CHANNEL_NAME",
  "chaincode": "$CC_NAME",
  "pathBase": "repo-root",
  "mspId": "$msp",
  "peerEndpoint": "$NET_HOST:$port",
  "peerHostAlias": "peer0.$domain",
  "tlsCACertPath": "$tls",
  "ordererEndpoint": "$NET_HOST:7050",
  "ordererTlsCACertPath": "$orderer_ca",
  "identities": {
$ident_json
  },
  "note": "certPath/keyDir/tlsCACertPath 均相对仓库根目录 ChainPermit/（见 pathBase）；私钥不入库。"
}
EOF
  log "已生成 connections/$org.json"
}

gen orgp
gen orgs
gen orga

log "连接配置完成"
