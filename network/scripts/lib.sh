#!/usr/bin/env bash
# 公共函数与参数。所有脚本在 network/ 目录下执行，参数来自 .env（缺省用默认值）。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# 首次运行时自动从模板生成 .env（.env 不入库）
if [ ! -f "$ROOT/.env" ] && [ -f "$ROOT/.env.example" ]; then
  cp "$ROOT/.env.example" "$ROOT/.env"
  sed -i 's/\r$//' "$ROOT/.env"
  # WSL（Docker Desktop）用代理端点；Linux 主机用 unix socket
  if grep -qi microsoft /proc/version 2>/dev/null; then
    sed -i 's#^DOCKER_ENDPOINT=.*#DOCKER_ENDPOINT=tcp://docker-api-proxy:2375#' "$ROOT/.env"
  fi
  printf '[setup] 已从 .env.example 生成 %s/.env\n' "$ROOT" >&2
fi

if [ -f "$ROOT/.env" ]; then
  set -a
  # 容忍 Windows 检出/编辑带来的 CRLF
  # shellcheck disable=SC1091
  . <(tr -d '\r' < "$ROOT/.env")
  set +a
fi

: "${NET_HOST:=localhost}"
: "${CHANNEL_NAME:=chainpermit}"
: "${CC_NAME:=chainpermit}"
: "${SELFCHECK_NAME:=cpnetcheck}"
: "${FABRIC_VERSION:=2.5.14}"
: "${FABRIC_CA_VERSION:=1.5.22}"
: "${NODEENV_VERSION:=2.5}"
: "${IMAGE_MIRROR:=}"

COMPOSE_FILE="$ROOT/compose/docker-compose.yaml"
DC=(docker compose -f "$COMPOSE_FILE")

declare -A ORG_DOMAIN=([orgp]="orgp.example.com" [orgs]="orgs.example.com" [orga]="orga.example.com" [orderer]="orderer.example.com")
declare -A ORG_MSP=([orgp]="OrgPMSP" [orgs]="OrgSMSP" [orga]="OrgAMSP" [orderer]="OrdererMSP")
declare -A ORG_LABEL=([orgp]="OrgP" [orgs]="OrgS" [orga]="OrgA" [orderer]="OrdererOrg")
declare -A CA_PORT=([orgp]="7054" [orgs]="8054" [orga]="10054" [orderer]="11054")
declare -A PEER_PORT=([orgp]="7051" [orgs]="9051" [orga]="11051")
PEER_ORGS=(orgp orgs orga)

log() { printf '\n[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }
warn() { printf '[warn] %s\n' "$*" >&2; }
die() { printf '[error] %s\n' "$*" >&2; exit 1; }

require_docker() {
  command -v docker >/dev/null 2>&1 || die "未找到 docker，请安装 Docker Desktop"
  docker info >/dev/null 2>&1 || die "Docker 引擎未运行，请先启动 Docker Desktop"
  "${DC[@]}" version >/dev/null 2>&1 || die "docker compose 不可用"
}

dc() { "${DC[@]}" "$@"; }

# 以指定组织的网络管理员身份（证书 OU=admin）在 cli 容器中执行 peer 命令
peer_as() {
  local org=$1
  shift
  local dom="${ORG_DOMAIN[$org]}"
  dc exec -T \
    -e CORE_PEER_TLS_ENABLED=true \
    -e CORE_PEER_LOCALMSPID="${ORG_MSP[$org]}" \
    -e CORE_PEER_MSPCONFIGPATH="/work/organizations/peerOrganizations/$dom/users/$org-admin@$dom/msp" \
    -e CORE_PEER_ADDRESS="peer0.$dom:${PEER_PORT[$org]}" \
    -e CORE_PEER_TLS_ROOTCERT_FILE="/work/organizations/peerOrganizations/$dom/peers/peer0.$dom/tls/ca.crt" \
    cli peer "$@"
}

# 以任意业务身份在 cli 容器中执行 peer 命令（用于验证身份与权限）
peer_as_user() {
  local org=$1 user=$2
  shift 2
  local dom="${ORG_DOMAIN[$org]}"
  dc exec -T \
    -e CORE_PEER_TLS_ENABLED=true \
    -e CORE_PEER_LOCALMSPID="${ORG_MSP[$org]}" \
    -e CORE_PEER_MSPCONFIGPATH="/work/organizations/peerOrganizations/$dom/users/$user@$dom/msp" \
    -e CORE_PEER_ADDRESS="peer0.$dom:${PEER_PORT[$org]}" \
    -e CORE_PEER_TLS_ROOTCERT_FILE="/work/organizations/peerOrganizations/$dom/peers/peer0.$dom/tls/ca.crt" \
    cli peer "$@"
}

peer_tls_root() { echo "/work/organizations/peerOrganizations/${ORG_DOMAIN[$1]}/peers/peer0.${ORG_DOMAIN[$1]}/tls/ca.crt"; }
peer_endpoint() { echo "peer0.${ORG_DOMAIN[$1]}:${PEER_PORT[$1]}"; }
orderer_ca() { echo "/work/organizations/ordererOrganizations/orderer.example.com/msp/cacerts/ca.orderer.example.com-cert.pem"; }

# 在 fabric-ca 容器中执行 fabric-ca-client（与 CA 同网络）
ca_client() {
  docker run --rm --network chainpermit \
    -v "$ROOT:/work" -w /work \
    --entrypoint fabric-ca-client \
    "hyperledger/fabric-ca:${FABRIC_CA_VERSION}" "$@" 2>&1 | sed -E 's/(Password:).*/\1 [REDACTED]/'
}

# NodeOUs 配置（MSP 内相对路径）
write_node_ous() {
  local mspdir=$1 ca_rel=$2
  cat >"$mspdir/config.yaml" <<EOF
NodeOUs:
  Enable: true
  ClientOUIdentifier:
    Certificate: $ca_rel
    OrganizationalUnitIdentifier: client
  PeerOUIdentifier:
    Certificate: $ca_rel
    OrganizationalUnitIdentifier: peer
  AdminOUIdentifier:
    Certificate: $ca_rel
    OrganizationalUnitIdentifier: admin
  OrdererOUIdentifier:
    Certificate: $ca_rel
    OrganizationalUnitIdentifier: orderer
EOF
}

# 组装组织 MSP（cacerts/tlscacerts/config.yaml）
assemble_org_msp() {
  local org=$1 mspdir=$2
  local dom="${ORG_DOMAIN[$org]}"
  local ca="$ROOT/organizations/fabric-ca/$org/ca-cert.pem"
  [ -f "$ca" ] || die "缺少 $ca，先运行 10-up-ca.sh"
  mkdir -p "$mspdir/cacerts" "$mspdir/tlscacerts"
  cp "$ca" "$mspdir/cacerts/ca.$dom-cert.pem"
  cp "$ca" "$mspdir/tlscacerts/tlsca.$dom-cert.pem"
  write_node_ous "$mspdir" "cacerts/ca.$dom-cert.pem"
}

wait_for() {
  local desc=$1 tries=${2:-30} cmd=${3:-true}
  local i
  for i in $(seq 1 "$tries"); do
    if eval "$cmd" >/dev/null 2>&1; then
      log "$desc 就绪"
      return 0
    fi
    sleep 2
  done
  die "$desc 未在预期时间内就绪"
}

# 反复执行某个函数直到成功（用于等待排序节点选举完成等异步就绪）
retry_until() {
  local desc=$1 tries=${2:-10}
  shift 2
  local i
  for i in $(seq 1 "$tries"); do
    if "$@" >/dev/null 2>&1; then
      log "$desc 就绪（第 $i 次探测）"
      return 0
    fi
    sleep 3
  done
  die "$desc 未在预期时间内就绪"
}
