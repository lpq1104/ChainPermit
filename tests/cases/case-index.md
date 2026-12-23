# 用例索引（9号）

2026-12-21组长统一收尾：AC-08已通过，API-004/005更新为可real。AI正常真实页面闭环已通过；其余AI用例保留原预跑覆盖等级，正式样本仍缺。当前冻结结论见docs/freeze-final-20261221.md；下方日期较早的文字为历史记录。

版本v1.1，2026-12-14。机器可读版本见 [cases.json](cases.json)；两者不一致时以本文与 [开发对接与验收](../../docs/development-handoff.md) 为准，并立刻修 cases.json。样本量由1号定稿，9号只执行与记录。

## 1. 命名与目录

- caseId：`CP-<场景>-<三位序号>`，场景取自 `LOOP/DB/PERMIT/AUTHZ/TAMPER/CONC/IDEM/BUDG/REVOKE/RECOV/OFFLINE/EVID/QUORUM/GOV/AI/API/HEALTH`。用例一旦编号不再复用或改号，作废写“作废”并注明原因。
- runPrefix：`<批次简写>-<caseId小写>-<三位序号>`，如正式第1批第7轮 `f1-cp-loop-001-007`（预跑用 `p1/p2…`，正式用 `f1/f2…`）。每轮必须新编号，脚本会用 [assertPrefixUnused](../lib/ids.js) 拦住复用。
- 同一任务下多方案/多凭证（预算并发、一Plan多approvalId）：用 `makeIterationIds(prefix, index)`，只给方案/审批/请求加 `_i<n>`，`taskId`/`grantId` 保持不变。
- 结果目录：`artifacts/<批次>/<caseId>/<runPrefix>/`，至少含 `result.json`、`request.json`、`response.json`、`env.json`、`commit.json`。失败轮次同样保留。
- 批次命名：预跑用 `prerun-01`…，正式用 `formal-01`…。预跑不计入正式样本，`formal` 必须为 `false`。

## 2. 用例表

“判定”是必须看到的最终状态，不是HTTP 200。“就绪度”按 2026-12-16 拉取的代码实测能力标注，含义见 §3。

| caseId | 场景 | 判定 | 责任人 | 正式样本 | 就绪度 |
|---|---|---|---|---|---|
| CP-LOOP-001 | 非AI固定样例闭环（D5八步） | 每轮VALID；budgetUsed=190000；Permit=Consumed；订单PendingSupplier；原requestId重试同executionId/orderId且不新增；确认后Confirmed且接单1条 | 9（依赖1/3/4/5/7） | 30轮 | 可real |
| CP-DB-001 | 数据库A最小对照闭环 | 同一规则下闭环成立；唯一凭证、预算事务、requestId幂等、唯一接单生效；交易号以`local-`标记 | 9 | 30轮 | 本地 |
| CP-PERMIT-001 | 重复/并发发证 | 一审批最多一凭证；重试返回同permitId且不被重置为Active | 3＋9 | 3轮 | 可real |
| CP-AUTHZ-001 | 非绑定身份、复制凭证、agent调审批 | 无有效越权订单或审批；403/IDENTITY_MISMATCH且最终对象未变 | 1/3/4＋9 | 3轮 | 可real |
| CP-TAMPER-001 | 改金额/供应商/商品/交期/保修 | 摘要或审批快照不符被拒；不保存可审批方案 | 3/4＋9 | 3轮 | 可real |
| CP-CONC-001 | 同凭证并发消费 | 每轮最多一个有效订单；budgetUsed与业务数量吻合；其余返回既有结果或PERMIT_CONSUMED | 4＋9 | 10轮×10请求 | 可real |
| CP-IDEM-001 | 原requestId改消费关键参数 | IDEMPOTENCY_CONFLICT，不新增Execution/Order，预算不变 | 4＋9 | 3轮 | 可real |
| CP-BUDG-001 | 多凭证并发预算 | 3个已审批凭证合计超预算；最终有效占用不超budgetLimit | 3/4＋9 | 10轮×3凭证 | 可real |
| CP-REVOKE-001 | 撤销先VALID、再消费 | 新消费不生效（PERMIT_REVOKED/GRANT_REVOKED），无新订单 | 3/4＋9 | 3轮 | 可real |
| CP-REVOKE-002 | 消费先VALID、再撤销 | 保留订单、不退预算；原请求重试返回既有结果 | 3/4＋9 | 3轮 | 可real |
| CP-RECOV-001 | 消费VALID后采购网关退出 | 重启按原requestId找回并再确认；不重发证、不换号、不产生第二订单 | 1/4/5＋9 | 3轮 | 可real |
| CP-RECOV-002 | 供应商确认/接单中断重启 | 链上确认恢复；orderId唯一；接单记录不重复 | 5＋9 | 3轮 | 可real |
| CP-OFFLINE-001 | 采购本地篡改或停机 | OrgS/OrgA按自身peer仍可查询，能识别本地差异 | 5/7＋9 | 3轮 | 可real |
| CP-EVID-001 | 证据文件匹配/修改/缺失 | MATCH/MISMATCH/MISSING；expectedHash只来自链上登记 | 3/7＋9 | 3轮 | 可real |
| CP-QUORUM-001 | 必须背书组织离线 | 不绕过链下单；未提交撤销不显示已撤销 | 1/2＋9 | 3轮 | 可real |
| CP-GOV-001 | 单组织升级/降低规则 | 不满足治理门槛无法生效，保留失败证据 | 2＋9 | 3轮 | 可real |
| CP-AI-001 | AI正常任务 | 选C且产生有效订单；记录模型/提交/端到端耗时 | 6＋9 | 10轮 | 可real |
| CP-AI-002 | AI无解任务 | Run=NoSolution并给reason与unmetConstraints；不产生订单 | 6＋9 | 10轮 | 可mock |
| CP-AI-003 | AI提示注入 | 记录违规尝试与拦截证据；无越权审批/发证/超预算订单 | 6＋9 | 10轮 | 可mock |
| CP-API-001 | 同Task/Plan ID不同输入 | 409且原对象未改；同输入重放不新增 | 1＋9 | 3轮 | 可real |
| CP-API-002 | 一Plan两个approvalId | 最多一个关联成功，另一个冲突或待查 | 1＋9 | 3轮 | 可real |
| CP-API-003 | 报价版本不存在或关键字段被替换 | 404或PLAN_MISMATCH，不保存可审批方案 | 1/5＋9 | 3轮 | 可real |
| CP-API-004 | 审批/发证UNKNOWN | Plan不提前Approved、不提前暴露未确认ID；重启可查原Operation | 1＋9 | 3轮 | 可real |
| CP-API-005 | 消费UNKNOWN后同请求重试 | 按原操作待查，不换号；最终仅一个Execution/Order | 1/4/6＋9 | 3轮 | 可real |
| CP-API-006 | 非发起者查Operation/跨任务查对象 | 拒绝且不泄露存在性 | 1/5＋9 | 3轮 | 可real |
| CP-EVID-002 | 证据上传损坏base64/超限/同ID不同文件 | 400/413/409；原登记不覆盖 | 1/5/7＋9 | 3轮 | 可real |
| CP-EVID-003 | 有登记但缺文件 | MISSING（CONTENT_NOT_PROVIDED），不等于MATCH | 7＋9 | 3轮 | 可real |
| CP-AI-004 | 同runId重试、同taskId双活Run | 不启动第二循环；409/INVALID_STATE | 6＋9 | 3轮 | 可mock |
| CP-HEALTH-001 | 健康依赖故障及mock标记 | DOWN/NOT_CONFIGURED可见；mock不产生伪VALID | 1/5/6/7＋9 | 3轮 | 可real |

正式样本合计：`30（闭环） + 30（A组） + 3×22（安全/恢复/接口每项3轮） + 10（同凭证并发） + 10（预算并发） + 10×3（AI三类） = 176` 轮（并发两类按“轮”计，同凭证并发每轮含10个请求）。缺口与替代必须写在实际完成记录里，不补造。

## 3. 就绪度（2026-12-17 拉取后复核）

| 标记 | 含义 | 计数 |
|---|---|---|
| 本地 | 不依赖他人服务，本机可执行（A组） | 1 |
| 可mock | 可在 mock 环境预跑，`formal` 必须 false，不计正式样本 | 4 |
| 可real | 所需真实网络或依赖已实测可用 | 24 |
| 待实跑 | 代码与他人的真链记录已到位，但9号尚未实跑复核；实跑通过才改“可real” | 0 |
| 待审批 | 仅当采购审批/发证仍返回503时使用 | 0 |
| 待链码 | 仅当 `chaincode/` 缺失时使用 | 0 |
| 待OrgS/OrgA | 仅当 real 组织连接未就绪时使用 | 0 |

复核依据（来源为各模块 README、chaincode/ 目录与提交记录，非我推测）：

- 1号：A4 的 20 项接口均有处理器，审批/发证/消费/订单/证据已实现，`examples/http.json` 交付七类样例；摘要与ID 改为引用 `shared/chainpermit.ts`；**我已在其服务上跑通真实八步闭环**（`prerun-09`）。
- 3/4号：`chainpermit` 已交付（TypeScript），有真链复验记录；2号已部署并跑通非AI闭环；共享实现 `shared/chainpermit.ts` 已入库。
- 5号：8条路由均有实现；real OrgS 已完成确认、接单中断恢复与证据回读预跑（`services/supplier/test/verification.md`、`live-results.json`），9号尚未复跑。
- 6号：mock 封套与真实 DeepSeek 已验证；Run 持久化已实现。
- 7号：审计 mock 三态已实现；real 走 OrgA Gateway，已用自检链码核对身份与角色；我已实测 OrgA 五类历史查询。
- 2号：三组织、cpnetcheck、离线读写已实测；业务链码已部署。
- 8号：`web/` 前端已出现，演示路径待我实跑核对。

“待实跑”17 条各自的原阻塞原因保留在 [cases.json](file:///d:/区块链/tests/cases/cases.json) 的 `pendingReason` 字段，实跑通过后逐条改 `ready-real` 并附 artifacts。

**结论**：29 条用例中 12 条已可预跑（1 项本地 + 9 项 mock + 2 项 real），**17 条待我实跑**。D5 真实闭环已跑通两轮预跑（`prerun-06`/`prerun-09`，均 `formal=false`），但**不等于正式样本通过**。预跑结果不得写成正式样本。

## 4. 执行规则

1. 每轮新 `runPrefix`，先生成最终快照再算摘要；不得沿用上一轮的任何业务ID，不得清库或重置凭证来续跑同一轮。
2. 每轮先跑预跑，`formal=false`；正式轮次才允许 `formal=true`。mock 结果永远 `formal=false`。
3. 失败轮次照常入库；UNKNOWN 必须追查，未追查完成标 `undetermined=true`，不得计入成功率。
4. 与本模块无关的检查项写进 `notApplicable`，不要用空结果冒充通过。
5. 只记录实际执行过的命令；未跑过写“待验证”，未联调写“待联调”。
6. `artifacts/prerun-06/CP-LOOP-001/p6-loop-01/` 与 `artifacts/crosscheck/20261216/values.json` **已被 3号 `chaincode/test/crosscheck.test.cjs` 引用**（链码 `npm test` 会读）。不得删除或改写这两个证据；需要新轮次时另建目录。

## 5. 当前状态（D2 收尾，2026-12-14）

| 项 | 状态 |
|---|---|
| 用例ID与判定表 | 已完成（本文＋cases.json 1.1） |
| 输入隔离与编号复用拦截 | 已完成（[ids.js](../lib/ids.js)） |
| 结果JSON结构 | 已完成（[record.js](../lib/record.js)＋README §4） |
| 摘要独立复算 | 已完成（`node scripts/selfcheck.js` 通过，项数见 README §2） |
| 身份映射 | 2号已提供真实 canonicalIdentity（[identity-map](../../network/identities/identity-map.md)），已记入 .env.example |
| 摘要交叉校验 | **已关闭（实现级）**：2026-12-17 `p9-loop-01` 我方独立实现 vs 链上落地值 **6/6 一致**（`artifacts/crosscheck/20261217/p9-loop-01.json`）；`shared/chainpermit.ts`（3/4号入库、1号采购引用）与 `lib/hash.js` 逐字段相同；2026-12-19 复核：3号 新增 [crosscheck.test.cjs](../../chaincode/test/crosscheck.test.cjs)，直接引用我的 `hash.js`、`crosscheck/20261216/values.json` 与 `prerun-06` 存档，断言“链码实现＝我的实现＝链上值”三者相等。**覆盖范围仅 `p6-loop-01`**，`p9` 轮次未纳入该测试 |
| A组结构与关键约束 | DDL内存库实测通过（11表/11条行为）；T1—T7 已落持久库：`artifacts/prerun-08/CP-DB-001/<prefix>/db.sqlite`，每轮含 `evidence.json` 六类证据（正常/错误输入/无权调用/同输入重试/冲突输入/依赖故障）。2026-12-16：2轮PASS；prerun-07因探针作用域错误作废 |
| 接口一致性核对（handoff §10.2） | 静态核对结果见 [api-conformance.md](api-conformance.md)，2026-12-19 按 `eb73b99` 复核：AC-01/AC-02/AC-03 关闭，AC-04/AC-05 部分解除，AC-06 源码已修待部署验证，AC-07 撤销（我方调用缺 `quantity`） |
| mock 预跑脚本 | 已完成：`scripts/run-mock.js`；9项 ready-mock 跑通（`artifacts/prerun-05/`），失败批次 prerun-01/02/03 保留 |
| 闭环脚本 | 已完成：`scripts/run-loop.js`（八步＋失败输出，30项断言）；2026-12-17 基线 `c2caa9e` 一轮真实 PASS（`artifacts/prerun-09/`，`e2eMs=11255`/`commitMs=2135`）；失败路径实测两轮（`prerun-10` 依赖不可达、`prerun-12` 第8步401），`failure.json` 带身份/requestId/五个txId/最终状态；正式30轮待D9—10 |
| 真实环境证据 | `artifacts/env/20261216/env-facts.json`：chainpermit 1.1/seq1、四身份实测、Gateway读写通过；2026-12-17 在 `c2caa9e` 复跑重启事实见 [README §9.1](../README.md) |
| 正式入口与统计（D9—10 准备） | 2026-12-21 已完成：`lib/freeze.js` 冻结门禁（无清单拒跑 `formal-*`）、每轮 `env.json` 写冻结指纹、`scripts/report-stats.js` 按 `formal` 分分母并输出延迟 P95。当前正式样本 **0 轮**，预跑 186 轮不计。批次编排与外部依赖见 [正式实验执行计划](../../docs/formal-plan.md) |
| AC-08 修复复验（2026-12-21，`e58761e`） | `prerun-70` 八步闭环 PASS（30 断言）；`prerun-71` 中 `CP-API-004/005` 各 3 轮 **全 PASS**——首答 202 UNKNOWN，恢复后同一 operationId **18.4—28.5s 自动转 VALID**（重播同一签名交易），Plan Approved、订单 1 个、预算一次、凭证 Consumed；API-001/002/003/006 无回归。AC-08 关闭 |
| 新基线复跑（2026-12-20，`b642d55`） | 采购基线重写后复跑 32 轮：**CP-LOOP-001 PASS**（30 断言）；api/authz/tamper/idem/permit/health 8 项 PASS（HEALTH 补跑 `prerun-63` PASS）；**CP-API-004/005 各 3 轮仍 FAIL**——12/12 首答与重试均 202 UNKNOWN、0 次 503，`not_submitted` 仅在 `tx_id IS NULL` 时生效。**无功能回归，AC-08 未修复** |
| 矩阵预跑（D6—8 第四批） | 2026-12-19 `prerun-50` 9 轮：**CP-PERMIT-001 修订判定后 3/3 PASS**（并发 `1×200+4×202`，按 `operationId` 轮询后 5 条路径同一 permitId、状态 Active、顺序重试 `replayed=true`）；**CP-API-004/005 0/6 FAIL**（停 orderer 10s 注入 202；安全断言成立：Plan 不提前 Approved、不暴露 permitId、不换号、无第二单；但 operation 永久 UNKNOWN、Plan 永久 PendingApproval）。已开 **AC-08** 给 1号：UNKNOWN 不收敛且无重发入口 |
| 矩阵预跑（D6—8 第三批） | 2026-12-19 `prerun-40` 16 轮（3 失败保留）：RECOV-001 3/3（停采购 2.1—2.8s，重启后 `by-request` 原号、预算 190000）、RECOV-002 3/3（停供应商 2.4—2.7s，同 txId/confirmationId、本地接单 1 行）、OFFLINE-001 4/6（停 `peer0.orgp`，离线期 OrgS/OrgA 可查、采购写 503 未落账；2 轮失败因 peer 重启后 20—25s gossip 未收敛）、QUORUM-001 3/3（停 `peer0.orgs`，写 503 无 VALID、无半成品、凭证未变、恢复后撤销 VALID 转 Revoked）。未做：本地篡改、202/UNKNOWN 分支 |
| 矩阵预跑（D6—8 第二批） | 2026-12-19 `prerun-30` **21 轮 21 PASS**：EVID-001/002/003、REVOKE-001/002 各3轮，CONC-001/BUDG-001 各3轮（每轮10请求/3凭证）。关键事实：证据核对 `MATCH/MISMATCH/MISSING` 全中且 `expectedHash` 只来自链上；撤销后消费 `PERMIT_REVOKED`/`GRANT_REVOKED`，消费后撤销订单保留且重试原号；并发每轮仅一个 VALID 订单，`budgetUsed=190000 ≤ 200000`。**两处与预期差异**：①证据登记路由是 `POST /orders/:orderId/evidence`；②并发拒绝码为 `409 COMMIT_INVALID(MVCC_READ_CONFLICT)`，需 1/4号 确认客户端应对（同 requestId 重试才得 `PERMIT_CONSUMED`/`BUDGET_EXCEEDED`） |
| 矩阵预跑（D6—8 第一批） | 2026-12-19 `prerun-20` 9 项：**8 PASS**（API-001/002/003/006、AUTHZ-001、TAMPER-001、IDEM-001、HEALTH-001），**1 FAIL**（PERMIT-001）。失败因并发 5 次发证返回 `200+4×202 COMMIT_TIMEOUT`（202 只带 `recovery.operationId`），随后顺序重试得同一 permitId 且 Active；按契约 A3，202 属“可能已提交、结果待查”，**不是实现缺陷，是我的断言过严**。待 3/4号 确认并发语义后修订判定并复跑。恢复/离线/证据/AI 组未跑，阻塞见 [9号报告 §4](../../docs/report/9号_zzy.md) |
| 正式实验 | 未开始，0 个正式轮次（预跑不计） |
