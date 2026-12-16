# 接口一致性核对（handoff §10.2／§10.3）

核对人：9号 zzy。日期：2026-12-14（D2）。依据：[统一接口契约](../api-contract.md)（v1.0）、[开发对接与验收](../development-handoff.md) §10。
方法：**静态核对**——读各服务已注册的路由、错误码映射与样例文件，**未起服务**。因此本文件结论只覆盖“路径／方法／状态码／字段名／封套规则”，不覆盖真实运行行为；需要起服务才能确认的项在 §5 列出并标 `待验证`。

## 1. 覆盖总览

| 服务 | 契约端点数 | 已实现 | 预留但返回503 | mock可用 | 独立请求响应样例 |
|---|---|---|---|---|---|
| 采购 3101（1号） | 20（A4） | 5（tasks×2、plans×2、operations） | 15 | 是 | **无**（只有测试） |
| 供应商 3102（5号） | 8（A5） | 3（products、quotes、quotes/:id） | 5（需 real OrgS） | 部分 | **否**（`operation-examples.json` 不是请求响应样例） |
| 审计 3103（7号） | 3（A6） | 3 | 0 | 是 | 是（`test/day2-examples.json`，16 例） |
| AI 3104（6号） | 3（A7） | 3 | 0 | 是 | 是（`examples/http.json`，8 例；`tools.json` 另有三态） |

四个服务的 `/health`（A8）均已实现且形状符合契约。

## 2. 采购服务（1号）

已实现（`services/procurement/src/routes/inputs.ts`、`src/app.ts`）：

| 契约端点 | 实现位置 | 状态码/字段 | 结论 |
|---|---|---|---|
| POST /api/v1/tasks | inputs.ts:13-14 | 200 `{ok,data:Task}`，同ID同输入 `replayed` | 路径/方法一致；样例缺失，字段仅静态核 |
| GET /api/v1/tasks/:taskId | inputs.ts:35-36 | 200；不存在 404 | 一致（静态） |
| POST /api/v1/plans | inputs.ts:43-44 | 200；`planHash` 由服务端复算 | 一致（静态） |
| GET /api/v1/plans/:planId | inputs.ts:55-56 | 200；404 | 一致（静态） |
| GET /api/v1/operations/:operationId | app.ts:200-211 | 200，按 `canonicalIdentity` 归属过滤 | 一致（静态） |
| GET /health | app.ts:169-198 | 200；real 或库故障 503 `DEPENDENCY_UNAVAILABLE` | 一致（静态） |

预留 15 条（app.ts:217-242）：`grants`×3、`approvals`×4、`permits`×2、`executions`×3、`orders`×2、`evidence`×1。角色不符 → 403；角色正确 → `unavailable()` 抛 `DEPENDENCY_UNAVAILABLE`（errors.ts:42-46）→ 503，**没有伪造链上成功**。属“未实现”，不计通过。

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
| 金额为整数分、安全整数范围 | A组已强制；接口侧待起服务验证 | engine.js 校验 `budgetLimit`/`amount`；supplier 报价 190000 分 |
| 链下创建同ID同输入复用、异输入 409 | 通过（静态＋样例） | agent server.ts:114-119；http.json `conflict-id` |

## 6. 缺口与问题单

| 编号 | 责任人 | 性质 | 问题 | 影响 |
|---|---|---|---|---|
| AC-01 | 5号 | 交付形式不达标（非能力、非依赖） | `README.md:59` 以“接口样例见契约 C9 至 C11”为由不自交样例；实际 `test/operation-examples.json` 只有三条“预期结论”。C10 只给成功 200（`example_*` 交易号），缺 400/401/403/409/503 五类 | §10.1 六类覆盖不足；失败类可用 mock 标注自产（同 6号 `examples/http.json`），202/UNKNOWN 只能等 OrgS |
| AC-02 | 1号 | 未开工 | 采购无独立请求响应样例文件；§10.1 要求的成功/字段错误/无令牌/越权/重复/依赖不可用六类，以及 VALID/INVALID/UNKNOWN 封套示例，只有 README 描述与测试代码 | 同上；D5 前需补 |
| AC-03 | 1号 | 未开工 | 15 条链上路由目前统一 503（含 grants/approvals/permits/executions/orders/evidence） | 闭环不可进行，属已知阻塞，不计为偏差 |
| AC-04 | 5号 | 依赖未接通（需 OrgS） | mock 下 orders/confirm/evidence/operations 全部 503（`service` 仅 real 构造，server.ts:29） | 五类样例只能等 real OrgS，或改用单测作为等价证据并注明 |
| AC-05 | 全体 | 依赖未接通 | 四服务 real 模式均未验证（采购 real 健康检查即 503、供应商需 OrgS、审计需 OrgA、AI 需真实采购） | 报告与验收只能写“待联调” |

性质说明：**未开工**＝该模块尚无实现，属进度事实，不计为偏差；**依赖未接通**＝实现已存在但需要真实网络/OrgS/OrgA 才能产生有效结果；**交付形式不达标**＝与环境无关，只差把已有能力写成符合 §10.1 的样例。

## 6.1 实跑新增问题（2026-12-16 真实网络）

| 编号 | 责任人 | 性质 | 问题 | 证据与影响 |
|---|---|---|---|---|
| AC-06 | 3/4号（受影响：1/5/7号） | 链码缺陷 | `chainpermit.ListRecords` 在账本无该类记录（以及分页到末页、取回空页）时抛 `TypeError`，返回 `CP_ERROR:INTERNAL_ERROR`；三个服务的 real `/health` 都探测 `ListRecords(Order)`，空账本时一律 503 | 复现：向空账本查询 `{"transaction":"ListRecords","data":{"type":"Order","limit":1}}` → `INTERNAL_ERROR`；账本出现订单后同一调用 200，三服务 `/health` 自动转为 200。注意：单元测试 `authorization.test.cjs:75` 已覆盖空集合且通过，说明测试桩与真 peer 对 `metadata/bookmark` 的返回不一致，**单测绿不能证明真链可跑**。见 `artifacts/loop/20261216/manual-01/result.json` |
| AC-07 | 1号 | 文档/接口口径 | `quotes` 查询参数形态与我的调用不一致：`GET /api/v1/quotes?productId=keyboard` 返回 400 `INVALID_ARGUMENT`，而采购 real 的供应商适配器能成功取价；需明确该查询参数与版本参数 | 影响 6号 AI 的 `GetQuote` 工具与我的接口核对 |

其余：链路写路径（Grant/Approval/Permit/Execution/Order/Confirm）在本次实跑中全部 VALID，无接口偏差。

AC-01 的成因不是“不知道怎么写”：契约 C10 已给出 confirm 的完整 200 响应，5号也在 README 明确以 C9—C11 代替自交样例，并且坚持“不模拟交易成功”（README:3），这个不伪造的立场是对的。缺的是覆盖度——§10.1 要六类场景，C10 只覆盖成功一类，其余五类由各服务自己产出并标 `meta.mode="mock"`（6号 已示范）。

以上没有发现**路径或方法层面的偏差**：四服务路径前缀、资源名、`by-request` 优先路由、`permissions` 角色限制均与契约 A4—A7 一致。

## 7. 起服务复验（未执行，标待验证）

```bash
# 各服务 README 的 setup:dev 会生成本地 .env 与只读令牌；未执行，仅列出待验证命令
cd services/agent   && npm run setup:dev && npm start      # 3104
cd services/audit   && npm run setup:dev && npm start      # 3103
curl -s http://127.0.0.1:3104/health
curl -s -H "Authorization: Bearer $SUPERVISOR_TOKEN" -H 'content-type: application/json' \
     -d '{"runId":"ac-check-01","taskId":"ac-check-task"}' http://127.0.0.1:3104/api/v1/runs
```

复验通过后，本文件的“静态”结论升级为“实测”，并把实际状态码与字段回填到 §2—§4。
