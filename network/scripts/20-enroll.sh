#!/usr/bin/env bash
# 登记网络身份：
#   - 每组织 CA 引导管理员（仅作登记人）
#   - 每组织网络管理员（type=admin → 证书 OU=admin，用于通道/生命周期治理）
#   - peer / orderer 节点身份与 TLS
# 说明：Fabric CA 按身份类型写证书 OU，因此 admin/peer/orderer/client 必须用对应 type。
. "$(dirname "$0")/lib.sh"
require_docker

# 公共：登记一个身份并 enroll 到指定 MSP
enroll_identity() {
  local ca_url=$1 caname=$2 tlscert=$3 reg_home=$4 name=$5 secret=$6 type=$7
  local out_msp=$8 org_label=$9 ou=$10
  shift 10
  ca_client register -u "$ca_url" --caname "$caname" --tls.certfiles "$tlscert" \
    -H "$reg_home" --id.name "$name" --id.secret "$secret" --id.type "$type" "$@"
  ca_client enroll -u "https://$name:$secret@${ca_url#https://}" --caname "$caname" \
    --tls.certfiles "$tlscert" -M "$out_msp" \
    --csr.cn "$name" --csr.names "O=$org_label,OU=$ou" --csr.hosts "localhost,127.0.0.1,$NET_HOST"
}

enroll_peer_org() {
  local org=$1
  local dom="${ORG_DOMAIN[$org]}" label="${ORG_LABEL[$org]}" caport="${CA_PORT[$org]}" caname="ca-$org"
  local ca_url="https://ca.$dom:$caport"
  local tlscert="/work/organizations/fabric-ca/$org/tls-cert.pem"
  local orgdir="$ROOT/organizations/peerOrganizations/$dom"
  local reg_home="/work/organizations/peerOrganizations/$dom/users/Admin@$dom"
  local peerhome="$orgdir/peers/peer0.$dom"
  local hosts="peer0.$dom,localhost,127.0.0.1,$NET_HOST"

  log "登记 $label：CA 引导管理员（登记人）"
  mkdir -p "$orgdir/users/Admin@$dom"
  ca_client enroll -u "https://admin:adminpw@ca.$dom:$caport" --caname "$caname" \
    --tls.certfiles "$tlscert" -M "$reg_home/msp"

  log "登记 $label：网络管理员 $org-admin（OU=admin）"
  enroll_identity "$ca_url" "$caname" "$tlscert" "$reg_home" \
    "$org-admin" "${org}adminpw" admin \
    "/work/organizations/peerOrganizations/$dom/users/$org-admin@$dom/msp" "$label" admin

  log "登记 $label：peer0 身份与 TLS"
  mkdir -p "$peerhome"
  ca_client register -u "$ca_url" --caname "$caname" --tls.certfiles "$tlscert" \
    -H "$reg_home" --id.name "peer0.$dom" --id.secret "peer0${org}pw" --id.type peer
  ca_client enroll -u "https://peer0.$dom:peer0${org}pw@ca.$dom:$caport" --caname "$caname" \
    --tls.certfiles "$tlscert" \
    -M "/work/organizations/peerOrganizations/$dom/peers/peer0.$dom/msp" \
    --csr.cn "peer0.$dom" --csr.hosts "$hosts" --csr.names "O=$label,OU=peer"
  ca_client enroll -u "https://peer0.$dom:peer0${org}pw@ca.$dom:$caport" --caname "$caname" \
    --tls.certfiles "$tlscert" \
    -M "/work/organizations/peerOrganizations/$dom/peers/peer0.$dom/tls" \
    --enrollment.profile tls --csr.cn "peer0.$dom" --csr.hosts "$hosts" --csr.names "O=$label,OU=peer"

  local tlsdir="$peerhome/tls"
  cp "$tlsdir"/signcerts/* "$tlsdir/server.crt"
  cp "$tlsdir"/keystore/* "$tlsdir/server.key"
  if [ -d "$tlsdir/tlscacerts" ]; then
    cp "$tlsdir"/tlscacerts/* "$tlsdir/ca.crt"
  else
    cp "$tlsdir"/cacerts/* "$tlsdir/ca.crt"
  fi

  log "组装 $label MSP"
  assemble_org_msp "$org" "$orgdir/msp"
  assemble_org_msp "$org" "$peerhome/msp"
  assemble_org_msp "$org" "$orgdir/users/Admin@$dom/msp"
  assemble_org_msp "$org" "$orgdir/users/$org-admin@$dom/msp"
}

enroll_orderer_org() {
  local dom="orderer.example.com" label="OrdererOrg" caport="${CA_PORT[orderer]}" caname="ca-orderer"
  local ca_url="https://ca.$dom:$caport"
  local tlscert="/work/organizations/fabric-ca/orderer/tls-cert.pem"
  local orgdir="$ROOT/organizations/ordererOrganizations/$dom"
  local reg_home="/work/organizations/ordererOrganizations/$dom/users/Admin@$dom"
  local adminhome="$orgdir/users/orderer-admin@$dom"
  local ordererhome="$orgdir/orderers/$dom"
  local hosts="$dom,localhost,127.0.0.1,$NET_HOST"

  log "登记 OrdererOrg：CA 引导管理员（登记人）"
  mkdir -p "$orgdir/users/Admin@$dom"
  ca_client enroll -u "https://admin:adminpw@ca.$dom:$caport" --caname "$caname" \
    --tls.certfiles "$tlscert" -M "$reg_home/msp"

  log "登记 OrdererOrg：网络管理员 orderer-admin（OU=admin，含 osnadmin 客户端 TLS）"
  enroll_identity "$ca_url" "$caname" "$tlscert" "$reg_home" \
    "orderer-admin" "ordereradminpw" admin \
    "/work/organizations/ordererOrganizations/$dom/users/orderer-admin@$dom/msp" "$label" admin
  ca_client enroll -u "https://orderer-admin:ordereradminpw@ca.$dom:$caport" --caname "$caname" \
    --tls.certfiles "$tlscert" -M "/work/organizations/ordererOrganizations/$dom/users/orderer-admin@$dom/tls" \
    --enrollment.profile tls --csr.cn "orderer-admin.$dom" --csr.hosts "$hosts" --csr.names "O=$label,OU=admin"
  cp "$adminhome"/tls/signcerts/* "$adminhome/tls/server.crt"
  cp "$adminhome"/tls/keystore/* "$adminhome/tls/server.key"
  if [ -d "$adminhome/tls/tlscacerts" ]; then
    cp "$adminhome"/tls/tlscacerts/* "$adminhome/tls/ca.crt"
  else
    cp "$adminhome"/tls/cacerts/* "$adminhome/tls/ca.crt"
  fi

  log "登记 OrdererOrg：orderer 身份与 TLS"
  mkdir -p "$ordererhome"
  ca_client register -u "$ca_url" --caname "$caname" --tls.certfiles "$tlscert" \
    -H "$reg_home" --id.name "$dom" --id.secret "ordererpw" --id.type orderer
  ca_client enroll -u "https://$dom:ordererpw@ca.$dom:$caport" --caname "$caname" \
    --tls.certfiles "$tlscert" \
    -M "/work/organizations/ordererOrganizations/$dom/orderers/$dom/msp" \
    --csr.cn "$dom" --csr.hosts "$hosts" --csr.names "O=$label,OU=orderer"
  ca_client enroll -u "https://$dom:ordererpw@ca.$dom:$caport" --caname "$caname" \
    --tls.certfiles "$tlscert" \
    -M "/work/organizations/ordererOrganizations/$dom/orderers/$dom/tls" \
    --enrollment.profile tls --csr.cn "$dom" --csr.hosts "$hosts" --csr.names "O=$label,OU=orderer"
  cp "$ordererhome"/tls/signcerts/* "$ordererhome/tls/server.crt"
  cp "$ordererhome"/tls/keystore/* "$ordererhome/tls/server.key"
  if [ -d "$ordererhome/tls/tlscacerts" ]; then
    cp "$ordererhome"/tls/tlscacerts/* "$ordererhome/tls/ca.crt"
  else
    cp "$ordererhome"/tls/cacerts/* "$ordererhome/tls/ca.crt"
  fi

  log "组装 OrdererOrg MSP"
  assemble_org_msp orderer "$orgdir/msp"
  assemble_org_msp orderer "$ordererhome/msp"
  assemble_org_msp orderer "$orgdir/users/Admin@$dom/msp"
  assemble_org_msp orderer "$adminhome/msp"
}

for org in "${PEER_ORGS[@]}"; do
  enroll_peer_org "$org"
done
enroll_orderer_org

log "身份登记完成"
