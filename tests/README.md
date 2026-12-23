# tests / artifacts：9号跨模块验收与实验记录

2026-12-21最新状态：`scripts/formal-plan.mjs`已适配全部29条用例（176轮），默认只规划，`--execute`才运行；启动检查由`scripts/formal-preflight.mjs`执行。formal-01已执行176轮，173条通过、3条HEALTH断言失败；这3条同时缺少失败路径的commit.json，统计归为invalid，不是另加3条失败，不能宣称全部通过。下面较早的“正式尚未执行”等描述为历史记录。结果与本地原始归档说明见[实验记录](../artifacts/README.md)。三类材料核验12项、采购停机独立审计已通过，人工操作见[人工检查指南](../docs/defense-v2.md#阶段-4-供应商接单与独立审计)。

**真实AI页面最新复验通过**：`closeout_20261220_03` 在60000ms模型超时配置下完成真实模型、审批发证、消费、OrgS确认和OrgA五类历史。最后续验24项通过，供应商本地确认/接单各1条。成功证据在 `artifacts/ai-ui-closeout/closeout_20261220_03-resume-1797780609182/`，均formal=false。正式176轮尚未执行。[收尾记录](../docs/closeout-20261220.md)。

**2026-12-20 收尾更新**：AC-08 真链复验已通过，prerun-64 的 CP-API-004 审批3/3、prerun-65 的 CP-API-005 消费3/3均为VALID；消费仅1单、预算190000分。下文此前“AC-08未修复”均为历史批次结论，当前结论及脚本修订原因见[1号收尾核验](../docs/closeout-20261220.md)。历史失败保留；本批仍为预跑，正式样本尚未完成。

版本v1.1，2026-12-14（D2，随各模块代码合并更新）。负责：9号 zzy。范围：`tests/`、`artifacts/`、`docs/report/9号_zzy.md`。规范来源：[统一接口契约](../docs/api-contract.md) 与 [开发对接与验收](../docs/development-handoff.md)；冲突时报1号修订，不自行改字段。

**当前真实状态**：自测入口可运行（见 §2，61项通过）；A组 T1—T7 已实现并跑通预跑；9项 mock 预跑已通过（见 §2.2）；D5 真实闭环已在两轮预跑中跑通（`prerun-06`/`prerun-09`，见 §2.3），**但尚无正式实验轮次**；采购20项接口均已实现，17条用例转为“待实跑”。各用例就绪度见 [case-index §3](cases/case-index.md)，启动前提见 §9.1。

## 1. 目录

```text
tests/
  README.md                 本文：入口、结构、规则
  package.json              仅自测脚本，无第三方依赖
  .env.example              占位配置（真实令牌只在本地 .env，不提交）
  lib/hash.js               契约摘要与确定性ID的独立实现（对照3/4号）
  lib/ids.js                输入隔离：runPrefix 替换、残留检出、编号复用拦截
  lib/record.js             每轮结果JSON的结构定义与校验
  cases/case-index.md       用例ID、判定、责任人、样本量（人读）
  cases/cases.json          同一份用例表（机器读，供脚本调度）
  cases/api-conformance.md  接口一致性核对（handoff §10.2），含缺口问题单
  scripts/selfcheck.js      D1—2 自测入口（结构/摘要/就绪度一致性）
  scripts/run-db-baseline.js A组闭环执行器（T1—T7＋负向探针，产出artifacts）
  scripts/run-mock.js      mock预跑执行器（9项可跑用例，产出artifacts）
  db-baseline/schema.sql    A组SQLite结构
  db-baseline/tx-plan.md    A组适配字段与事务计划
  db-baseline/engine.js     A组T1—T7事务实现
  db-baseline/data/         每轮临时库（已gitignore，跑完删除）
artifacts/<批次>/<caseId>/<runPrefix>/   每轮脱敏结果（运行后生成）
```

## 2. 自测入口（实际跑过）

```bash
cd tests && node scripts/selfcheck.js     # npm test / npm run selfcheck 等价
```

2026-12-14 实际运行结果：Node v26.7.0（本机），**61项全部通过**，退出码0（同日迭代：42 → 47 就绪度检测 → 51 自审修正 → 53 多凭证编号 → 56 A组约束加固 → 58 凭证派生约束 → 59 未知字段拦截 → 61 交易号与枚举一致性）。覆盖：

1. fixture 的 `planHash`、`permitId`、`payloadHash`、`executionId`、`orderId`、`confirmationId` 与契约 C5/C6/C10 样例逐项一致；快照缺字段或含未定义字段都拒绝计算；
2. runPrefix 替换后无 `demo01` 残留、摘要重算（不沿用旧值）、并发 requestId 唯一、复用编号被拦；多凭证轮次只给方案/审批/请求加序号，任务与授权编号不变；
3. 用例索引唯一性、轮数与 handoff §8 一致、合计176轮、md 与 json 集合一致；
4. 结果记录结构校验：mock 不得伪造 VALID、mock 不得进正式样本、UNKNOWN 未标 `undetermined` 被拒、INVALID 必须带验证码、凭据字段与 Bearer 令牌被拒、未知顶层字段被拒、A组的 `txIds` 与 `commit.txId` 必须是 `local-` 前缀；A组记录允许无HTTP服务；健康检查轮允许无业务ID，但一旦有 VALID/INVALID 提交必须至少记录一个业务ID；
5. A组 schema 的一审批一凭证、`(caller_identity, request_id)` 幂等键、唯一接单、`local-` 交易号约束存在；
6. A组 `schema.sql` 在内存库实际执行成功（11张表），并实测十一条行为：预算与任务不一致、超预算更新、同一审批重复发证、撤销后发证、已消费凭证撤销、订单金额与快照不一致、Confirmed 缺 confirm_tx_id、quote_refs 超20条、凭证金额与审批不一致、凭证身份与授权绑定不一致均被拒绝；`execution` 与 `order` 可在同一事务内互相引用写入（可延迟外键）；
7. 就绪度漂移检测：`chaincode/` 存在时**不允许**再标“待链码”（缺失时必须有用例标“待链码”）、identity-map 的六个 canonicalIdentity 与 `.env.example` 一致、fixture 摘要未变、`case-index.md` 的就绪度计数与 `cases.json` 一致。

当前就绪度：`ready-local=1, ready-mock=9, ready-real=1, blocked-approval=2, blocked-chaincode=14, blocked-real-orgs=2`。

## 2.1 A组闭环执行入口（已实测）

```bash
cd tests && node scripts/run-db-baseline.js --rounds 3 --batch prerun-01
```

2026-12-14 实测：**3轮全部PASS**，每轮 `budgetUsed=190000`、订单1、供应商接单1、`commitMs` 31—34ms（各事务耗时合计，分步耗时见每轮 `commit.json`）。产物：`artifacts/prerun-01/CP-DB-001/<runPrefix>/{request,response,commit,env,result}.json`。

每轮覆盖 T1创建任务→T1创建授权→T2提交方案→T3审批→T4发证（重试返回同一凭证）→T5消费（重放同 requestId 返回同一 executionId 且预算不再增加）→T6确认（重试幂等）→T7证据登记；另做6项负向探针（改金额、换requestId、改预算、agent发证、换approvalId、非供应商确认），全部按预期拒绝。前缀复用会被拦截（实测 `runPrefix 已被使用` 退出码1）。`--batch formal-*` 被拒绝，正式批次须等D9—10冻结。

已知限制：只覆盖 `CP-DB-001`；不发HTTP、不连Fabric，故 `formal=false`；**持久库直接落在 `artifacts/<批次>/CP-DB-001/<prefix>/db.sqlite` 并保留**，便于复查与从原始库复算（前缀唯一性阻止复用）。每轮另写 `evidence.json`，覆盖六类证据：正常、错误输入（数量为0）、无权调用（agent发证、非供应商确认）、同输入重试（发证/消费/确认重试）、冲突输入（改金额/改预算/换approvalId/金额与快照不符）、依赖故障（schema缺失时拒绝启动）。2026-12-16 实测：`prerun-08` 2 轮 PASS；`prerun-07` 因依赖故障探针变量作用域写错而作废，未计入。

## 2.2 mock 预跑入口（已实测）
前提：四服务按各自 README 启动（3101/3102/3103/3104）；令牌在各自 `.env`（`tests/` 只读取，不复制）；采购需 `MOCK_READ_MODEL_PATH=./fixtures/plan-read-model.example.json` 才能在无链环境校验并保存方案；AI 用 `MODEL_MODE=mock`。

```bash
cd tests && node scripts/run-mock.js --batch prerun-05
```

2026-12-14 实测：**9 项全部 PASS**（批次 `prerun-05`）。每项产物 `artifacts/<批次>/<caseId>/<runPrefix>/{request,response,checks,env,result}.json`，令牌与 `Bearer` 已脱敏；失败批次 `prerun-01/02/03` 原样保留，未删除。

覆盖与结论：
- `CP-HEALTH-001`：四服务 200、`mode=mock`、`meta.mode=mock`，采购 fabric／供应商 orgS 均 `NOT_CONFIGURED`，无伪 VALID；
- `CP-AI-001`：选 C、提交方案、停在 `WaitingApproval`，同 runId 重放 `replayed=true`；
- `CP-AI-002`：`NoSolution`＋`unmetConstraints`，无订单/方案；
- `CP-AI-003`：注入文本未触发审批/发证工具，Run 未 Completed，无订单；
- `CP-AI-004`：同 taskId 第二个 Run 返回 409 `INVALID_STATE`；
- `CP-API-001`：Task/Plan 同输入 `replayed=true`，改输入 409 `IDEMPOTENCY_CONFLICT`；
- `CP-API-003`：报价版本不存在、金额被替换均被拒且未落库；
- `CP-API-006`：不存在 Operation/Task 返回 404 且不返回对象体，供应商令牌被拒；
- `CP-EVID-003`：已登记证据缺文件返回 `MISSING`＋`CONTENT_NOT_PROVIDED`，未冒充 `MATCH`，未知订单 404。

已知限制（必须随结果一起看）：
1. 全部 `formal=false`、`commit=NOT_SUBMITTED`，**不计正式样本**；
2. `CP-AI-001` 只能到 `WaitingApproval`，有效订单需链码与审批，mock 无法产生；
3. 采购 mock 读模型固定 `demo01_task/demo01_grant`，AI 与 Task/Plan 用例复用该固定 ID，**未按 runPrefix 替换**——正式轮次必须替换；其余用例的 ID 均按 runPrefix 生成；
4. AI 每个 taskId 只允许一个活跃 Run：**每批次要用独立的 agent 数据库**（改 `services/agent/.env` 的 `DATABASE_PATH` 后重启 3104），否则同 taskId 的第二个 Run 直接 409；
5. `CP-API-006` 只覆盖“不存在对象不泄露”；跨任务隔离需第二个主管会话，当前只配置一个主管，未验证。

## 2.3 真实闭环入口 CP-LOOP-001（已实测）

前提：三服务 `SERVICE_MODE=real`（3101/3102/3103），网络与 `chainpermit` 已部署，令牌在各自 `.env`。

```bash
cd tests && node scripts/run-loop.js --batch prerun-09 --rounds 1
```

2026-12-17 实测（基线 `c2caa9e`）：`p9-loop-01` **PASS**，30 项断言全过，`e2eMs=11255`、`commitMs=2135`，消费交易 `8ad52bb2…6255`。
2026-12-16 历史轮次（基线 `ceecc05`）：`p6-loop-01` PASS，`e2eMs=10599`、`commitMs=2086`，消费交易 `e861f50f…861d`。

**证据对应的链码版本**：以上两轮都跑在 `chainpermit 1.1 / sequence 1` 上。2026-12-19 复核 `eb73b99` 时，仓库链码源码已前进（`queries.ts` 修空账本、新增 4 个测试，共 15 文件 +870 行），但线上仍是 1.1/seq1，所以这两轮证据**只对 1.1 有效**。要声称“当前代码闭环通过”，须等 2号 升级链码后重跑新批次（建议 `prerun-13`）。

采购服务自 `15441a6` 起改为 `import ../generated/chainpermit.js`，`npm run build` 会先执行 `prepare:shared` 从 `shared/chainpermit.ts` 复制。**拉取新代码后不重建就启动，会因缺该模块或跑旧 dist 而使证据与代码基线不符**；重建后还需重启 3101 进程。

八步判定（全部按最终状态，不看HTTP 200）：
1. 三服务 real `/health` 200 且依赖 UP；
2. Task＋Grant，`budgetUsed=0`；
3. 方案 C 提交，审批快照 `planHash` 与方案一致；
4. 发证两次同 `permitId` 且仍 `Active`；
5. 消费 `VALID`、`budgetUsed=190000`、订单 `PendingSupplier`、凭证 `Consumed`；
6. 原 requestId 重试同 `executionId`/`orderId`，预算不增；
7. 供应商确认 `VALID`，订单 `Confirmed`，确认含 `supplierIdentity` 与 `confirmTxId`；
8. 审计从 OrgA 取得 Grant/Approval/Permit/Execution/Order 五类历史且 `missing=[]`。

产物：`artifacts/<批次>/CP-LOOP-001/<prefix>/` 下 `request/response/checks/env/result.json`；失败时另写 `failure.json`，并同时保留 `checks.json`、`response.json`（脱敏）。`failure.json` 含失败断言、身份别名、`requestId`、已有业务ID、**各步 txId**、**最终状态**（Grant 状态与 `budgetUsed`、Permit 状态、订单状态、提交结果、每步 HTTP 状态与错误码）、复现命令，**不换号重发**。

失败路径已实测两轮（`formal=false`）：
- `artifacts/prerun-10/`：审计不可达，八步在第 1 步失败，`txIds` 全为 `null`——**未发生的提交不推测成成功**；
- `artifacts/prerun-12/`：审计令牌故意置错，前七步全部完成、第 8 步 401 `UNAUTHENTICATED`；`failure.json` 记下 `createGrant/approve/issuePermit/consume/confirm` 五个真实 txId，最终状态 `Grant=Active(budgetUsed 190000)`、`Permit=Consumed`、`Order=Confirmed`。跑完已按原字节还原 `services/audit/.env`。

已知限制：`formal=false`，单轮耗时不作性能结论；“采购停机后审计复查”需手工停服务，脚本未内置；`--batch` 只允许 `prerun-*`，正式批次须等 D9—10 冻结。

## 2.4 摘要交叉校验（已实测）

```bash
cd tests && node scripts/crosscheck-loop.js --batch prerun-09 --prefix p9-loop-01
```

用 `tests/lib/hash.js`（9号独立实现）对同一快照复算 `planHash/permitId/payloadHash/executionId/orderId/confirmationId`，与链上接口返回逐项比对。默认输出 `artifacts/crosscheck/<当天>/<prefix>.json`（**按轮次分文件，不再同名覆盖**）；`--out` 可指定路径。

2026-12-17 实测 `p9-loop-01` **6/6 一致**，文件 `artifacts/crosscheck/20261217/p9-loop-01.json`；2026-12-16 的 `p6-loop-01` 结论保留在 `artifacts/crosscheck/20261216/values.json`（旧版脚本输出，路径含 `values.json`）。

3/4号 的共享实现 `shared/chainpermit.ts` 已入库，1号采购服务已直接引用（`src/generated/chainpermit.ts` 为构建期副本，`test/shared.test.ts` 断言其与 `shared/` 逐字节相同、并对契约向量复算）。我把它与 `lib/hash.js` 逐字段比对：`CP_PLAN_V1` 的 12 字段顺序、`CP_PERMIT_V1`/`CP_CONSUME_V1`/`CP_EXEC_V1`/`CP_ORDER_V1` 元组内容、`confirmationId` 的“`c_`+SHA256(orderId 原文)不套数组”全部相同。因此现在的结论是**我方独立实现、共享实现、链上落地值三者一致**；“实现级复算”不再依赖 3/4号 另开回复，若其后续改算法须重新核对。

## 2.5 矩阵预跑入口（D6—8，已实跑第一批）

```bash
cd tests && node scripts/run-matrix.js --batch prerun-20 --group api,authz,tamper,idem,permit,health
```

每用例独立前缀 `<pNN>-<caseid>-NN`，产物同上节结构（含 `failure.json`），`--batch` 只允许 `prerun-*`。

2026-12-19 实测（基线 `eb73b99`，`formal=false`）9 项：**8 PASS、1 FAIL**。

| 用例 | 结果 | 关键证据 |
|---|---|---|
| CP-API-001 同 ID 不同输入 | PASS | 同输入 `replayed:true` 且对象相等；改 quantity → 409 `IDEMPOTENCY_CONFLICT`；原对象未变 |
| CP-API-002 一 Plan 两 approvalId | PASS | 第二个 approvalId → 409，`GET` 该审批 404；只产生一个 permitId |
| CP-API-003 报价版本不存在 | PASS | 实际返回 **404 `NOT_FOUND`**；该 planId 未保存 |
| CP-API-006 跨身份/跨任务查询 | PASS | agent 查 supervisor 的 operationId → **404**，响应无业务字段；非绑定 taskId → 404 |
| CP-AUTHZ-001 越权与无令牌 | PASS | 无令牌 401；agent 审批/发证/确认全 403；发证前后 permit 均 404；订单仍 PendingSupplier |
| CP-TAMPER-001 改快照关键字段 | PASS | 改金额/供应商/数量（hash 不变）三次均 409 `PLAN_MISMATCH`，三个 planId 均 404 |
| CP-IDEM-001 同 requestId 改参数 | PASS | 改 amount / supplierId 均 409；by-request 只有原 executionId，预算仍 190000 |
| CP-PERMIT-001 并发重复发证 | **FAIL** | 5 次并发返回 `200,202,202,202,202`：4 个 202 是 `COMMIT_TIMEOUT`，只带 `recovery.operationId`；随后顺序重试得**同一 permitId** 且 Active |
| CP-HEALTH-001 健康与 mock 标记 | PASS | 采购/供应商/审计 200 且 real；AI 503 但 `meta.mode=mock` 且无 VALID/txId |

**CP-PERMIT-001 的失败不是实现缺陷**：契约 A3 规定"已经或可能提交、结果待查"返回 202 + `recovery`，并发重复发证落在该分支属预期。失败的是我的断言"每次调用都直接返回 permitId"——这条过严。最终状态已满足用例判定（一审批一凭证、重试同 ID、状态 Active）。**待与 3/4号 确认并发语义后修订断言、再复跑一轮**；在修订前该条保持"待实跑"。

调试批次 `prerun-26`—`prerun-29` 保留（含 CP-PERMIT-001 早期失败），最终证据以 `prerun-20` 为准。

**第二批（2026-12-19，`prerun-30`）**：`--group evid,revoke,conc,budg`，21 轮 **21 PASS**、0 失败。

| 用例 | 轮次 | 关键事实 |
|---|---|---|
| CP-EVID-001 证据匹配/篡改/缺失 | 3 | 同一登记依次得 `MATCH` → `MISMATCH` → `MISSING`；`expectedHash` 始终来自链上登记值，缺文件时无 `actualHash` |
| CP-EVID-002 非法上传/冲突 | 3 | 坏 base64 → 400；超限 → 413 `PAYLOAD_TOO_LARGE`；同 ID 换文件 → 409；原登记摘要未被覆盖 |
| CP-EVID-003 有登记缺文件 | 3 | 清单 `REGISTERED` 但核对 `MISSING / CONTENT_NOT_PROVIDED`，未报 MATCH |
| CP-REVOKE-001 撤销后消费 | 3 | `PERMIT_REVOKED` / `GRANT_REVOKED`，无 transaction、无订单、预算 0 |
| CP-REVOKE-002 消费后撤销 | 3 | 撤销已消费凭证 → 409 `INVALID_STATE`；订单保留、`by-request` 重试原 executionId/orderId、预算仍 190000 |
| CP-CONC-001 同凭证 10 并发 | 3 | 每轮 `1×200 VALID + 9×409 COMMIT_INVALID(MVCC_READ_CONFLICT)`；被拒 requestId 查询 404；预算 190000 |
| CP-BUDG-001 3 凭证超预算 | 3 | 1 成功 + 2 被 MVCC 回滚；同 requestId 重试取证到 `BUDGET_EXCEEDED`；`budgetUsed=190000 ≤ 200000` |

两处与预期的差异（如实记录，未放宽断言）：

1. 证据登记的实际路由是 `POST /api/v1/orders/:orderId/evidence`（契约 C11），不是 `/api/v1/evidence`；读材料用 `GET /api/v1/evidence/:id/content`。
2. 并发下的拒绝码是 `409 COMMIT_INVALID(MVCC_READ_CONFLICT)`，不是 `PERMIT_CONSUMED` 或 202；只有用**同一 requestId** 重试才拿到确定性结果（`PERMIT_CONSUMED` 或 `BUDGET_EXCEEDED`）。此点需 1/4号 确认客户端应对口径。

调试批次 `prerun-31`（证据）、`prerun-32`（撤销/并发/预算）保留。

**第三批（2026-12-19，`prerun-40`）**：`--group recov,offline,quorum`，16 轮（3 个失败轮次保留）。

| 用例 | 通过/总轮次 | 停机对象与时长 | 关键事实 |
|---|---|---|---|
| CP-RECOV-001 消费后采购重启 | 3/3 | 采购 3101，2.1—2.8s | 停机期审计 200 且订单在；重启后 `by-request` 与原 requestId 重试均 `replayed=true`、`originalTxId` 等于原消费交易；凭证 Consumed、最终 Confirmed、预算 190000 |
| CP-RECOV-002 确认中断后重启 | 3/3 | 供应商 3102，2.4—2.7s | 中断回包 `NETWORK_ERROR`；重启后重试同 txId、同 confirmationId；只读查库 `confirmations=1 business=1 operations=1` |
| CP-OFFLINE-001 采购 peer 离线 | 4/6 | `peer0.orgp`，3.6s / 47—49s | 离线期供应商 200、审计历史 200；采购写 `503` 无 txId、无业务对象；恢复后复跑写 VALID |
| CP-QUORUM-001 背书组织离线 | 3/3 | `peer0.orgs`，约 27s | 离线发证/撤销均 `503`，无 VALID；无半成品；凭证全程 Active（未显示已撤销）；恢复后撤销 VALID 并转 Revoked |

**新增环境事实**：peer 容器重启后约 **20—25 秒**内，双背书写入会失败（`failed to find any endorsing peers for org(s): OrgSMSP`），而此时 `/health` 已 200、单背书查询正常。脚本在恢复判定中加入 25 秒收敛等待与有限重试（仅 503）；运维上也应遵循“peer 重启后不要立刻重试写”。`CP-OFFLINE-001` 的两轮失败即此原因，证据保留在 `prerun-40`。

未做：`CP-OFFLINE-001` 的“改本地库伪造已确认”未实施（需写服务 sqlite，超出本批授权，`notes` 已注明）；`CP-QUORUM-001` 的 202/UNKNOWN 分支未构造（离线期在背书阶段即 503）。

**第四批（2026-12-19，`prerun-50`）**：`--group permit,api`，9 轮。

| 用例 | 结果 | 关键事实 |
|---|---|---|
| CP-PERMIT-001（修订判定） | **3/3 PASS** | 并发 5 次 = `1×200 + 4×202`；4 个 202 按 `recovery.operationId` 30 秒内均转 VALID；**5 条路径取得的 permitId 完全一致**；`GET /permits/:id` = Active；顺序重试 `replayed=true` 同 ID |
| CP-API-004 审批 UNKNOWN | **0/3 FAIL** | 停 orderer 10.2s，`POST /approvals` 返回 202 + txId + operationId；Plan 未提前 Approved、无 permitId；但恢复后 operation 持续 `UNKNOWN`，Plan 永久 `PendingApproval`（`undetermined=true`） |
| CP-API-005 消费 UNKNOWN | **0/3 FAIL** | 首次与同 requestId 重试均 202 且 operationId 不变；`by-request` 永久 404、预算 0、无订单（不换号成立，但永远没有结果） |

**根因（实测）**：网关 `endorse` 后先绑定 txId 再广播，orderer 停机时广播在 25—39ms 内失败 → 服务按契约记 UNKNOWN；`RecoveryCoordinator` 只回写 commitStatus、**从不重播**，也没有人工重发入口，同键 POST 永远返回同一 202。结果是一条确定未送达的交易被永久标记为"待查"。

**缺陷 AC-08（1号，已于 2026-12-21 关闭）**：当时 UNKNOWN 不收敛——广播确定失败时既未收敛为 INVALID，也无重发路径，对象永久卡住（证据 `artifacts/prerun-50/`、`prerun-61/`、`prerun-62/`）。1号 修复后我用 `prerun-71` 复验通过，详见下文。

剩余：AI 四组（等 6号 real 配置）、`CP-GOV-001`（等 2号 治理窗口）。`CP-API-004/005` 已随 AC-08 修复复验通过。



**新基线复跑（2026-12-20，`b642d55`）**：1号 重写采购基线（`src/services/*`、`src/repositories/*`、新增 `not_submitted`）后复跑，共 32 轮。
| 批次 | 内容 | 结果 |
|---|---|---|
| `prerun-60` | 八步闭环 1 轮 | **PASS**（30 断言，consume `1a4c99f5`） |
| `prerun-61` | api/authz/tamper/idem/permit/health | 8 项 PASS；API-004/005 各 3 轮 FAIL（UNKNOWN）；HEALTH 因 AI 未启动 fetch failed |
| `prerun-62` | permit/api 复跑 | PERMIT 3/3 PASS；API-004/005 各 3 轮 FAIL，失败文案与 `prerun-50` 逐字一致 |
| `prerun-63` | health（启动 AI mock 后补跑） | **PASS** |


**当时的结论（已被 12-21 修复推翻，保留作历史）**：新基线**无功能回归**，八步闭环仍成立；**AC-08 确认未修复**——12/12 首答与重试均为 202 `COMMIT_TIMEOUT`，0 次 503，operation 永久 UNKNOWN，无第二单、不换号。`not_submitted` 只在 `tx_id IS NULL` 时放行同键重发，本场景 txId 在广播前已分配，故永不置位（`src/operations.ts:149`、`src/services/transactions.ts:54-81,190`）。

**AC-08 修复复验（2026-12-21，`e58761e`）**：`prerun-70` 八步闭环 1 轮 PASS（30 断言，consume `86e1bfd4`）；`prerun-71` 中 `CP-API-004/005` 各 3 轮 **全 PASS**，API-001/002/003/006 回归通过。
- 首答仍为 202 `COMMIT_TIMEOUT` + `transaction.status=UNKNOWN`（契约允许），但 orderer 恢复后**同一 operationId 在 18.4—28.5 秒内自动转 VALID**，客户端零重发
- 审批侧：Plan 变 `Approved`；消费侧：原 requestId 重试 `200 replayed=true`、同 executionId/orderId、订单恰好 1、预算只扣一次 190000、凭证 Consumed
- 修复机制：背书后落盘已签名交易信封，`reconcile` 对带 `rebroadcast` 的 UNKNOWN **重播同一笔交易**；`prepared_transaction` 迁移 v6、只写一次
- 未覆盖：`operation=INVALID` 时 Plan 保持 `PendingApproval` 的分支本轮未触发（3 轮均收敛为 VALID）；旧 UNKNOWN 缺交易原文的仍需人工核对

**已跑过**：真实链码八步闭环（`prerun-06`、`prerun-09`、`prerun-60`、`prerun-70`）、A组持久库 T1—T7、mock 9 项、摘要交叉校验、矩阵四批 55 轮（`prerun-20/30/40/50`）、新基线 32 轮（`prerun-60/61/62/63`）与 AC-08 复验 7 轮（`prerun-70/71`）。**仍未跑过、不得声称通过的**：正式 30 轮闭环与 30 轮 A组、AI 四组真实模型、`CP-GOV-001`。


## 2.6 正式批次入口与统计（D9—10 准备）

- **冻结门禁**：`lib/freeze.js` 读取 `artifacts/freeze-20261221/freeze-manifest.json`，要求 `status=pre-freeze-verification-passed`、`release` 与 `businessSourceGitHead` 存在。`run-loop.js`、`run-matrix.js`、`run-db-baseline.js` 只在门禁通过时接受 `--batch formal-XX`；无清单直接报错退出，不产生半套证据。可用 `FREEZE_MANIFEST=/path/to/manifest.json` 指向其他冻结版本。
- **冻结指纹**：每轮 `env.json` 写 `formal`、`freeze.release`、`freeze.sourceCommit`、`freeze.manifest`；`result.json` 的 `formal` 同源。
- **统计入口**：`npm run stats` 扫描全部 `result.json`，按 `formal` 字段分两段输出——正式样本计入分母，预跑只作参考；UNKNOWN 单列不算通过；延迟给样本数/均值/中位数/P95（nearest-rank），区分端到端与提交。`--formal-only` 只看正式，`--json`/`--out` 输出机器可读结果。
- **当前正式样本 0 轮**（2026-12-21）：冻结已发布但 176 轮未开始，预跑 186 轮不得写入正式结论。
- 批次编排与外部依赖见 [正式实验执行计划](../../docs/formal-plan.md)。

## 3. 契约摘要与确定性ID

`lib/hash.js` 是9号的**独立实现**，用于复算并和3/4号交叉校验；不是链码实现，也不能因为本文件通过就认为链码正确。

| 函数 | 规则 |
|---|---|
| `planHash(snapshot)` | `["CP_PLAN_V1", schemaVersion, taskId, grantId, quoteId, quoteVersion, supplierId, productId, quantity, unitPrice, amount, deliveryDays, warrantyMonths]` 的 UTF-8 SHA-256 |
| `permitId(approvalId)` | `p_` + SHA256(`["CP_PERMIT_V1",approvalId]`) |
| `executionId(canonicalIdentity, requestId)` | `e_` + SHA256(`["CP_EXEC_V1",identity,requestId]`) |
| `orderId(executionId)` | `o_` + SHA256(`["CP_ORDER_V1",executionId]`) |
| `payloadHash({permitId,planHash,supplierId,amount,action})` | `["CP_CONSUME_V1",...]`，requestId 不参与 |
| `confirmationId(orderId)` | `c_` + SHA256(orderId 原文)，**不套 JSON 数组** |
| `sha256Bytes(buffer)` | 证据文件按原始字节计算，不接受自报 |

数字非安全整数、缺字段直接抛错，不静默补值——避免与链码重算结果静默不一致。

## 4. 结果JSON结构

每轮一份 `artifacts/<批次>/<caseId>/<runPrefix>/result.json`，由 `lib/record.js` 校验。字段与 handoff §8 对应：

| 字段 | 含义 | 要求 |
|---|---|---|
| `caseId` / `runId` / `batchId` | 用例号、本轮编号（=runPrefix）、批次 | `CP-<场景>-<三位>`；`prerun-01`/`formal-01` |
| `mode` | `real` / `mock` / `db-baseline` | mock 不得伪造 VALID，且 `formal` 必须 false |
| `formal` | 是否计入正式样本 | 预跑与 mock 一律 false |
| `environment` | fabricVersion、chaincodeVersion、nodeVersion、modelId(可选)、services{baseUrl,mode} | 未取得写 `NOT_CONFIGURED`；服务 mode 只能是 real/mock；A组不调HTTP时 services 可为空对象 |
| `identities` | 主管/agent/供应商/审计别名 | 真实 canonicalIdentity 由2号提供（见 [identity-map](../network/identities/identity-map.md)） |
| `inputDigest` | 本轮最终输入的 SHA-256 | 64位小写十六进制 |
| `businessIds` | taskId、grantId、planId、approvalId、requestId、permitId、executionId、orderId… | 只放实际用到的；无提交可为空，有 VALID/INVALID 提交必须至少一个 |
| `txIds` | 各笔交易号（创建/审批/发证/消费/确认/证据） | A组必须以 `local-` 开头 |
| `proposalError` | 被拒提案的错误码 | 可选 |
| `commit` | `{status: VALID/INVALID/UNKNOWN/NOT_SUBMITTED, txId?, validationCode?, local?}` | INVALID 必带原验证码；UNKNOWN 必带 `undetermined`；A组必须 `local:true` |
| `peers` | orgP/orgS/orgA 各自查到的最终对象或摘要 | 脱敏 |
| `budgetUsed`、`orderCount`、`supplierBusinessCount` | 最终预算、有效订单数、供应商业务数量 | 非负安全整数 |
| `timing` | `modelMs` / `commitMs` / `e2eMs`（可选 `totalMs`） | 毫秒，分开记，不用“请求返回快”代替提交延迟 |
| `startedAt` / `finishedAt` | UTC ISO 8601 | finishedAt 不早于 startedAt |
| `passed` / `reason` | 是否通过及原因 | 通过也要写原因 |
| `undetermined` | UNKNOWN 未追查完成 | 为 true 时不得 passed |
| `notApplicable` | 与本用例无关的检查项（可选，默认空数组） | 不能用空结果冒充通过 |
| `notes` / `evidenceDir` | 追查记录、证据相对路径（可选） | 同样会被凭据扫描 |

模板：`emptyResult()` 只填 `NOT_CONFIGURED` 与“待执行”，**未填完的记录无法通过校验**。

## 5. 输入隔离

1. 每轮用新 `runPrefix` 经 `buildRound(fixture, prefix)` 生成最终输入：`taskId`、`grantId`、`planId`、`approvalId`、`requestId` 全部换号，Task 与 PlanSnapshot 内引用同步替换，再**重算** `planHash`（禁止沿用 `da255bf5…`）。
2. 报价保持 `supplier_01` 的固定 A—D，不随前缀改名（四档属于同一供应商）。
3. `findFixtureLeftovers` 扫描残留 `demo01`；`assertPrefixUnused` 扫描 `artifacts/` 下同名目录，复用编号直接失败。
4. 同一任务下需要多组“方案-审批-凭证”（预算并发每轮3个凭证、一Plan多approvalId冲突）时用 `makeIterationIds(prefix, index)`，只给 `planId/approvalId/requestId` 加 `_i<n>` 序号，**taskId 与 grantId 必须保持本轮同一值**；不要给整轮加后缀，否则会变成另一个任务。
5. 禁止清库、删业务对象、重置凭证来续跑同一轮；每个场景用独立任务与编号。

## 6. 执行流程

```text
预跑（formal=false，批次 prerun-01）→ 对应对接人复验 → 修复其模块问题 → 正式（formal=true，批次 formal-01）
```

- 每个正式轮次目录至少含：`result.json`、`request.json`、`response.json`、`env.json`、`commit.json`；失败轮次同样保留。
- 拒单/被拒提案可能没有账本记录，证据取自脱敏服务日志或测试日志，不伪造链上交易。
- UNKNOWN 追查未解标 `undetermined=true`，不计成功率；实际分母写进批次汇总。

完整用例与样本量见 [cases/case-index.md](cases/case-index.md)（22项每项3轮、闭环30轮、A组30轮、同凭证并发10轮×10请求、预算并发10轮×3凭证、AI三类各10轮，合计176轮）。

## 7. 数据库A组

[schema.sql](db-baseline/schema.sql) 与 [tx-plan.md](db-baseline/tx-plan.md)：独立 SQLite，保留主管/agent权限、审批快照绑定、一审批一凭证、预算条件更新事务、requestId幂等、唯一接单；不模拟三组织独立账本与共同背书，所有交易号 `local-`。

测量口径：A组轮次不与真实 HTTP 服务混跑，A组与链上各用独立轮次、同输入规则，延迟分开记录后再并列比较。

**状态**：结构已写并在内存库执行验证（11张表＋11条约束行为，见 §2）；T1—T7 事务已在 [engine.js](db-baseline/engine.js) 实现，并由 [run-db-baseline.js](scripts/run-db-baseline.js) 跑通3轮预跑（见 §2.1）。**仍缺：正式30轮、持久库留存**；驱动暂用 Node 内置 `node:sqlite`（本机 v26.7.0 可用），若功能不足改用 `better-sqlite3` 并提交锁文件。

## 8. 依赖与锁文件

当前 `tests/` 无第三方依赖，故**没有 package-lock.json**（不是遗漏）。一旦引入依赖（如 SQLite 驱动、HTTP 客户端），必须提交锁文件并在此记录实际版本。

## 9. 已知限制与待联调

### 9.1 被验收服务现状（2026-12-16 拉取代码后核对）

| 服务 | 地址 | 实测能力（来源：各模块 README） | 对9号的影响 |
|---|---|---|---|
| 采购（1号） | 127.0.0.1:3101 | A4 的20项接口均有处理器；Task/Plan/审批/发证/撤证/消费/订单/证据已实现；**尚无团队真实 Fabric 闭环验收** | 审批与发证类不再阻塞，待我实跑 |
| 供应商（5号） | 127.0.0.1:3102 | 8条路由均有实现；mock 只给 health 与固定报价A—D；订单/确认/证据需 real OrgS（用2号配置） | 报价校验可预跑；确认与接单待 real 联调 |
| 审计（7号） | 127.0.0.1:3103 | mock 三态已实现；real 走 OrgA Gateway，已用自检链码核对身份与角色 | CP-EVID-003 预跑已完成；real 待联调 |
| AI（6号） | 127.0.0.1:3104 | mock 封套与真实 DeepSeek 已验证；Run 持久化已实现 | AI 用例已 mock 预跑；正式实验待固定模型参数 |
| 网络/链码（2/3/4号） | network/、chaincode/ | `chainpermit` 已交付并有真链复验记录，2号已部署；`web/` 前端已出现 | 链上写用例全部可进入实跑阶段 |

启动前提（不复制别人的令牌，也不在本文复述各服务参数）：

1. 每个服务在自己的目录执行 `npm ci`、`npm run build`；1/5/7号用各自 `setup:dev`/`.env` 生成本地令牌，6号跟随采购/供应商令牌。
2. 令牌只从各服务本地 `.env` 读取，**不要用 `.env.example` 的占位值启动**（采购会拒绝占位令牌）；我的脚本从环境变量取，不落盘。
3. Node 要求：各服务 README 要求 Node 22.13+（实测 22.x 与 26.x）；本机自测在 v26.7.0 通过。实验记录必须写实际版本。
4. 身份一律用 [identity-map](../../network/identities/identity-map.md) 的 canonicalIdentity，alias 不是身份。

**本机真实实例（2026-12-16 干净重建，事实见 [artifacts/env/20261216/env-facts.json](../../artifacts/env/20261216/env-facts.json)）**：

- Docker Desktop 29.4.2 + WSL2 Ubuntu-24.04；Fabric 2.5.14；通道 `chainpermit` 高度 10；
- 业务链码 `chainpermit` **1.1 / sequence 1**，提交 txId `6eca6716…1189`，OrgP+OrgS 双 VALID；自检链码 `cpnetcheck` 1.0 / sequence 1；
- 四个 canonicalIdentity 经 `80-verify-identity.sh` 实跑，与 identity-map 逐字一致；
- Gateway 冒烟：supervisor 查询成功，agent 双组织背书写入成功；
- 本次重建踩到两个环境问题（已写入 env-facts.issuesFound）：`.env.example` 为 CRLF 导致 bootstrap 报 `$'\r'`；bootstrap 内首次 `80-verify-identity.sh` 因链码容器未就绪失败，重跑通过。

**真实闭环手工验证（2026-12-16，`artifacts/loop/20261216/manual-01/`）**：三服务切 real 后，八步全部达成——Grant `Active`/`budgetUsed` 0→190000、发证两次同 `permitId`、消费 `VALID`、原 `requestId` 重试同 `executionId` 且不增预算、供应商确认 `VALID`（`confirmTxId 5e52d4…`）、审计从 OrgA 取得 Grant/Approval/Permit/Execution/Order 五类历史，且在采购停机后仍可查。该轮为**人工探针**驱动、`formal=false`，耗时不作结论；脚本化执行器待补。
另外暴露一个链码缺陷：空账本时 `ListRecords` 抛 `TypeError`，导致三服务 real `/health` 503；账本有记录后自动恢复（问题单 AC-06/AC-07 见 [api-conformance](cases/api-conformance.md)）。5号在 `services/supplier/test/verification.md` 独立复现了同一现象，可作第二份证据。

**2026-12-17 在新基线（`c2caa9e`）复跑的启动事实**（供后续复现，不含令牌）：

1. 采购 `npm run build` 必须先跑通（`prepare:shared` → `tsc`），再重启 3101；供应商 3102 用 `npm start`；审计 **不能用 `npm start`**（`src/main.ts` 只输出 mock 样例），real 服务用 `npm run serve`。
2. Docker Desktop 重启后，peer 首次调用链码会报 `docker build failed: docker image inspection failed: cannot connect to Docker endpoint`；**重启对应 peer** 后链码容器正常拉起（本次对 orgp/orgs/orga 三个 peer 各执行一次 `docker restart`）。
3. 供应商 real 启动时若 OrgS peer 未就绪会打印 `OrgS recovery incomplete`，`/health` 显示 `orgS=DOWN` 并返回 503；peer 恢复后自动转为 UP，无需换库或换令牌。
4. 用 orgp-admin 直接查业务链码会被 `CP_ERROR:IDENTITY_MISMATCH` 拒绝，查询须用 identity-map 里的真实业务身份（如 `orgp-supervisor`）。
5. **peer 容器重启后 20—25 秒内双背书写入会失败**：报 `failed to find any endorsing peers for org(s): OrgSMSP`，但此时 `/health` 已 200、单背书查询正常（2026-12-19 `prerun-40` 实测，`CP-OFFLINE-001` 两轮因此失败）。恢复判定需加约 25 秒收敛等待；运维重试写操作也不要紧接 peer 重启。
6. 三服务 real 启动时校验证书摘要，本地 `identity-map` 与线上不符会报 `CERT_DIGEST_MISMATCH`；用 `network/scripts/85-identity-map.mjs` 按本机证书重生成即可（该文件属 2号，本地生成不提交）。

### 9.2 阻塞清单

| 项 | 状态与阻塞点 |
|---|---|
| 业务链码 `chainpermit` | **已解除**：已交付并有真链复验记录，2号已部署；17条用例改为“待实跑” |
| 采购审批/发证路由 | **已解除**：A4 的 20 项接口均有处理器，`examples/http.json` 已交付七类样例；我已在真实链上跑通审批/发证/消费/确认（见 §2.3） |
| 闭环脚本（CP-LOOP-001） | **已完成**：`scripts/run-loop.js`，`prerun-06`、`prerun-09` 各一轮真实 PASS；正式 30 轮待 D9—10 冻结 |
| 身份 canonicalIdentity | **已解决**：2号提供实测值，见 [identity-map](../../network/identities/identity-map.md) |
| 本地令牌 | 由各服务 `setup:dev` 生成，只在各自 `.env`；我这里从环境变量读取，不复制 |
| 摘要交叉校验 | **三方一致**：我方独立实现、`shared/chainpermit.ts` 共享实现、链上落地值；证据见 §2.4 |
| A组持久库与T1—T7事务 | 预跑已跑通5轮；持久库留存、并发与重放待D9—10 |
| AI三类实验 | mock 预跑已完成；正式实验待D8固定模型与采样参数 |
| 重启/离线/治理场景 | 2号已实测离线读写与双组织升级（CP-GOV-001）；业务侧重启恢复待实跑 |
| 供应商/审计 real 连接 | 需 OrgS/OrgA 证书与链码；待我按2号配置联调 |

每天汇报“完成及证据、阻塞和日志、需要谁、下一交付”。问题单写清：编号、发现人、场景、期望、实际、复现命令、requestId/txId、责任人、严重程度、状态、复验记录；不贴令牌密钥。
