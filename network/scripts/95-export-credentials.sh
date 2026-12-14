#!/usr/bin/env bash
# 导出各组织凭据包，供“网络主机”部署后线下交付（含私钥，禁止入库/上传）。
# 产物在 network/export/（.gitignore 已排除），并打印 SHA-256 便于传输校验。
. "$(dirname "$0")/lib.sh"

OUT="$ROOT/export"
rm -rf "$OUT"
mkdir -p "$OUT"

for org in "${PEER_ORGS[@]}"; do
  dom="${ORG_DOMAIN[$org]}"
  tar -czf "$OUT/$org-credentials.tgz" -C "$ROOT/organizations/peerOrganizations" "$dom"
  log "已导出 $org-credentials.tgz（$dom 的证书、私钥与 MSP）"
done

tar -czf "$OUT/orderer-credentials.tgz" -C "$ROOT/organizations/ordererOrganizations" orderer.example.com
tar -czf "$OUT/ca-certs.tgz" -C "$ROOT/organizations/fabric-ca" \
  orgp/ca-cert.pem orgs/ca-cert.pem orga/ca-cert.pem orderer/ca-cert.pem
log "已导出 orderer-credentials.tgz 与 ca-certs.tgz"

log "校验和（传输后请复核）"
( cd "$OUT" && sha256sum ./*.tgz )

cat <<'EOF'

交付要求：
1. 仅通过线下/受控渠道交给对应组织负责人，不提交 Git、不发群文件。
2. 对应服务只挂载本组织身份：采购=orgp，供应商=orgs，审计=orga。
3. 接收方解压到其仓库的 network/organizations/ 后，即可用 connections/*.json 的路径。
EOF
