#!/usr/bin/env bash
# 在 cli 容器内运行：把通道的 Application/Endorsement 规则改写成给定规则，
# 生成待签名/提交的 config update envelope。仅用于治理验证。
set -euo pipefail

CHANNEL=$1
WORK=$2
ORDERER_CA=/work/organizations/ordererOrganizations/orderer.example.com/msp/cacerts/ca.orderer.example.com-cert.pem

mkdir -p "$WORK"
peer channel fetch config "$WORK/config_block.pb" -c "$CHANNEL" \
  -o orderer.example.com:7050 --tls --cafile "$ORDERER_CA" >/dev/null
configtxlator proto_decode --input "$WORK/config_block.pb" --type common.Block --output "$WORK/config_block.json"
jq '.data.data[0].payload.data.config' "$WORK/config_block.json" >"$WORK/config.json"
# 把 AND(OrgP.peer,OrgS.peer) 降为仅 OrgP.peer（identities[0] 即 OrgPMSP/PEER）
jq '.channel_group.groups.Application.policies.Endorsement.policy.value.rule =
    {"n_out_of":{"n":1,"rules":[{"signed_by":0}]}}' \
  "$WORK/config.json" >"$WORK/modified.json"
configtxlator proto_encode --input "$WORK/config.json" --type common.Config --output "$WORK/config.pb"
configtxlator proto_encode --input "$WORK/modified.json" --type common.Config --output "$WORK/modified.pb"
configtxlator compute_update --channel_id "$CHANNEL" --original "$WORK/config.pb" \
  --updated "$WORK/modified.pb" --output "$WORK/update.pb"
configtxlator proto_decode --input "$WORK/update.pb" --type common.ConfigUpdate --output "$WORK/update.json"
# configtxlator 的 Envelope JSON 接受嵌套的 ConfigUpdate 对象（Fabric 文档同款流程）
{
  printf '{"payload":{"header":{"channel_header":{"channel_id":"%s","type":2}},"data":{"config_update":' "$CHANNEL"
  cat "$WORK/update.json"
  printf '}}}\n'
} >"$WORK/envelope.json"
configtxlator proto_encode --input "$WORK/envelope.json" --type common.Envelope --output "$WORK/update_envelope.pb"
echo "$WORK/update_envelope.pb"
