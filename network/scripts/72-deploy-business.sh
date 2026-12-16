#!/usr/bin/env bash
# 部署业务链码 chainpermit（3/4 号共用包）。
# 在 fabric-nodeenv 容器内执行 npm ci + npm run stage（Node 22，与链码运行时一致），
# 再把生成的冻结源码包交给 71-deploy-chaincode.sh 部署。
#
# 可选参数：CC_VERSION（默认 1.1）、CC_SEQUENCE（默认 1）、CC_NAME（默认 chainpermit）
. "$(dirname "$0")/lib.sh"
require_docker

NAME=${CC_NAME:-chainpermit}
VERSION=${CC_VERSION:-1.1}
SEQUENCE=${CC_SEQUENCE:-1}
REPO_ROOT="$(cd "$ROOT/.." && pwd)"

log "在 nodeenv ${NODEENV_VERSION} 中构建并 stage $NAME（Node 22）"
STAGE=$(docker run --rm -v "$REPO_ROOT:/repo" -w /repo/chaincode \
  --entrypoint sh "hyperledger/fabric-nodeenv:${NODEENV_VERSION}" -c '
    set -e
    npm ci --no-audit --no-fund >/dev/null 2>&1
    STAGE=$(npm run --silent stage | tail -n 1)
    # 容器内 npm ci 会生成 Linux 布局的 node_modules，删掉避免污染宿主机构建
    rm -rf node_modules
    echo "$STAGE"
  ')

case "$STAGE" in
  */network/artifacts/chainpermit-*) ;;
  *) die "stage 输出不符合预期：$STAGE" ;;
esac

STAGE_NAME=$(basename "$STAGE")
log "stage 目录：network/artifacts/$STAGE_NAME"

DEPLOY_NAME="$NAME" \
DEPLOY_VERSION="$VERSION" \
DEPLOY_SEQUENCE="$SEQUENCE" \
DEPLOY_PATH="/work/artifacts/$STAGE_NAME" \
DEPLOY_HOST_PATH="$ROOT/artifacts/$STAGE_NAME" \
DEPLOY_BUILD=1 \
bash "$ROOT/scripts/71-deploy-chaincode.sh"
