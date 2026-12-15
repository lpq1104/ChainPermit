# tests / artifacts：9号跨模块验收与实验记录

版本v1.1，2026-12-14（D2，随各模块代码合并更新）。负责：9号 zzy。范围：`tests/`、`artifacts/`、`docs/report/9号_zzy.md`。规范来源：[统一接口契约](../docs/api-contract.md) 与 [开发对接与验收](../docs/development-handoff.md)；冲突时报1号修订，不自行改字段。

**当前真实状态**：自测入口可运行（见 §2）；A组 T1—T7 已实现并跑通3轮预跑（见 §2.1）。四个服务与网络代码已合并，但**业务链码未交付、采购审批仍503**，因此没有真实闭环轮次、没有正式实验，A组正式30轮也未跑。各用例就绪度见 [case-index §3](cases/case-index.md)，启动前提见 §9.1。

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
7. 就绪度漂移检测：`chaincode/` 一旦出现会立刻报错提醒复核（现为缺失→闭环必须标“待链码”）、identity-map 的四个 canonicalIdentity 与 `.env.example` 一致、fixture 摘要未变、`case-index.md` 的就绪度计数与 `cases.json` 一致。

当前就绪度：`ready-local=1, ready-mock=9, ready-real=1, blocked-approval=2, blocked-chaincode=14, blocked-real-orgs=2`。

## 2.1 A组闭环执行入口（已实测）

```bash
cd tests && node scripts/run-db-baseline.js --rounds 3 --batch prerun-01
```

2026-12-14 实测：**3轮全部PASS**，每轮 `budgetUsed=190000`、订单1、供应商接单1、`commitMs` 31—34ms（各事务耗时合计，分步耗时见每轮 `commit.json`）。产物：`artifacts/prerun-01/CP-DB-001/<runPrefix>/{request,response,commit,env,result}.json`。

每轮覆盖 T1创建任务→T1创建授权→T2提交方案→T3审批→T4发证（重试返回同一凭证）→T5消费（重放同 requestId 返回同一 executionId 且预算不再增加）→T6确认（重试幂等）→T7证据登记；另做6项负向探针（改金额、换requestId、改预算、agent发证、换approvalId、非供应商确认），全部按预期拒绝。前缀复用会被拦截（实测 `runPrefix 已被使用` 退出码1）。`--batch formal-*` 被拒绝，正式批次须等D9—10冻结。

已知限制：只覆盖 `CP-DB-001`；不发HTTP、不连Fabric，故 `formal=false`；每轮结束删除临时库，**不做持久库留存**（待D9—10按要求保留）。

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

**仍未跑过、不得声称通过的**：任何真实链码调用、真实闭环（D5）、A组持久库留存、AI 正式实验（模型真实调用）、重启/离线/治理场景。这些在 D3—5 起逐项补，跑完才写进结果。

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

### 9.1 被验收服务现状（2026-12-14 拉取代码后核对）

| 服务 | 地址 | 实测能力（来源：各模块 README） | 对9号的影响 |
|---|---|---|---|
| 采购（1号） | 127.0.0.1:3101 | mock 可用；Task/Plan 已实现且幂等；**审批/发证路由仍503**；real 健康503（无Gateway） | 闭环、发证、审批类用例全阻塞 |
| 供应商（5号） | 127.0.0.1:3102 | mock 仅 health 与固定报价A—D；订单核验/确认/证据需 real OrgS | 报价校验可预跑；确认与接单类待联调 |
| 审计（7号） | 127.0.0.1:3103 | mock fixtures 已实现 MATCH/MISMATCH/MISSING | CP-EVID-003 可先预跑 |
| AI（6号） | 127.0.0.1:3104 | mock 封套与真实 DeepSeek 已验证；Run 持久化已实现 | AI 用例可 mock 预跑至 WaitingApproval |
| 网络（2号） | network/ | 三组织、cpnetcheck、离线读写、双组织升级已实测；**业务链码 chainpermit 未交付（无 chaincode/ 目录）** | 所有链上写用例阻塞 |

启动前提（不复制别人的令牌，也不在本文复述各服务参数）：

1. 每个服务在自己的目录执行 `npm ci`、`npm run build`；1/5/7号用各自 `setup:dev`/`.env` 生成本地令牌，6号跟随采购/供应商令牌。
2. 令牌只从各服务本地 `.env` 读取，**不要用 `.env.example` 的占位值启动**（采购会拒绝占位令牌）；我的脚本从环境变量取，不落盘。
3. Node 要求：各服务 README 要求 Node 22.13+（实测 22.x 与 26.x）；本机自测在 v26.7.0 通过。实验记录必须写实际版本。
4. 身份一律用 [identity-map](../../network/identities/identity-map.md) 的 canonicalIdentity，alias 不是身份。

### 9.2 阻塞清单

| 项 | 状态与阻塞点 |
|---|---|
| 业务链码 `chainpermit` | **未交付**（仓库无 `chaincode/`，3/4号未提交）；14个待链码用例全部阻塞 |
| 采购审批/发证路由 | 1号当前返回503，仅有内部仓储预留；CP-API-002/004、CP-LOOP-001、CP-PERMIT-001 阻塞 |
| 闭环脚本（CP-LOOP-001） | 待D3—5；需链码＋审批＋真实网络三者齐备 |
| 身份 canonicalIdentity | **已解决**：2号提供实测值，见 [identity-map](../../network/identities/identity-map.md) |
| 本地令牌 | 由各服务 `setup:dev` 生成，只在各自 `.env`；我这里从环境变量读取，不复制 |
| 摘要交叉校验 | 我的独立实现已对样例自洽；3号共享摘要函数尚未合入，**仍未被链码实现比对** |
| A组持久库与T1—T7事务 | DDL与5条约束已在内存库实测通过；持久库、完整事务、重启重放待D3—5 |
| AI三类实验 | 6号 mock 与真实 DeepSeek 已可用，可预跑；正式实验待D8固定模型与采样参数 |
| 重启/离线/治理场景 | 2号已实测离线读写与双组织升级（CP-GOV-001 可real）；业务侧重启恢复待链码与real联调 |
| 供应商/审计 real 连接 | 5/7号 real 需 OrgS/OrgA 证书与链码，CP-RECOV-002、CP-OFFLINE-001 阻塞 |

每天汇报“完成及证据、阻塞和日志、需要谁、下一交付”。问题单写清：编号、发现人、场景、期望、实际、复现命令、requestId/txId、责任人、严重程度、状态、复验记录；不贴令牌密钥。
