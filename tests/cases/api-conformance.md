# 接口一致性核对（handoff §10.2／§10.3）

核对人：9号 zzy。初版 2026-12-14（D2），**2026-12-17 按基线 `c2caa9e` 更新**。依据：[统一接口契约](../api-contract.md)（v1.0）、[开发对接与验收](../development-handoff.md) §10。
方法：**静态核对 + 真实链路实测**。2026-12-16/17 起在真实 Fabric 上跑通八步闭环（`artifacts/prerun-06`、`artifacts/prerun-09`），采购 3101、供应商 3102、审计 3103 均为 `mode=real`；因此 §2 的“是否实现”不再只靠读码，写入类接口有 VALID 交易号可查。仍属静态的推断在表内标“（静态）”。

## 1. 覆盖总览

| 服务 | 契约端点数 | 已实现 | 预留但返回503 | mock可用 | 独立请求响应样例 |
|---|---|---|---|---|---|
| 采购 3101（1号） | 20（A4） | 20（含审批/发证/消费/订单/证据，已实测真实 VALID） | 0 | 是 | 是（`examples/http.json`，七类场景） |
| 供应商 3102（5号） | 8（A5） | 8（订单/确认/证据/操作查询需 real OrgS，5号已真链预跑） | 0（mock 下后 5 条仍 503） | 部分 | 否（`operation-examples.json` 不是请求响应样例） |
| 审计 3103（7号） | 3（A6） | 3 | 0 | 是 | 是（`test/day2-examples.json`，16 例） |
| AI 3104（6号） | 3（A7） | 3 | 0 | 是 | 是（`examples/http.json`，8 例；`tools.json` 另有三态） |

四个服务的 `/health`（A8）均已实现且形状符合契约。

## 2. 采购服务（1号）

20 条 A4 路由均已在 `src/app.ts` 与 `src/routes/{inputs,grants,authorization,executions,evidence}.ts` 注册；本版已不存在“预留但统一 503”的占位分支（旧版 §2 的 15 条 503 结论作废）。

| 契约端点 | 实现/实测 | 结论 |
|---|---|---|
| POST /tasks、GET /tasks/:taskId | `routes/inputs.ts`；实测 200，同ID同输入 `replayed` | 一致 |
| POST /plans、GET /plans/:planId | `routes/inputs.ts`；`planHash` 由服务端用共享实现复算 | 一致 |
| POST /grants、GET /grants/:grantId、POST /grants/:grantId/revoke | `routes/grants.ts`；实测 Grant `budgetUsed` 0→190000、`Active` | 一致 |
| POST /approvals、GET /approvals/:approvalId、POST /approvals/:approvalId/permit、POST /permits/:permitId/revoke | `routes/authorization.ts`；实测审批 VALID、两次发证同 `permitId` 且 `Active` | 一致 |
| POST /executions、GET /executions/by-request/:requestId、GET /executions/:executionId | `routes/executions.ts`；实测消费 VALID、订单 `PendingSupplier`、凭证 `Consumed`、重试同 `executionId` | 一致 |
| POST /orders/:orderId/confirm、GET /orders/:orderId、POST /orders/:orderId/evidence、GET /evidence/:evidenceId | `routes/evidence.ts` 等；实测确认 VALID、`supplierConfirmation` 含 `supplierIdentity`/`confirmTxId` | 一致 |
| GET /operations/:operationId | `app.ts`，按 `canonicalIdentity` 归属过滤 | 一致（静态） |
| GET /health | `app.ts`；real 实测 200，`fabric=UP` | 一致 |


## 3. 供应商服务（5号）

| 契约端点 | 实现位置 | 行为 | 结论 |
|---|---|---|---|
| GET /api/v1/products | server.ts:96-99 | 200 `{items:[{productId,name}]}` | 一致（静态） |
| GET /api/v1/quotes | server.ts:100-113 | `productId`+`quantity` 必填，数量须十进制正整数字符串，否则 400 | 一致（静态） |
| GET /api/v1/quotes/:quoteId | server.ts:114-121 | `version` 必填；不存在 404 | 一致（静态） |
| GET /api/v1/orders/:orderId | server.ts:129-131 | 非 supplier 身份 403；mock 下无 `service` → 503 | 路径/权限一致；**运行行为未验证** |
| POST /api/v1/orders/:orderId/confirm | server.ts:135-139 | 空对象严格校验，多余字段 400；mock 503 | 同上 |
| POST /api/v1/orders/:orderId/evidence | server.ts:141-144 | 上传解码后登记；mock 503 | 同上 |
| GET /api/v1/evidence/:evidenceId/content | server.ts:133 | mock 503 | 同上 |
| GET /api/v1/operations/:operationId | server.ts:132 | mock 503 | 同上 |

mock 模式 `service` 不构造（server.ts:29），因此后 5 条只能返回 503；这是“依赖未接通”，不是偏差。

## 4. 审计服务（7号）与 AI 服务（6号）

审计（`services/audit/src/server.ts`）：三端点全部实现，路径与契约 A6 逐字一致（verify 常量见 server.ts:6，orders 路由正则见 139）。样例 `test/day2-examples.json` 覆盖 health、order、registered、T01—T03、T04(404)、repeat、no-registration、different-order 等，状态码与 `result` 取值（REGISTERED/MISSING/MATCH/MISMATCH）符合 A6；`missing`、`source`、`history` 字段齐备。mock 下 Fabric 标 `NOT_CONFIGURED`，符合 A8 允许的 mock 例外。

AI（`services/agent/src/server.ts`）：`POST /api/v1/runs`（110）、`GET /api/v1/runs/:runId`、`GET .../traces`（130）、`/health`（103）全部实现。样例 `examples/http.json` 覆盖成功、字段错误 400、无令牌 401、越权 403、重放 200 `replayed`、冲突 409 `IDEMPOTENCY_CONFLICT`、依赖故障 503 `retryable:true`、traces 读取 200，封套与 `meta:{mode:"mock"}` 均符合 A3/A7。`tools.json` 提供 VALID/INVALID/UNKNOWN 三态静态样例（agent 不直接写链上，按 A7 只需解析）。

## 5. 横向规则

| 契约要求 | 核对结果 | 证据 |
|---|---|---|
| 统一 200，不使用 201 | 通过：四个服务源码无 201 | 全目录搜索无 `201` 字面量 |
| mock 响应必须带 `meta:{mode:"mock"}` | 通过 | app.ts:121、supplier/server.ts:52、audit/server.ts:101、agent/server.ts:12 |
| 错误响应含 `code/message/retryable`，不含堆栈与密钥 | 样例通过（4服务） | agent http.json 各失败例；procurement app.ts:156-163 |
| 错误码→状态码映射 | 通过（静态） | procurement errors.ts、agent contracts.ts:88 起 |
| `/health` 形状 `{service,mode,dependencies}`，关键依赖故障 503 | 通过（静态＋样例） | app.ts:176-197；agent server.ts:55-71；audit 样例 health |
| 金额为整数分、安全整数范围 | 通过：真实闭环中 `amount=190000`、`budgetUsed` 0→190000 均为整数分 | engine.js 校验；supplier 报价 190000 分；`prerun-09` 实测 |
| 链下创建同ID同输入复用、异输入 409 | 通过（静态＋样例） | agent server.ts:114-119；http.json `conflict-id` |

## 6. 缺口与问题单

| 编号 | 责任人 | 性质 | 问题 | 影响 |
|---|---|---|---|---|
| AC-01 | 5号 | **已关闭**（2026-12-19） | 5号 已交 [examples/http.json](../../services/supplier/examples/http.json)：health、报价 200/空/版本/404、400/401/403/503、确认 VALID、操作 VALID/403、重放、bad_base64、证据登记、409、INVALID、UNKNOWN(202) 均含，且全部标注 `mode:mock`，未伪造 VALID | 覆盖 §10.1 六类与三态封套；real 交易号仍以我实跑为准（见 `prerun-09`） |
| AC-02 | 1号 | **已关闭**（2026-12-17） | 采购已交 `services/procurement/examples/http.json`（293行），覆盖成功、字段错误 400、无令牌 401、越权 403、同输入重放、冲突 409、依赖不可用 503，以及 VALID/INVALID/UNKNOWN 封套；`test/examples.test.mjs` 校验样例覆盖与状态码 | 关闭依据为样例文件存在且由测试约束；真实交易号仍以我实跑为准 |
| AC-03 | 1号 | **已关闭**（2026-12-17） | A4 的 20 条路由均已实现，占位 503 分支已移除；我在真实 Fabric 上跑通审批→发证→消费→确认，均有 VALID 交易号 | 证据：`artifacts/prerun-09/CP-LOOP-001/p9-loop-01/` |
| AC-04 | 5号 | **部分解除**（2026-12-19） | real 侧已由5号完成确认、接单中断恢复与证据回读预跑；mock 下 orders/confirm/evidence/operations 仍 503，属设计（`service` 仅 real 构造，server.ts:29） | 5号证据：`services/supplier/test/verification.md`、`live-results.json`；**9号尚未独立复跑供应商 real 路由**，CP-RECOV-002 仍记“待实跑” |
| AC-05 | 全体 | **部分解除**（2026-12-17） | 采购/供应商/审计三服务 real 已实测：三服务 `/health` 均 `mode=real` 且依赖 UP；采购 real 完成八步闭环；审计从 OrgA 读到五类历史 | 仍待：AI 3104 real 的9号实跑（6号自称已用真实 DeepSeek 验证） |

性质说明：**未开工**＝该模块尚无实现，属进度事实，不计为偏差；**依赖未接通**＝实现已存在但需要真实网络/OrgS/OrgA 才能产生有效结果；**交付形式不达标**＝与环境无关，只差把已有能力写成符合 §10.1 的样例。

## 6.1 实跑新增问题（2026-12-16 首现，2026-12-17 复核）

| 编号 | 责任人 | 性质 | 问题 | 证据与影响 |
|---|---|---|---|---|
| AC-06 | 3/4号（受影响：1/5/7号） | **源码已修，待部署验证**（2026-12-19） | `chainpermit.ListRecords` 原先在账本无该类记录（以及分页到末页、取回空页）时抛 `TypeError`，返回 `CP_ERROR:INTERNAL_ERROR`；三个服务的 real `/health` 都探测 `ListRecords(Order)`，空账本时一律 503。2026-12-19 复核：`chaincode/src/queries.ts` 已改为 `metadata?.bookmark ?? ''`，并新增 `test/pagination.test.cjs` 等用例；**线上仍是 1.1/seq1，旧行为未变** | 复现：向空账本查询 `{"transaction":"ListRecords","data":{"type":"Order","limit":1}}` → `INTERNAL_ERROR`；账本出现订单后同一调用 200。注意：单元测试 `authorization.test.cjs:75` 已覆盖空集合且通过，说明测试桩与真 peer 对 `metadata/bookmark` 的返回不一致，**单测绿不能证明真链可跑**。证据：`artifacts/loop/20261216/manual-01/result.json`；**5号独立复现同一现象**。关闭条件：2号 升级链码后由9号实测空账本查询与三服务 health |
| AC-07 | 1号 | **已关闭：非缺陷，属我方调用错误** | 我曾用 `GET /api/v1/quotes?productId=keyboard` 得到 400，据此怀疑参数口径；重读契约 A5 明确 `productId`、`quantity` **均必填**，5号 README 同样要求，400 是正确行为 | 关闭；后续调用改为 `?productId=keyboard&quantity=10`（契约 C 节示例即此形态） |
| AC-08 | 1号（受影响：6号 UI、9号验收） | **未关闭**（2026-12-20 新基线复验仍复现） | 停 orderer 后提交审批/消费，服务返回 202 `COMMIT_TIMEOUT`（带 txId + operationId）；恢复后 `GET /operations/:id` 长期 `UNKNOWN`，Plan 永久 `PendingApproval`、消费无 Execution/Order、`by-request` 永久 404。同键重试永远返回同一 202 | 根因：网关 endorse 后先绑定 txId 再广播，广播失败被记为 UNKNOWN；`RecoveryCoordinator` 只回写 commitStatus、不重播，也无人工重发入口。2026-12-20 在 `b642d55` 新基线复跑 12 轮：**12/12 首答与重试均 202、0 次 503**，`not_submitted` 机制只在 `tx_id IS NULL` 时生效，本场景 txId 已分配故无效。证据 `artifacts/prerun-50/`、`prerun-61/`、`prerun-62/`。需 1号 二选一：广播失败按“确定未发送”返回 503，或提供对账/重发入口 |

其余：链路写路径（Grant/Approval/Permit/Execution/Order/Confirm）在 2026-12-16 手工轮与 2026-12-17 `p9-loop-01` 脚本轮中全部 VALID，无接口偏差。

补充：采购的摘要与确定性ID 自 `15441a6` 起改为引用 `shared/chainpermit.ts`（构建期复制到 `src/generated/`），与契约 B2—B7 同源；`test/shared.test.ts` 断言副本与 `shared/` 逐字节一致。这消除了“各服务各写一份摘要”的偏差风险，也使我的交叉校验可对三方（我方 / 共享 / 链上）比对。

AC-01 的成因不是“不知道怎么写”：契约 C10 已给出 confirm 的完整 200 响应，5号也在 README 明确以 C9—C11 代替自交样例，并且坚持“不模拟交易成功”（README:3），这个不伪造的立场是对的。缺的是覆盖度——§10.1 要六类场景，C10 只覆盖成功一类，其余五类由各服务自己产出并标 `meta.mode="mock"`（6号 已示范）。

以上没有发现**路径或方法层面的偏差**：四服务路径前缀、资源名、`by-request` 优先路由、`permissions` 角色限制均与契约 A4—A7 一致。

## 7. 起服务复验（部分已执行）

已执行（2026-12-16/17，真实 Fabric）：采购 3101、供应商 3102、审计 3103 以 `mode=real` 启动并逐个核对 `/health`；采购侧 20 条路由中的写路径由八步闭环实际调用；审计侧按订单号从 OrgA 读取历史。命令与结果见 [tests/README](../README.md) §2.3、§9.1。

```bash
# 采购（源码目录，real 必须先 build）
cd services/procurement && npm run build && npm start        # 3101
# 供应商
cd services/supplier && npm start                            # 3102
# 审计：real 用 serve，不能用 start（start 只打印 mock 样例）
cd services/audit && npm run serve                           # 3103
```

未执行：AI 3104 的 real 实跑（`POST /api/v1/runs` 走真实模型与真实采购/供应商）。该项完成前，§4 AI 行的“已实现”只按静态与 mock 计。

§2 的采购行为已由实跑回填；供应商只有 5号 的真链预跑记录、我尚未复跑，故 AC-04 保持开放。

### AC-08 本地修复进展（2026-12-20）

采购现已保存已签名原交易并按原交易号恢复，完整本地测试59项通过；实现细节与历史记录兼容限制见 services/procurement/HANDOFF.md 的 AC-08 修复说明。2026-12-20 真链复验：prerun-64 审批3/3、prerun-65 消费3/3通过，原交易最终VALID；消费1单、预算190000分。本次新交易恢复场景 AC-08 已关闭，历史失败不改写，旧 UNKNOWN 缺原交易原文仍需人工核对。prerun-64 消费3轮为重放封套脚本误判，修正并加强原Operation/txId校验后以新批次复跑。详见[收尾核验](../../docs/closeout-20261220.md)。原 UNKNOWN 不得换号绕过；NOT_FOUND/超时不作为确定未提交的证据。
