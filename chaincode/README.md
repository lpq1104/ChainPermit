# ChainPermit 业务链码 · 授权与消费

同一个 TypeScript 包由 3、4 号维护。18 个方法覆盖授权审批、发证、消费、订单确认、证据和关联查询。接口以 [契约 B2—B7](../docs/api-contract.md#L181-L331) 为准。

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

回归测试还会读取 [p6-loop-01 归档](../artifacts/prerun-06/CP-LOOP-001/p6-loop-01/) 和 [9 号交叉验证表](../artifacts/crosscheck/20261216/values.json)，用链码与 9 号的独立实现复算 6 项值，并逐项与 OrgA 审计响应核对。无需访问历史账本。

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
DEPLOY_NAME=chainpermit DEPLOY_VERSION=1.1 DEPLOY_SEQUENCE=1 DEPLOY_BUILD=1 bash scripts/71-deploy-chaincode.sh
```

构建脚本会清理部署副本的 node_modules，不要把工作目录直接作为部署副本。包中只需要 package.json、锁文件、tsconfig、src、构建脚本和 staged.json。部署前检查源文件中未放入凭据。

## 真链复验

### AC-06 空账本

在第一笔业务写入前，确认 `cpnetcheck`、`chainpermit` 都已部署，采购、供应商和审计服务分别在 3101、3102、3103 端口以 real 模式运行。从仓库根目录执行只读检查。

```bash
node chaincode/scripts/check-empty.cjs
```

脚本检查主管、agent、供应商、审计员看到的空页及三个服务的健康状态。已有数据时请另用新建测试通道，保留原账本。权限过滤造成的空页仍可能带有后续书签。

在已启动 `chainpermit-cli` 且部署业务链码的本地开发网络上，从仓库根目录执行。该命令**写入新授权、审批和凭证，最后撤销本轮凭证及授权**。每轮用随机前缀，日志包含本轮参数和查询结果。失败时先查原交易，不用新编号掩盖未决结果。

```bash
cd chaincode
npm run build
node scripts/smoke.cjs
```

脚本通过 CLI 容器里已有的身份发起请求。写入等待 OrgP 与 OrgS 两方的提交事件，检查并发和重复发证只有一条凭证历史、agent 越权被拒绝、撤销后重放仍为 Revoked。并发竞争允许其中一笔因 MVCC_READ_CONFLICT 失效，其余正常写入需要双方确认 VALID。

可另跑 `node scripts/smoke.cjs --observe-timeout`。该模式仅把 RevokeGrant 的事件等待缩短到 1 秒，故意观察超时。若出现预期的等待超时，脚本按原授权编号在 OrgA 检查状态和两条历史，不重新提交。若排序较快也可能正常取得有效提交。执行环境和结果见 [3 号记录](../docs/report/3号_lzh.md)。

### 3 号授权与证据多轮预跑

仅在可写入新数据的隔离开发通道执行。使用 Node.js 22.13+、三组织 peer、CLI、业务链码和 `cpnetcheck`。先安装链码与三个服务的依赖，构建采购和供应商服务，配置各服务本机 `.env` 为 real。采购端的供应商地址应为 `http://127.0.0.1:3102`。脚本自行启动和关闭服务，使用临时 SQLite，需空出 3141、3102、3103。失败后保留临时库供排查。

仅 `access` 需要额外身份。由开发 CA 登记并签发 OrgP 的 `orgp-supervisor-02`、`orgp-agent-02` 和 OrgS 的 `orgs-supplier-02`，证书分别带有 supervisor、agent、supplier 对应的 `cp.role`，供应商还需 `cp.supplierId=supplier_02`。将 MSP 放入 CLI 的标准用户目录，按实际证书把三条映射加入 **隔离部署包** 的 `src/generated/registry.json` 后再部署，勿改共享身份表。三人均不应已有订单。

以下版本为本次隔离部署示例。按实际环境填写，每条命令使用未占用的预跑编号。恢复测试要求采购端 500 ms 等待期先于出块截止，本轮 Fabric BatchTimeout 为 2 秒。测试期间避免其他写入提前切块。

```bash
npm --prefix chaincode run build
export FABRIC_VERSION=2.5.14 CHAINCODE_VERSION=1.6
node chaincode/scripts/authorization-matrix.cjs recovery prerun-61
node chaincode/scripts/authorization-matrix.cjs permit prerun-62
node chaincode/scripts/authorization-matrix.cjs evidence prerun-63
node chaincode/scripts/authorization-matrix.cjs access prerun-64
node chaincode/scripts/matrix/verify-authorization.cjs prerun-61 prerun-62 prerun-63 prerun-64
```

每个用例串行执行三轮，记录写入 `artifacts/<批次>/<用例>/<轮次>/`。主提交记录指向发证交易，`commit.json` 另存各步状态。最后一步在清理网络前用 OrgA 分页对账并生成 CSV，可仅传入已完成的批次。遇到未决交易时保留原编号核查，不覆盖失败批次。仓库只收录[脱敏汇总](results/03-matrix-20261219.csv)，[结果和边界](../docs/report/3号_lzh.md)单独说明。

### 授权、撤销与证据联调

在仓库根目录运行。两个脚本都会在隔离开发网络写入新数据，使用不同的随机前缀。先执行第一条，在主线尚未修复 AC-06 时，已有真实订单可避免空账本健康探针失败。

```bash
npm --prefix chaincode run build
node chaincode/scripts/authorization-flow.cjs
node chaincode/scripts/evidence-http.cjs
```

- 第一条测试脚本只依赖业务链码、三组织 peer 和 `chainpermit-cli`。用四种签名身份复查发证、撤证、消费后撤销授权、原请求重放和证据权限。预期失败的请求通过 evaluate 验证错误码。写入核对 OrgP 与 OrgS 提交状态，最后对照 OrgA 历史。并发登记允许一笔读冲突或提交后发生的只读重放。
- 第二条测试脚本使用 Node.js 22.13+，需要 `cpnetcheck`、已构建的采购服务，以及在 3101、3102、3103 本机端口以 real 模式运行的采购、供应商和审计服务。各服务的本地 `.env` 必须与运行配置一致。它调用采购端的 `smoke.mjs` 创建另一张订单，再由供应商确认。测试三类文件的登记、同号重放、冲突后原件下载及独立核验。测试轨迹由请求和执行编号组成，不调用模型。
- 如遇未决交易，先根据输出的前缀和采购端 `data/smoke/<前缀>.json` 或 peer 提交记录查明原交易状态。重新运行会创建另一组数据。提交日志前剔除配置、令牌、原件和证书信息。

本地 `npm test` 在内存账本调用同一消费交易，并额外模拟不同身份、跨订单冲突、索引写入故障和过期撤销提案。真链结果见 [3 号脱敏记录](results/03-20261217.txt)。

### 消费、并发与确认

在仓库根目录执行以下步骤。脚本**会在开发网络写入真实授权、凭证、订单、确认和证据**。使用 5 号的订单校验函数时先构建供应商模块，无需启动 HTTP 服务。

```bash
npm --prefix services/supplier ci
npm --prefix services/supplier run build
npm --prefix chaincode run build
node chaincode/scripts/consume-smoke.cjs --supplier --observe-timeout
```

去掉 `--supplier` 可独立验证链码。去掉 `--observe-timeout` 使用正常的 45 秒事件等待。开启时仅首笔消费等待 1 秒，超时后先用原 requestId 查询，再从 OrgA 对照订单创建历史。原交易未查清时脚本会中止。还会检查撤销后重放、并发消费、预算争用、确认幂等和证据登记。详见 [4 号验证报告](../docs/report/4号_pyz.md)。

并发脚本包含同 requestId 的 10 笔并发、同凭证不同 requestId 的 10 笔并发，以及同预算 3 张凭证的竞争。重复请求可能在首次交易提交后获得只读重放结果，因此还会核对消费交易号、历史条数和实际预算。

### CP-RECOV-001 采购进程重启

使用本地隔离网络和 Node.js 22.13+。准备好采购及供应商的 real `.env` 和构建产物。启动 3102 上的供应商，采购的 `SUPPLIER_BASE_URL` 设为 `http://127.0.0.1:3102`。保留 3141 端口给测试子进程。从仓库根目录执行，会写入真实测试订单并由供应商接单。

```bash
npm --prefix services/procurement run build
npm --prefix chaincode run build
node chaincode/scripts/restart-smoke.cjs
```

脚本为本轮生成独立 SQLite 文件，只强制停止自己启动的采购进程。消费 VALID 后重启，先按原 requestId 查询，再重放，检查执行、订单、预算和确认结果。退出时清理临时采购库，链上记录与供应商接单保留。

### 4 号多轮消费预跑

从仓库根目录运行 [consumption-matrix.cjs](scripts/consumption-matrix.cjs)。**脚本会写入真实订单、授权、凭证和确认，限隔离开发网络。** 结果固定为 `formal=false`。每个批次目录必须是新的。按下列顺序完整运行约产生 44 轮记录。

1. 按[网络说明](../network/README.md)启动三组织、自检链码及业务链码。使用 Node.js 22.13+，安装并构建链码、采购、供应商与审计服务。准备好三个服务的本地 real `.env`，采购的 `SUPPLIER_BASE_URL` 设为 `http://127.0.0.1:3102`。不要提前启动这三个服务，测试会使用 3141、3102、3103 端口和独立 SQLite 文件。
2. 仅 `security` 需要第二个真实 OrgP Agent。**在一次性网络副本**的 `scripts/60-identities.sh` 中，与第一个 Agent 一样调用 `register_business orgp orgp-agent-02 "cp.role=agent:ecert"`。本次在已登记四身份的副本中单独执行同一登记函数。用 `npm --prefix chaincode run stage` 生成独立包，在该包的 `src/generated/registry.json` 中追加新证书对应的 Agent 项，保留原绑定。核对 MSP、角色及证书 DN。本次同 CA、同组织，仅 CN 从 `orgp-agent-01` 改为 `orgp-agent-02`。用 `71-deploy-chaincode.sh` 部署该包。不要修改主仓库身份映射。只准备一个 Agent 时可独立运行其他三个套件。
3. 按实际部署信息填写版本。下列 PowerShell 命令中的版本和批次为本次预跑值。恢复套件按 Fabric 出块等待 2 秒、采购提交等待 500 毫秒设计，运行时避免其他写入提前触发出块。未触发两次 202 时会报告失败。

```powershell
$env:FABRIC_VERSION = '2.5.14'
$env:CHAINCODE_VERSION = 'chainpermit 1.5 / sequence 1 (local, extra OrgP test agent)'
node chaincode/scripts/consumption-matrix.cjs race prerun-51
node chaincode/scripts/consumption-matrix.cjs retry prerun-52
node chaincode/scripts/consumption-matrix.cjs security prerun-53
node chaincode/scripts/consumption-matrix.cjs recovery prerun-54
node chaincode/scripts/matrix/verify.cjs prerun-51 prerun-52 prerun-53 prerun-54
```

| 套件 | 断言 |
|---|---|
| race | 同凭证 10 个请求、同预算 3 张凭证各 10 轮。核对提交结果、原操作与未生效请求，重读预算后仅对已知 MVCC 失效显式重试。 |
| retry | 3 轮，每轮预算刚好允许两笔。用原请求号重试，确认新交易号，保留旧 INVALID 操作，超出余额时拒绝。 |
| security | 5 项各 3 轮。非绑定身份、方案篡改、同号改参、先撤销再消费及先消费再撤销。拒绝提案用 peer evaluate 验证，不广播。 |
| recovery | 超时及有效提交后重启各 3 轮。只停止本脚本创建的采购进程。停机期间独立读取 OrgS 和 OrgA，再重启、重放、确认两次，检查接单表。 |

每轮写到 `artifacts/<批次>/<用例>/<runId>/`。顶层 commit 表示首笔有效消费或未提交消费，事件明细见 `response.json` 和 `commit.json`。异常轮次写入 `failure.json`，保留本地数据库供排查。先查原操作及交易号，再决定是否重试。不要提交数据库或服务配置。

验证器需在清理测试网络前运行，使用 OrgA 分页检查实际授权、凭证、执行和订单，输出 `artifacts/<批次名以_连接>.csv`。仅传入实际运行的批次。详见[逐轮汇总](results/04-matrix-20261219.csv)与[4 号报告](../docs/report/4号_pyz.md)。

## 接口与对接说明

每次交易只传一个 JSON 字符串，返回对象的 JSON 字符串。异常消息为 `CP_ERROR:<code>:<reason>`。调用入口和方法白名单在 [index.ts](src/index.ts)，请求与返回类型在 [AuthorizationAPI](../shared/chainpermit.ts) 和 [ConsumptionAPI](src/consumption.ts)。

| 方法 | 输入 | 返回 |
|---|---|---|
| CreateGrant | GrantInput | Grant |
| RevokeGrant、QueryGrant | grantId | Grant |
| ApprovePlan | approvalId、grantId、planSnapshot、planHash | Approval |
| IssuePermit | approvalId | Permit |
| QueryApproval | approvalId | Approval |
| RevokePermit、QueryPermit | permitId | Permit |
| ConsumePermitAndCreateOrder | requestId、permitId、planSnapshot、planHash、supplierId、amount、action | execution、order、permit、grant |
| ConfirmOrder | orderId、confirmationId | Order |
| QueryOrder | orderId | Order |
| QueryExecution | requestId，仅签名 agent 的作用域 | execution、order |
| QueryExecutionById | executionId，按关联权限校验 | execution、order |
| ListRecords | type、limit，可选 bookmark | items、bookmark |
| QueryHistory | type、id | items，按 peer 返回顺序 |
| RegisterEvidence | evidenceId、orderId、kind、sha256 | Evidence |
| QueryEvidence | evidenceId | Evidence |
| ListEvidence | orderId | items |

例如 `IssuePermit` 的单个参数是 `{"approvalId":"demo01_approval"}`。未改编号的样例可在 [共享 fixture](../shared/fixtures/procurement-v1.json) 获取。更换编号必须重新计算 planHash。链上写入前后完整调用见 [真实网络脚本](scripts/smoke.cjs)，证据请求响应示例见 [模块测试](test/authorization.test.cjs)。

- 1 号负责链下 Task/Plan 约束和 planId 唯一映射。链码负责 Grant 范围、身份、金额、审批绑定及唯一发证。重复调用只返回已有对象当前状态。提案响应不能证明交易已提交，网关必须按原 txId 处理 VALID、INVALID 和 UNKNOWN。
- 4 号使用 `ctx.key.request(ctx.identity, requestId)` 定位原请求。相同摘要返回原执行和当前订单、凭证、授权，不增加预算。摘要冲突报 IDEMPOTENCY_CONFLICT。MVCC 失效后先查原请求和最新对象。等待超时时不得换号重购。
- 5 号用本组织身份查询订单，按 orderId 原文派生固定 confirmationId。只有该订单对应的供应商可确认。重试返回原确认，链下接单唯一性由供应商服务负责。
- 7 号使用 OrgA 审计身份。证据文件留在链下，登记的 sha256 对应原始字节。证据关联检查要求 Order、Execution、Consumed Permit、Approval、Grant 完整。供应商只按已有关联订单读取授权材料。按供应商查询 Grant 目前扫描订单，仅适用于课程规模。
- 9 号可从 `chaincode/` 运行 `npm test`。分页按权限过滤后可能不足 limit，传回非空 bookmark 继续，不能以本页条数判断结束。历史和列表只用于查询。


2026-12-21组长冻结核验：AC-06已在独立空业务账本完成18项实测，三个real服务health均200；主网络和隔离网络的三组织运行文件均与当前构建一致，主账本与身份保持不变。最终证据见../docs/freeze-final-20261221.md。
