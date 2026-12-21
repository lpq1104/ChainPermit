> 2026-12-21最新结论：冻结前核验通过，版本freeze-20261221-r1。AC-06已关闭、AC-08新交易恢复和真实AI页面已通过；主网络实际运行文件与当前构建一致。下文待修/待部署/仅mock为此前核验历史。最终状态见 ../freeze-final-20261221.md。

# 9号 测试与验收：机制说明、真实结果与局限

本文只写已实现或已实测的事实；未跑过的写“待验证”，无法执行的写清阻塞原因与需要谁改。证据路径均为仓库内相对路径，`formal=false` 的预跑不计入正式样本。

## 1. 我负责的机制

| 机制 | 落点 | 作用 |
|---|---|---|
| 用例ID与判定矩阵 | `tests/cases/case-index.md`、`cases.json` | 29 条用例、固定样本量、判定按“最终状态”而非 HTTP 200 |
| 输入隔离 | `tests/lib/ids.js` | 每轮新前缀、`makeIterationIds` 防多凭证换任务、前缀复用拦截 |
| 结果结构 | `tests/lib/record.js` | real 必须有 txId、A组 txId 必须 `local-`、mock 不得 VALID、A组不得 UNKNOWN |
| 摘要独立复算 | `tests/lib/hash.js` | 六值独立实现，用于与链码/共享实现交叉校验 |
| 执行器 | `tests/scripts/run-loop.js`、`run-db-baseline.js`、`run-mock.js`、`run-matrix.js`、`crosscheck-loop.js` | 真实闭环、A组、mock 预跑、矩阵预跑、摘要交叉校验 |
| 自检 | `tests/scripts/selfcheck.js`（`npm test`） | 61 项：摘要样例、隔离、记录结构、索引一致性 |

## 2. 已完成且可复查

| 项 | 结果 | 证据 |
|---|---|---|
| 真实八步闭环（CP-LOOP-001） | 两轮 PASS，30 项断言 | `artifacts/prerun-06/`、`artifacts/prerun-09/` |
| 失败输出（身份/requestId/txId/最终状态） | 两轮实测 | `artifacts/prerun-10/`（依赖不可达）、`artifacts/prerun-12/`（第8步 401，五个真实 txId） |
| A组最小对照（CP-DB-001） | 2 轮 PASS，持久库保留，六类证据 | `artifacts/prerun-08/CP-DB-001/<prefix>/db.sqlite`、`evidence.json` |
| 摘要交叉校验 | 我方 vs 链上 6/6；3号 已加实现级测试，引用我的 `hash.js` 与存档 | `artifacts/crosscheck/20261217/p9-loop-01.json`、`chaincode/test/crosscheck.test.cjs` |
| mock 预跑 | 9 项 PASS | `artifacts/prerun-05/` |

## 3. D6—8 全矩阵预跑（进行中）

矩阵执行器 `tests/scripts/run-matrix.js` 按组执行，每轮独立前缀、独立产物，失败保留。预跑结果只证明“当前环境可跑/不可跑”，不替代正式样本。

本批（接口/鉴权/篡改/幂等/发证/健康）已跑：`prerun-20`，9 项 **8 PASS、1 FAIL**，`formal=false`，基线 `eb73b99`，链码 `chainpermit 1.1/seq1`。

| 用例 | 结果 | 关键证据 |
|---|---|---|
| CP-API-001 同 ID 不同输入 | PASS | 同输入 `replayed:true`；改 quantity → 409；原对象未变 |
| CP-API-002 一 Plan 两 approvalId | PASS | 第二个 approvalId → 409，审批 404；只一个 permitId |
| CP-API-003 报价版本不存在 | PASS | 实际 404 `NOT_FOUND`；方案未保存 |
| CP-API-006 跨身份/跨任务 | PASS | agent 查 supervisor 的 operationId → 404 且无业务字段 |
| CP-AUTHZ-001 越权与无令牌 | PASS | 401/403 全中；发证前后 permit 均 404；订单仍 PendingSupplier |
| CP-TAMPER-001 改快照字段 | PASS | 改金额/供应商/数量均 409 `PLAN_MISMATCH`，planId 均 404 |
| CP-IDEM-001 同 requestId 改参数 | PASS | 409 两次；by-request 只有原 executionId；预算仍 190000 |
| CP-PERMIT-001 并发重复发证 | **FAIL** | 5 次并发 `200,202,202,202,202`，202 为 `COMMIT_TIMEOUT` 只带 `recovery.operationId`；顺序重试得同一 permitId 且 Active |
| CP-HEALTH-001 健康与 mock 标记 | PASS | 三服务 200 real；AI 503 但 `meta.mode=mock`、无 VALID |

**CP-PERMIT-001 的定性**：契约 A3 明确“已经或可能提交、结果待查”返回 202 + `recovery`，并发重复发证落在此分支属预期；用例要求的“一审批一凭证、重试同 ID、不被重置”在最终状态上已满足。失败的是我的附加断言“每次调用都直接返回 permitId”，**判定需修订**。修订前该条保持“待实跑”，不计通过。

调试批次 `prerun-26`—`prerun-29` 保留（含 CP-PERMIT-001 早期失败），最终证据以 `prerun-20` 为准。

第二批 `prerun-30`：**21 轮 21 PASS**，`formal=false`。

| 用例 | 轮次 | 关键事实 |
|---|---|---|
| CP-EVID-001 | 3 | `MATCH` → `MISMATCH` → `MISSING`；`expectedHash` 只来自链上 |
| CP-EVID-002 | 3 | 400 / 413 / 409；原登记摘要未覆盖 |
| CP-EVID-003 | 3 | 登记 `REGISTERED` 但核对 `MISSING / CONTENT_NOT_PROVIDED` |
| CP-REVOKE-001 | 3 | `PERMIT_REVOKED` / `GRANT_REVOKED`，无订单、预算 0 |
| CP-REVOKE-002 | 3 | 撤销已消费凭证 `409 INVALID_STATE`；订单保留、重试原号、预算 190000 |
| CP-CONC-001 | 3（各10请求） | `1×VALID + 9×409 COMMIT_INVALID(MVCC_READ_CONFLICT)`；预算 190000 |
| CP-BUDG-001 | 3（各3凭证） | 1 成功 + 2 MVCC；同 requestId 重试得 `BUDGET_EXCEEDED`；190000 ≤ 200000 |

两处与预期差异：证据登记实际路由为 `POST /orders/:orderId/evidence`（不是 `/api/v1/evidence`）；并发拒绝码为 MVCC 冲突而非 `PERMIT_CONSUMED`/202，需 1/4号 确认客户端应对口径（同 requestId 重试才得确定性结果）。

第三批 `prerun-40`：16 轮，4 项用例全部达标，3 个失败轮次保留。

| 用例 | 通过/总轮次 | 停机对象与时长 | 关键事实 |
|---|---|---|---|
| CP-RECOV-001 | 3/3 | 采购 3101，2.1—2.8s | 停机期审计 200；重启后原 requestId 重试 `replayed=true`、`originalTxId` 相同；凭证 Consumed、最终 Confirmed、预算 190000 |
| CP-RECOV-002 | 3/3 | 供应商 3102，2.4—2.7s | 中断回包 `NETWORK_ERROR`；重试同 txId、同 confirmationId；`confirmations=1 business=1 operations=1` |
| CP-OFFLINE-001 | 4/6 | `peer0.orgp`，3.6s / 47—49s | 离线期 OrgS/OrgA 均可查；采购写 503 无 txId、无业务对象；恢复后写 VALID |
| CP-QUORUM-001 | 3/3 | `peer0.orgs`，约 27s | 离线发证/撤销 503 无 VALID；无半成品；凭证全程 Active；恢复后撤销 VALID 转 Revoked |

**新增环境事实（需写进运维手册）**：peer 容器重启后约 20—25 秒内，双背书写入必失败（`failed to find any endorsing peers for org(s): OrgSMSP`），但 `/health` 已 200、单背书查询正常。`CP-OFFLINE-001` 两轮失败即此原因；脚本已加 25 秒收敛等待。

未做：`CP-OFFLINE-001` 的本地库篡改（需写服务 sqlite，超出授权）；`CP-QUORUM-001` 的 202/UNKNOWN 分支未构造（离线期在背书阶段即 503）。

第四批 `prerun-50`：9 轮。

| 用例 | 结果 | 关键事实 |
|---|---|---|
| CP-PERMIT-001（修订判定） | **3/3 PASS** | 并发 5 次 `1×200 + 4×202`；202 按 operationId 30 秒内均 VALID；5 条路径 permitId 一致；Active；顺序重试 `replayed=true` |
| CP-API-004 审批 UNKNOWN | **0/3 FAIL** | 停 orderer 10.2s，202 带 txId+operationId；Plan 未提前 Approved、无 permitId；但 operation 永久 UNKNOWN、Plan 永久 PendingApproval |
| CP-API-005 消费 UNKNOWN | **0/3 FAIL** | 同 requestId 重试仍 202、operationId 不变；`by-request` 永久 404、预算 0、无订单 |

**缺陷 AC-08（1号）**：UNKNOWN 不收敛。网关 endorse 后先绑定 txId 再广播，orderer 停机时广播 25—39ms 失败即记 UNKNOWN；`RecoveryCoordinator` 只回写 commitStatus、从不重播，服务也没有人工重发入口，同键 POST 永远返回同一 202。安全侧断言全部成立（不提前 Approved、不暴露 permitId、不换号、无第二单），但对象永久卡在"待查"。需 1号 二选一：广播失败按"确定未发送"返回 503，或提供对账/重发入口。

剩余：`CP-API-004/005`（待 AC-08 修复后复验）、AI 四组（等 6号 real 配置）。

### 3.1 新基线复跑（2026-12-20，`b642d55`）

1号 重写采购基线后，在真实三服务 + 链码 1.1/seq1 上复跑 32 轮：

| 批次 | 内容 | 结果 |
|---|---|---|
| `prerun-60` | 八步闭环 1 轮 | PASS（30 断言，consume `1a4c99f5`） |
| `prerun-61` | api/authz/tamper/idem/permit/health | 8 项 PASS；API-004/005 各 3 轮 FAIL；HEALTH 因 AI 未启动 `fetch failed` |
| `prerun-62` | permit/api 复跑 | PERMIT 3/3 PASS；API-004/005 各 3 轮 FAIL，文案与 `prerun-50` 逐字一致 |
| `prerun-63` | health 补跑（启动 AI mock） | PASS |

**结论（当时）**：无功能回归，闭环仍成立；AC-08 未修复——12/12 首答与重试均为 202 `COMMIT_TIMEOUT`，0 次 503；`not_submitted` 只覆盖 `tx_id IS NULL`，本场景 txId 在广播前已分配，故永不置位。

**AC-08 修复复验（2026-12-21，`e58761e`，冻结 `freeze-20261221-r1`）**：`prerun-70` 八步闭环 PASS（30 断言，consume `86e1bfd4`）；`prerun-71` 中 `CP-API-004/005` 各 3 轮全 PASS、API-001/002/003/006 回归通过。

- 首答仍为 202 `COMMIT_TIMEOUT` + `transaction.status=UNKNOWN`，但 orderer 恢复后**同一 operationId 在 18.4—28.5 秒内自动转 VALID**，客户端零重发
- 审批侧 Plan 变 `Approved`；消费侧原 requestId 重试 `200 replayed=true`、同 executionId/orderId、订单恰好 1、预算一次 190000、凭证 Consumed
- 修复机制：背书后落盘已签名交易信封，`reconcile` 对带 `rebroadcast` 的 UNKNOWN 重播**同一笔交易**；`prepared_transaction` 迁移 v6、只写一次
- 未覆盖：`operation=INVALID` 时 Plan 保持 `PendingApproval` 的分支未触发；旧 UNKNOWN 缺交易原文仍需人工核对

主链码仍 `1.1/seq1`，未升级、未清卷；本轮只停起 orderer 6 次（0.15—2.3 秒），三服务与 16 容器结束均正常。

### 3.2 覆盖盘点（29 条用例，2026-12-20）

| 类别 | 数量 | 用例 |
|---|---|---|
| 真实链上预跑通过 | 23 | LOOP、PERMIT、AUTHZ、TAMPER、IDEM、CONC、BUDG、REVOKE-001/002、RECOV-001/002、OFFLINE、EVID-001/002/003、API-001/002/003/004/005/006、HEALTH、QUORUM |
| 本地 A 组通过 | 1 | DB-001（`ready-local`，不属真实链） |
| 仅 mock 通过 | 4 | AI-001/002/003/004（3104 为 mock，且与 real 上下游不兼容） |
| 真实预跑失败（待修） | 0 | 无（AC-08 修复后 API-004/005 已通过） |
| 无任何预跑 | 1 | **GOV-001**（治理类，2号 有证据但我未实跑） |

未做的子项：`OFFLINE-001` 的"识别本地篡改"（需写服务 sqlite）、`EVID` 仅覆盖 `EXECUTION_LOG`（`QUOTE_SNAPSHOT`/`AGENT_TRACE` 未验）。

## 4. D9—10 正式实验无法启动的原因（需要谁改什么）

正式实验要求“冻结功能 + 固定基线上的真实样本”。以下每条都是当前客观阻塞，**不解决就无法开始正式轮次；强行开跑会产生与代码不对应、无法复算的证据**。

| # | 阻塞 | 事实依据 | 需要谁 | 解除判据 |
|---|---|---|---|---|
| 1 | **链码未冻结，线上版本落后于源码** | 线上 `chainpermit 1.1 / sequence 1`（`network/README.md:34`）；仓库链码源码已前进（`queries.ts` 空账本修复、新增 4 个测试，15 文件约 +870 行） | 2号（部署）+3/4号（提供构建产物） | 按升级流程部署新版本，给出 `deploy-info`（version/sequence/txId），三服务重启后 `/health` 200 |
| 2 | **空账本 `ListRecords` 缺陷未上线修复** | 源码已改为 `metadata?.bookmark ?? ''`，但线上仍抛 `TypeError`；空账本时采购/供应商/审计 real `/health` 一律 503 | 2号（升级链码） | 升级后在**空账本**上执行 `ListRecords(Order)` 返回 200 且 `items=[]`，三服务 health 200 |
| 3 | **AI 服务 real 模式不可用** | 3104 当前 `mode=mock`；`services/agent/src/dependencies.ts:66-79` 要求上下游 mode 相等，mock 与 real 采购/供应商并存时健康检查为 DOWN（现状 `/health` 503） | 6号 | 提供 real 启动方式与模型调用许可（是否允许真实 API、额度），或明确“AI 只做 mock 预跑、不计正式样本”并写入验收口径 |
| 4 | **正式批次的故障注入仍需时段与责任人** | 预跑已在授权下完成（`prerun-40`：停采购/供应商、停 `peer0.orgp`/`peer0.orgs`，均恢复）；但 `CP-API-004/005` 的 UNKNOWN 注入未做，且正式批次停 peer 需明确窗口与恢复责任人 | 2号 | 冻结期内指定可停 peer 的时段与恢复步骤；确认 UNKNOWN 注入方式（停 peer 制造 202 或断网关） |
| 5 | **供应商正式样本依赖 real OrgS** | mock 下 orders/confirm/evidence/operations 按设计 503（AC-04）；正式 32 轮供应商相关用例必须在 real 下跑 | 5号 | 提供 real 启动命令清单与健康判据（现有 `verification.md` 是记录，不是启动说明） |
| 6 | **并发用例缺服务端口径确认** | `CP-CONC-001`（10 轮 × 10 请求）、`CP-BUDG-001`（10 轮 × 3 凭证）依赖“并发下预算事务与幂等”的确定行为 | 1号（采购）、4号（链码） | 书面确认并发下的预期返回（既有结果 / `PERMIT_CONSUMED` / `BUDGET_EXCEEDED`），我据此定判定 |
| 7 | **正式期间不得重建网络** | 每轮新前缀、新业务ID，账本会持续积累；重建或清卷会切断证据链 | 2号 | 冰冻期声明：正式批次期间不重建网络、不清卷、不升级链码 |
| 8 | ~~UNKNOWN 无法收敛（AC-08）~~ **已于 2026-12-21 关闭** | 1号 修复后 `prerun-71` 复验：004/005 各 3 轮 PASS，首答 202 UNKNOWN，恢复后同一 operationId 18.4—28.5s 自动转 VALID（重播同一签名交易），Plan Approved、订单 1 个、预算一次 | 1号（已完成） | 旧 UNKNOWN 缺交易原文仍需人工核对；`operation=INVALID 时 Plan 保持 PendingApproval` 分支本轮未触发 |

补充事实（环境侧，不属阻塞但影响复现）：

- 重启 Docker 后首次调用链码可能报 `cannot connect to Docker endpoint`，重启该 peer 即恢复（`tests/README.md` §9.1）。
- 三服务 real 健康检查会校验证书摘要；本地用 `network/scripts/85-identity-map.mjs` 重生成后与线上身份一致，否则报 `CERT_DIGEST_MISMATCH`。该文件属 2号，本地生成不作为提交内容。

## 5. 局限

- 我只对自己的执行器与证据负责，不代写各模块单测，也不评价其内部实现。
- 预跑结果（`prerun-*`）永远 `formal=false`，不得计入成功率或写成“闭环已验收”。
- 未跑过的用例保持“待实跑”，不以推理代替证据；失败与 UNKNOWN 一律保留。
- 本报告在 D11—12 继续补充正式实验数据与彩排记录。
