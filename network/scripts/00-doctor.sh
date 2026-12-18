#!/usr/bin/env bash
# 环境预检：只检查并给出提示，不修改宿主机设置。
. "$(dirname "$0")/lib.sh"

FAIL=0
ok() { printf '  [OK]   %s\n' "$*"; }
warn() { printf '  [WARN] %s\n' "$*" >&2; }
bad() { printf '  [FAIL] %s\n' "$*" >&2; FAIL=1; }

log "环境检查"

if command -v docker >/dev/null 2>&1; then
  ok "$(docker --version 2>/dev/null | cut -d, -f1)"
else
  bad "未找到 docker。Windows 请安装 Docker Desktop（winget install -e --id Docker.DockerDesktop）并启用 WSL2 集成"
fi

if docker info >/dev/null 2>&1; then
  ok "Docker 引擎运行中（$(docker version --format '{{.Server.Version}}' 2>/dev/null)）"
else
  bad "Docker 引擎未运行：请先启动 Docker Desktop"
fi

if docker compose version >/dev/null 2>&1; then
  ok "docker compose 可用"
else
  bad "docker compose 不可用（Docker Desktop 自带）"
fi

if grep -qi microsoft /proc/version 2>/dev/null; then
  ok "WSL 环境，DOCKER_ENDPOINT=$DOCKER_ENDPOINT"
else
  ok "Linux 环境，DOCKER_ENDPOINT=$DOCKER_ENDPOINT"
fi

if [ -f "$ROOT/.env" ]; then
  ok ".env 已就绪（IMAGE_MIRROR=${IMAGE_MIRROR:-无}）"
else
  bad ".env 缺失（首次运行脚本会自动从 .env.example 生成）"
fi

# 端口：如果本项目的网络容器已经在运行，说明端口就是它占用的
if docker ps --format '{{.Names}}' 2>/dev/null | grep -q '^orderer.example.com$'; then
  ok "网络容器已在运行，跳过端口占用检查"
else
  for p in 7050 7051 9051 11051 7054 8054 10054 11054 7055 2376; do
    if (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null; then
      exec 3>&- 3<&-
      bad "端口 $p 已被其他程序占用"
    else
      ok "端口 $p 空闲"
    fi
  done
fi

missing=0
for img in "hyperledger/fabric-peer:$FABRIC_VERSION" "hyperledger/fabric-orderer:$FABRIC_VERSION" \
  "hyperledger/fabric-tools:$FABRIC_VERSION" "hyperledger/fabric-ca:$FABRIC_CA_VERSION" \
  "hyperledger/fabric-nodeenv:$NODEENV_VERSION"; do
  if ! docker image inspect "$img" >/dev/null 2>&1; then missing=$((missing + 1)); fi
done
if [ "$missing" -eq 0 ]; then
  ok "Fabric 镜像齐全"
else
  warn "缺少 $missing 个镜像，部署时会自动拉取（走 IMAGE_MIRROR）"
fi

if command -v git >/dev/null 2>&1 && git -C "$ROOT/.." rev-parse HEAD >/dev/null 2>&1; then
  ok "Git 版本 $(git -C "$ROOT/.." rev-parse --short HEAD)（$(git -C "$ROOT/.." rev-parse --abbrev-ref HEAD)）"
else
  warn "未取得 Git 版本（不影响部署）"
fi

if [ "$FAIL" -ne 0 ]; then
  die "环境检查未通过，请按上面的 [FAIL] 处理"
fi
log "环境检查通过"
