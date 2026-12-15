# ChainPermit 业务链码 · 3 号授权侧

同一个 TypeScript 包由 3、4 号维护。这里交付 3 号的 13 个方法。4 号的消费、确认及订单与执行单查尚待接入。接口以 [契约 B2—B7](../docs/api-contract.md#L181-L331) 为准。

## 本地复验

在仓库根目录运行，使用 Node 22 和 npm。安装依赖需要能访问 npm 源。

```bash
cd chaincode
npm ci
npm test
npm run stage
```

测试使用内存账本，包含模拟读集冲突、失败写入、已消费状态和订单。摘要与 [9 号对照实现](../tests/lib/hash.js) 分别计算。测试不会启动网络或产生有效交易。直接执行 `npm start` 需要 peer 提供链码启动环境。

构建前 `scripts/prepare.cjs` 将 [公共源文件](../shared/chainpermit.ts) 和 [身份表](../network/identities/identity-map.json) 中的 MSP、角色、供应商编号及证书 DN 复制到被忽略的 `src/generated/`。身份映射变更后必须重新构建和部署。运行期间不从环境变量读取授权规则。链码使用与 2 号自检相同的 fabric-shim 入口。

## 给 2 号的部署步骤

CLI 容器只挂载 `network/`。在仓库根目录执行下列命令，生成独立源码包并交给 2 号脚本。每次使用新目录，旧目录不会被覆盖。先确认三组织已建通道、证书映射一致，且业务链码尚未部署。升级时由 2 号确定新版本和 sequence。

```bash
cd chaincode
npm ci
STAGE=$(npm run --silent stage | tail -n 1)
test -f "$STAGE/staged.json" || exit 1
DEPLOY_HOST_PATH=$(cd "$STAGE" && pwd)
export DEPLOY_HOST_PATH
export DEPLOY_PATH="/work/artifacts/$(basename "$STAGE")"
cd ../network
DEPLOY_NAME=chainpermit DEPLOY_VERSION=1.0 DEPLOY_SEQUENCE=1 DEPLOY_BUILD=1 bash scripts/71-deploy-chaincode.sh
```

构建脚本会清理部署副本的 node_modules，不要把工作目录直接作为部署副本。包中只需要 package.json、锁文件、tsconfig、src、构建脚本和 staged.json。部署前检查源文件中未放入凭据。

## 真链复验

在已启动 `chainpermit-cli` 且部署业务链码的本地开发网络上，从仓库根目录执行。该命令**写入新授权、审批和凭证，最后撤销本轮凭证及授权**。每轮用随机前缀，日志包含本轮参数和查询结果。失败时先查原交易，不用新编号掩盖未决结果。

```bash
cd chaincode
npm run build
node scripts/smoke.cjs
```

脚本通过 CLI 容器里已有的身份发起请求。写入等待 OrgP 与 OrgS 两方的提交事件，检查并发和重复发证只有一条凭证历史、agent 越权被拒绝、撤销后重放仍为 Revoked。并发竞争允许其中一笔因 MVCC_READ_CONFLICT 失效，其余正常写入需要双方确认 VALID。

可另跑 `node scripts/smoke.cjs --observe-timeout`。该模式仅把 RevokeGrant 的事件等待缩短到 1 秒，故意观察超时。若出现预期的等待超时，脚本按原授权编号在 OrgA 检查状态和两条历史，不重新提交。若排序较快也可能正常取得有效提交。执行环境和结果见 [3 号记录](../docs/report/3号_lzh.md)。

## 给 1、4、7、9 号的接口说明

每次交易只传一个 JSON 字符串，返回对象的 JSON 字符串。异常消息为 `CP_ERROR:<code>:<reason>`。调用入口和方法白名单在 [index.ts](src/index.ts)，请求与返回类型在 [AuthorizationAPI](../shared/chainpermit.ts)。

| 方法 | 输入 | 返回 |
|---|---|---|
| CreateGrant | GrantInput | Grant |
| RevokeGrant、QueryGrant | grantId | Grant |
| ApprovePlan | approvalId、grantId、planSnapshot、planHash | Approval |
| IssuePermit | approvalId | Permit |
| QueryApproval | approvalId | Approval |
| RevokePermit、QueryPermit | permitId | Permit |
| ListRecords | type、limit，可选 bookmark | items、bookmark |
| QueryHistory | type、id | items，按 peer 返回顺序 |
| RegisterEvidence | evidenceId、orderId、kind、sha256 | Evidence |
| QueryEvidence | evidenceId | Evidence |
| ListEvidence | orderId | items |

例如 `IssuePermit` 的单个参数是 `{"approvalId":"demo01_approval"}`。未改编号的样例可在 [共享 fixture](../shared/fixtures/procurement-v1.json) 获取。更换编号必须重新计算 planHash。链上写入前后完整调用见 [真实网络脚本](scripts/smoke.cjs)，证据请求响应示例见 [模块测试](test/authorization.test.cjs)。

- 1 号负责链下 Task/Plan 约束和 planId 唯一映射。链码负责 Grant 范围、身份、金额、审批绑定及唯一发证。重复调用只返回已有对象当前状态。提案响应不能证明交易已提交，网关必须按原 txId 处理 VALID、INVALID 和 UNKNOWN。
- 4 号从 `./generated/chainpermit` 导入键、类型、校验和摘要，在同一入口显式注册消费方法。复用 Context 的真实身份与同一 grant、permit 键。请求索引使用 `ctx.key.request(ctx.identity, requestId)`。授权侧已提供五类对象共用的分页与历史查询，Execution、Order 用例需用真实消费结果复核。
- 7 号使用 OrgA 审计身份。证据文件留在链下，登记的 sha256 对应原始字节。证据关联检查要求 Order、Execution、Consumed Permit、Approval、Grant 完整。供应商只按已有关联订单读取授权材料。按供应商查询 Grant 目前扫描订单，仅适用于课程规模。
- 9 号可从 `chaincode/` 运行 `npm test`。分页按权限过滤后可能不足 limit，传回非空 bookmark 继续，不能以本页条数判断结束。历史和列表只用于查询。
