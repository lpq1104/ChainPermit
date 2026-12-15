# 数据库A组：适配字段与事务计划

版本v1.0，2026-12-13，9号。本文实现 [开发对接与验收](../../docs/development-handoff.md) §12 的“最小数据库A适配”：用独立 SQLite 文件复现同一业务规则，用于对照安全行为、正常闭环延迟与故障表现。**不模拟三组织独立账本、共同背书、排序与治理**；所有本地交易号以 `local-` 开头，不冒充链上 `VALID`。

结构定义见 [schema.sql](schema.sql)。数据库文件放 `tests/db-baseline/data/chainpermit-a.sqlite`（已被 `.gitignore` 的 `**/data/` 忽略，不入库）。

## 1. 保留与不保留的规则

| 必须保留（handoff §12） | 本地实现方式 |
|---|---|
| 主管/agent权限 | 每个操作显式接收调用身份，与 `tasks.principal_id` / `grants.agent_identity` 比对后执行；身份来自测试配置，不从业务参数取 |
| 方案绑定审批快照 | `plans.plan_snapshot` 与 `approvals.plan_snapshot` 各自存储；审批只从 plans 复制，事后不改写 |
| 唯一凭证 | `permits.approval_id UNIQUE` |
| 预算事务 | `BEGIN IMMEDIATE` + 条件更新 `budget_used + :amount <= budget_limit`，检查 `changes()=1` |
| 请求幂等 | `executions(caller_identity, request_id) UNIQUE`，并逐项比较 `payload_hash` |
| 供应商唯一接单 | `supplier_receipts.order_id` 主键 + `orders.confirmation_id UNIQUE` |
| 证据摘要 | `evidence.sha256` 由本地服务端按字节计算，不接受调用方自报 |

明确不实现，且在记录中标注“不适用”：多组织独立 peer 与背书（CP-QUORUM-001、CP-GOV-001 的账本侧判定）、peer 历史顺序、`ListRecords`/`QueryHistory` 分页、链上提案被拒（本地事务失败即为失败原因）、提交待查 UNKNOWN（本地无异步提交）。A组出现 UNKNOWN 属实现错误，不允许写进结果。

## 2. 字段适配映射

| 契约字段 | SQLite 列 | 说明 |
|---|---|---|
| `schemaVersion` | 不存列 | 本地固定为 1，写代码常量；避免与真实对象混淆 |
| `createTxId` | `tx_id` | 值必须 `local-` 前缀 |
| `lastTxId` | `updated_tx_id` | 首次写入为 NULL |
| `Execution.consumeTxId` | `executions.tx_id` | 消费在本地只有一笔事务 |
| `budgetUsed` | `grants.budget_used` | 只允许条件更新，不允许直接赋值 |
| `supplierConfirmation` | `orders.confirmation_id` + `orders.supplier_identity` + `orders.confirm_tx_id` | 三列必须同时有值或同时为空（CHECK 已约束）；对应契约的 confirmationId/supplierIdentity/confirmTxId |
| `budgetLimit`（Task/Grant） | `tasks.budget_limit` / `grants.budget_limit` | 触发器强制两者相等 |
| `allowedSuppliers` / `allowedActions` | TEXT 存 JSON | CHECK 校验 `json_valid` 与取值 |
| `preference` | `tasks.preference` | 固定 `FASTEST_DELIVERY` |

命名规则：契约 camelCase ↔ 本地 snake_case，一一对应；新增列必须先补本文再改代码。

### 2.1 数据库直接强制的契约约束

这些规则不靠调用方自觉，写错就直接被 SQLite 拒绝（均已实测，见 `tests/README.md` §2）：

| 契约规则 | 实现位置 |
|---|---|
| 审批、订单金额必须等于批准快照金额 | `approvals`/`orders` 的 `CHECK (amount = json_extract(plan_snapshot,'$.amount'))` |
| 摘要为64位小写十六进制 | `plan_hash`/`payload_hash`/`sha256` 的 `NOT GLOB '*[^0-9a-f]*'` |
| `supplierConfirmation` 三字段齐全 | `orders` 的 Confirmed 分支要求 confirmation_id、supplier_identity、confirm_tx_id 同时非空 |
| `quoteRefs` 1—20条 | `plans.quote_refs` 的 `json_array_length BETWEEN 1 AND 20` |
| 一审批一凭证 | `permits.approval_id UNIQUE` |
| 凭证必须由审批派生 | 触发器 `trg_permit_matches_approval`：grant_id、plan_hash、amount、supplier_id 必须与审批一致，agent_identity 必须等于授权绑定身份 |
| 预算不超限、撤销不退预算 | `grants` 的 `budget_used <= budget_limit` + 条件更新 |
| 父授权撤销后不能审批/发证/消费 | 触发器 `trg_permit_requires_active_grant`；审批与消费在事务内校验 `grants.status='Active'` |
| 交易号不与链上混淆 | 所有 `tx_id` 列 `LIKE 'local-%'` |

## 3. 权限与身份

本地不模拟证书，但禁止自报角色：测试脚本从 `.env`/配置读取四个身份字符串，作为调用参数传入，业务 JSON 中的任何身份字段都不作为授权依据。

身份取值直接采用2号实测的 canonicalIdentity（[identity-map](../../network/identities/identity-map.md)），alias 只用于展示；Grant 的 `agent_identity` 必须是 canonical 字符串，与真实链码要求一致，便于同一套输入在A组与真实链码间对照。

| 操作 | 允许的调用身份 | 拒绝结果 |
|---|---|---|
| 创建 Task / Grant、审批、发证、撤销 | `tasks.principal_id`（主管） | `FORBIDDEN` |
| 提交方案、消费 | `grants.agent_identity`（绑定 agent） | `IDENTITY_MISMATCH` |
| 供应商确认 | 订单 `supplier_id` 对应的配置供应商身份 | `FORBIDDEN` |
| 查询 | 主管、绑定 agent、本单供应商 | `NOT_FOUND`（不泄漏存在性） |

## 4. 事务计划

实现见 [engine.js](engine.js)，执行入口 [run-db-baseline.js](../scripts/run-db-baseline.js)（`node scripts/run-db-baseline.js --rounds 3 --batch prerun-01`，实测3轮PASS）。

所有写操作 `BEGIN IMMEDIATE`；任何校验失败 `ROLLBACK` 并返回契约错误码，不留半成品。

**T1 创建任务与授权**
```text
BEGIN IMMEDIATE;
INSERT INTO tasks(...);                 -- budgetLimit 来自输入
INSERT INTO grants(grant_id, task_id, budget_used=0, status='Active', ...);
COMMIT;                                 -- 触发器 trg_grant_matches_task 校验预算与主管一致
```

**T2 提交方案**（链下）
```text
BEGIN IMMEDIATE;
INSERT INTO plans(... status='PendingApproval');  -- plan_hash 由本地服务端复算
COMMIT;                                            -- 同 plan_id 不同输入 → IDEMPOTENCY_CONFLICT
```

**T3 审批（预留 planId→approvalId 唯一映射）**
```text
BEGIN IMMEDIATE;
SELECT * FROM plans WHERE plan_id=?;                     -- 必须 PendingApproval，取不可变快照
SELECT status FROM grants WHERE grant_id=?;              -- 必须 Active：父授权撤销后不能审批（契约B3）
INSERT INTO plan_approval_map(plan_id, approval_id);     -- 唯一冲突 → IDEMPOTENCY_CONFLICT
INSERT INTO approvals(... plan_snapshot=plans.plan_snapshot, amount=快照amount, status='Approved');
   -- CHECK 强制 amount 等于快照 amount，审批不得改写金额
UPDATE plans SET status='Approved' WHERE plan_id=?;
COMMIT;
```
本地事务是同步的，因此不存在“映射已预留但结果待查”的中间态；重试同一组输入直接命中唯一键并返回原对象。

**T4 发证（一审批一凭证）**
```text
BEGIN IMMEDIATE;
SELECT status FROM grants WHERE grant_id=?;              -- 必须 Active，否则 GRANT_REVOKED
INSERT INTO permits(permit_id=p_+sha256(["CP_PERMIT_V1",approval_id]), status='Active', execution_id='');
   -- UNIQUE(approval_id) 冲突时：按 approval_id 读现有凭证返回当前状态，不重置为 Active
UPDATE approvals SET permit_id=? WHERE approval_id=?;
COMMIT;
```

**T5 消费（预算与唯一性同事务）**
```text
BEGIN IMMEDIATE;
SELECT * FROM executions WHERE caller_identity=? AND request_id=?;
   -- 已存在：payload_hash 相同 → 返回原 execution+order（不占预算）；不同 → IDEMPOTENCY_CONFLICT
SELECT * FROM permits WHERE permit_id=?;   -- 必须 Active，Grant 仍 Active，且 grant/plan_hash/supplier/amount 全部匹配
UPDATE grants SET budget_used = budget_used + :amount, updated_tx_id=:tx
 WHERE grant_id=:g AND status='Active' AND budget_used + :amount <= budget_limit;
   -- changes()=0 → BUDGET_EXCEEDED，ROLLBACK
UPDATE permits SET status='Consumed', execution_id=:e, updated_tx_id=:tx
 WHERE permit_id=:p AND status='Active' AND execution_id='';
   -- changes()=0 → PERMIT_CONSUMED，ROLLBACK
INSERT INTO executions(...); INSERT INTO orders(... status='PendingSupplier', confirmation_id=NULL);
COMMIT;
```

`executions.order_id` 与 `orders.execution_id` 互为可延迟外键（`DEFERRABLE INITIALLY DEFERRED`）：同一事务里先写 execution 再写 order 不会因外键顺序失败，但 `COMMIT` 时两者都必须存在，缺一条即整笔回滚。

**T6 供应商确认与接单**
```text
BEGIN IMMEDIATE;
SELECT * FROM orders WHERE order_id=?;
   -- Confirmed 且 confirmation_id 相同 → 返回原结果；不同 → IDEMPOTENCY_CONFLICT
UPDATE orders SET status='Confirmed', confirmation_id=:c, supplier_identity=:s, confirm_tx_id=:tx
 WHERE order_id=:o AND status='PendingSupplier';
   -- changes()=0 → INVALID_STATE，ROLLBACK
INSERT INTO supplier_receipts(order_id, confirmation_id);   -- 主键即唯一接单
COMMIT;
```

**T7 证据登记**：同一事务写 `evidence`；`evidence_id` 已存在且 `sha256`/`kind` 相同返回原记录，不同 `409`。文件字节先由本地服务端解码计算摘要，再入库。

## 5. 崩溃与恢复

- SQLite 事务保证“全做或全不做”，因此本地不存在 UNKNOWN；进程在 `COMMIT` 前退出即视为未发生，脚本重启后用同一输入重跑该事务。
- 不修改 `journal_mode`/`synchronous` 默认值：默认配置下已提交事务落盘后才算成功，`commitMs` 才是可比的提交延迟；若改成 `synchronous=OFF` 会得到偏快的假数据，不得用于对照实验。
- 恢复类用例（CP-RECOV-001/002）在A组的判定是：**同一 requestId/orderId 重放不产生第二条订单、第二条接单记录**，而不是“找回链上未知结果”。真实链上的 UNKNOWN 恢复只在 `mode=real` 的轮次判定。
- `operations` 表记录每次发起、幂等键与失败原因，用于和真实服务的 Operation 对照；状态只允许 `VALID`/`INVALID`。

## 6. 运行与依赖

- 驱动：Node 内置 `node:sqlite`（本机 Node v26.7.0 可用，无第三方依赖）。`schema.sql` 已在内存库执行通过（11张表），并实测11条约束行为（10条违规写入被拒＋1条同事务写入成功），逐条见 [tests/README.md](../README.md) §2。若后续功能不足改用 `better-sqlite3`，届时提交锁文件并在 README 记录实际版本。
- 持久库与 T1—T7：**已实现并跑通3轮预跑**（2026-12-14，`artifacts/prerun-01/CP-DB-001/`）。每轮建独立库文件 `tests/db-baseline/data/<runPrefix>.sqlite`，跑完即删；正式30轮是否留存库文件待D9—10按需确定。禁止删表或重置凭证来续跑同一轮，前缀复用由 `assertPrefixUnused` 拦截（已实测报错）。
- 实测口径：`result.json.timing.commitMs` 是该轮所有事务耗时之和；分步耗时、交易号、探针结果在 `commit.json`。

## 7. 结论口径

只报告：正常闭环的安全行为、端到端延迟（样本数、均值、中位数、P95 与计算方法）、故障依赖下的表现差异。不预写“区块链更快/更安全”；A组的本地事务优势（无网络往返）必须与“缺少独立账本与共同背书”的局限同时写进报告。

测量口径：A组轮次**不得在同一轮里调用真实 HTTP 服务**（否则 `commitMs` 混入网络往返，与链上数字不可比）；需要对照时，A组与真实链上各用独立轮次、同输入规则、分别记录，再在报告里并列比较。
