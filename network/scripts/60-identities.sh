#!/usr/bin/env bash
# 登记四个业务身份（契约 D 节 alias），证书写入 cp.role / cp.supplierId 属性。
. "$(dirname "$0")/lib.sh"
require_docker

secret_for() {
  local name=$1
  mkdir -p "$ROOT/organizations"
  local file="$ROOT/organizations/.enroll-secrets"
  local value
  value=$(grep -E "^$name=" "$file" 2>/dev/null | cut -d= -f2- || true)
  if [ -z "$value" ]; then
    value=$(openssl rand -hex 12)
    printf '%s=%s\n' "$name" "$value" >>"$file"
  fi
  printf '%s' "$value"
}

register_business() {
  local org=$1 name=$2 attrs=$3
  local dom="${ORG_DOMAIN[$org]}" label="${ORG_LABEL[$org]}" caport="${CA_PORT[$org]}" caname="ca-$org"
  local ca_url="https://ca.$dom:$caport"
  local tlscert="/work/organizations/fabric-ca/$org/tls-cert.pem"
  local reg_home="/work/organizations/peerOrganizations/$dom/users/Admin@$dom"
  local mspdir="$ROOT/organizations/peerOrganizations/$dom/users/$name@$dom/msp"

  if [ -n "$(ls -A "$mspdir/signcerts" 2>/dev/null)" ]; then
    log "$name 已登记，跳过"
    return 0
  fi

  local secret
  secret=$(secret_for "$name")
  log "登记业务身份 $name（$attrs）"
  ca_client register -u "$ca_url" --caname "$caname" --tls.certfiles "$tlscert" \
    -H "$reg_home" --id.name "$name" --id.secret "$secret" --id.type client --id.attrs "$attrs" \
    || warn "$name 可能已注册，继续登记"
  ca_client enroll -u "https://$name:$secret@${ca_url#https://}" --caname "$caname" \
    --tls.certfiles "$tlscert" -M "/work/organizations/peerOrganizations/$dom/users/$name@$dom/msp" \
    --csr.cn "$name" --csr.names "O=$label,OU=client"
  assemble_org_msp "$org" "$mspdir"
}

register_business orgp orgp-supervisor "cp.role=supervisor:ecert"
register_business orgp orgp-agent-01 "cp.role=agent:ecert"
for n in 01 02 03; do
  register_business orgs "orgs-supplier-$n" "cp.role=supplier:ecert,cp.supplierId=supplier_$n:ecert"
done
register_business orga orga-auditor "cp.role=auditor:ecert"

log "业务身份登记完成"
for org in "${PEER_ORGS[@]}"; do
  ls -1 "$ROOT/organizations/peerOrganizations/${ORG_DOMAIN[$org]}/users" | sed "s/^/  $org: /"
done

