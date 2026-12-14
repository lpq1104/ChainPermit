#!/usr/bin/env bash
# 部署网络自检链码 cpnetcheck（非业务链码）：委托通用部署脚本。
# 说明：OrgA 也批准，只是为了让 OrgA peer 能执行链码（审计查询）；提交门槛仍是 AND(OrgP,OrgS)。
. "$(dirname "$0")/lib.sh"
require_docker

NAME="${SELFCHECK_NAME}"
# 未显式指定时：已提交则沿用当前 version/sequence（可安全重复执行），否则从 1.0/1 开始
CUR=$(peer_as orgp lifecycle chaincode querycommitted --channelID "$CHANNEL_NAME" --name "$NAME" 2>/dev/null || true)
CUR_VER=$(echo "$CUR" | sed -n 's/.*Version: \([^,]*\),.*/\1/p' | head -1)
CUR_SEQ=$(echo "$CUR" | sed -n 's/.*Sequence: \([0-9]*\).*/\1/p' | head -1)

DEPLOY_NAME="$NAME" \
DEPLOY_VERSION="${SELFCHECK_VERSION:-${CUR_VER:-1.0}}" \
DEPLOY_SEQUENCE="${SELFCHECK_SEQUENCE:-${CUR_SEQ:-1}}" \
DEPLOY_PATH=/work/selfcheck \
DEPLOY_HOST_PATH="$ROOT/selfcheck" \
DEPLOY_BUILD="${SELFCHECK_BUILD:-1}" \
bash "$ROOT/scripts/71-deploy-chaincode.sh"
