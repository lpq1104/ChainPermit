# 链证 ChainPermit 前端操作台（web/）

答辩版使用同源登录网关，运行方法见 [v2 基线、接口与运行](../docs/defense-v2.md)。下面的 v1 联调记录及真实 HTTP 替身脚本在冻结版本复查。当前前端用 `npm.cmd run build -- --mode v2` 构建。

**最新收尾结果：真实 AI＋三角色页面闭环已通过。** `closeout_20261220_03` 通过主管Task/Grant→真实AI方案→人工审批→显式发证→agent消费→供应商确认→OrgA五类历史；最后续验24项通过，预算190000分、供应商确认及本地接单各1条，刷新无新增POST。保留此前脚本失败并沿原Run/订单续验，未重复调用模型。formal=false，不计正式样本。[完整记录](../docs/closeout-20261220.md)。下方“未完成”为此前阶段结论。

2026-12-20 组长真实联调补充：Edge headless + CDP 已接四个真实后端，real模式与health通过，页面创建Task/Grant已在真链生效。AI阶段因截断、网关结束标记及最终20秒请求超时失败，尚未完成审批、发证、消费、供应商确认、OrgA审计的整条页面闭环。失败轮、截图和请求路径证据见 `artifacts/ai-ui-closeout/`，不计正式样本。当前结论及后续前提见[收尾核验](../docs/closeout-20261220.md)；下文“尚未联调”为此前交付记录。

8 号 qz · Vue 3 + Vite + TypeScript 三角色操作台。当前为 **D6–8 主流程 + 撤销本地交付**：主管页可完成“创建/查询 Task → 创建/查询 Grant → 启动/恢复 AI Run → 查看 Plan → 人工审批 → 显式发证 → 查询执行与订单”，并已接入 Grant 撤销与 Permit 撤销（确认目标、成功后回读、`202/UNKNOWN` 待查恢复、`INVALID` 校验码与回读 Active 后再次确认目标的人工重试）；供应商与审计页沿用已验收的查询/确认/核验流程。接口行为以[统一接口契约](../docs/api-contract.md) A1–A4、A7 为准，不自行改字段。真实 Fabric 与真实模型尚未联调。

## 安装与运行

在 `web/` 目录使用 Node.js 22 与 npm（Windows PowerShell 用 `npm.cmd`）：

```powershell
npm.cmd install
npm.cmd run dev      # 开发服务器，固定端口 5173，浏览器打开 http://localhost:5173
npm.cmd run build    # 类型检查（vue-tsc）+ 生产构建
npm.cmd run preview  # 预览构建产物
```

## 配置

复制 `.env.example` 为 `.env` 后按本机环境填写。`.env` 不提交 Git。

| 变量 | 说明 |
|---|---|
| `VITE_USE_MOCK` | 默认通过同源网关使用真实服务。设为 `true` 可运行离线前端样例。 |
| `VITE_AGENT_IDENTITY` | Grant 的 `agentIdentity`，必须使用 1 号提供的 agent `canonicalIdentity` 本地配置；不从 alias 推导。mock 未填写时默认 `mock:orgp-agent-01`，real 未填写时页面拒绝创建 Grant |

`.env.example` 只含占位值。Vite 开发代理转发 `/auth/` 与 `/gateway/`，正式部署时由同源反向代理转发这两个前缀。

## mock 模式行为

- 所有响应标注 `meta:{mode:"mock"}`，顶栏显示“mock 模式”徽标；Task 卡另有“默认值来自共享 fixture”标签；Grant 卡标注“mock 本地演示，无链上 VALID”。mock 写操作只返回业务对象，不返回 `transaction`，不伪造链上 `VALID`；业务状态与交易状态分开展示，交易栏显示“mock 本地结果（无链上交易，不代表 VALID）”。
- Grant（A4）：绑定当前已加载 Task，`grantId`、`taskId`、`budgetLimit` 沿用 Task；`agentIdentity` 只取 `VITE_AGENT_IDENTITY` 本地配置；`allowedSuppliers` 可编辑（默认 `supplier_01`），`allowedActions` 固定 `["CREATE_ORDER"]`，`policyVersion` 固定 `v1`。`POST /api/v1/grants` 创建，`GET /api/v1/grants/:grantId` 查询。mock 中同 `grantId` 同输入返回原 Grant（`replayed`），不同输入 409 `IDEMPOTENCY_CONFLICT`，Task 的 `grantId`/预算不一致返回 400。
- 人工审批与显式发证（A4）：Plan 加载后可填写或自动生成 `approvalId`。**“提交审批”只发 `POST /api/v1/approvals`；“显式发证”只发 `POST /api/v1/approvals/:approvalId/permit`**，两者各有按钮、请求与结果。审批成功只刷新 Plan 为 `Approved`，绝不触发发证；发证成功后才出现 Permit，并按原 `runId` 刷新 Run（仅 GET）。`GET /approvals/:approvalId` 与 `GET /approvals/:approvalId/permit` 为只读查询，后者 404 不会隐式发证。mock 审批/发证存 `localStorage`，仅用于演示。
- 发证后执行与订单（A4）：发证确认后刷新原 Run；Run 返回 `executionId` 时，主管页用主管会话调用 `GET /api/v1/executions/:executionId` 取得关联 `orderId`，自动带入订单输入框；再由“查询订单”调用 `GET /api/v1/orders/:orderId`。消费仍由 agent 服务完成，主管页不调用 `POST /executions`。mock 中 `mockAgent` 在主管显式发证后模拟消费并生成 `PendingSupplier` 订单，不产生链上交易；刷新后按保存的 `grantId`、`approvalId`、`executionId`、`orderId` 只读恢复。
- 采购写操作待查与恢复（A3）：Grant 创建、审批、发证发送前保存原业务编号与原参数到 `chainpermit.supervisor.session.v1` 的 `write`。收到 202 / `COMMIT_TIMEOUT` / `UNKNOWN` 时保留原 `operationId`、业务编号和参数，待查期间禁用创建 Grant、提交审批、显式发证并拦截重复写入；刷新只发 GET，用主管会话查询 `GET /api/v1/operations/:operationId`，核对 `operationId`、`resourceType`、`resourceId` 后回读业务对象（Grant/Approval/Permit）。Permit 的 Operation `resourceId` 为 `permitId`，回读后与 Permit 的 `permitId` 交叉核对，不一致时保留待查且不展示成功。同一审批存在发证待查时，由待查路径独占 Permit 结果；普通 Plan/Approval 恢复和只读凭证查询不得绕过 Operation 资源核对展示凭证。`VALID` 必须成功回读业务对象才清除待查并展示结果；`INVALID` 展示 `validationCode`，创建 Grant / 审批 / 发证类只有业务对象回读（200 或 404）完成后才开放人工“按原参数重试”或“放弃本次尝试”（撤销类见下条）；`UNKNOWN` / `PENDING` 继续等待，不自动重发。只有契约明确证明未生效的响应才解除待查：`400 INVALID_ARGUMENT`、`401 UNAUTHENTICATED`、`403 FORBIDDEN / IDENTITY_MISMATCH`、`404 NOT_FOUND`、`409` 业务冲突码及 `503 DEPENDENCY_UNAVAILABLE`，且这些响应不得带 `transaction` 字段；`409 COMMIT_INVALID` 仅在无交易字段或交易状态为 `INVALID` 时进入 INVALID 回读（`transaction: {}` 这类字段存在但状态缺失的响应仍保留待查）。任何其他带 `transaction` 字段的响应（含 `503 + INVALID`、`400 + 未知状态`、`409 + VALID`、空 `transaction`）以及不在契约内的响应保留原 `operationId` 与原参数，只允许只读核对，不自动重发；待查/未确认时交易栏只显示 `UNKNOWN`（保留 `txId` 追溯），不展示未经核实的 `VALID` 或验证码。发证开始时会使同一审批的在途普通 Permit 查询失效，响应落地前再次检查待查归属，晚到响应不得展示凭证或清除错误。agent 专属 Operation 仍通过 Run 状态追踪，不用主管会话代查。
- Grant / Permit 撤销（A4）：撤销按钮只绑定当前已加载的授权/凭证，目标编号不取自可编辑输入框；点击“撤销 Grant”/“撤销 Permit”先显示确认框并展示完整目标编号，取消不发请求，确认期间目标已切换或状态不再是 `Active` 则不提交。`POST /api/v1/grants/:grantId/revoke`、`POST /api/v1/permits/:permitId/revoke` 请求体均为 `{}`，成功后必须按原编号回读 `GET /api/v1/grants/:grantId` / `GET /api/v1/permits/:permitId`，回读成功才展示 `Revoked`；回读失败只提示继续查询，不提前改状态、不重发。`202/UNKNOWN` 沿用采购写操作待查记录保存原 `operationId`、动作、目标编号与 `{}`，刷新后按主管会话查询原 Operation，待查期间禁用撤销/创建 Grant/提交审批/显式发证；Permit 撤销待查时普通凭证查询也禁用，刷新恢复不得绕过 Operation 核对展示凭证。`INVALID` 展示 `validationCode`；撤销仅当本页按原编号回读成功且对象仍为 `Active` 时才开放人工“按原参数重试”，刷新恢复会先清除旧重试许可，必须在本页重新回读到 `Active` 后才重新开放。回读失败（如 503）时重试与放弃均暂不可用，需先回读成功；回读 404 或对象已 `Revoked`/`Consumed` 时不开放重试，只可放弃本次尝试。点击“按原参数重试”先弹出再次确认框，目标编号取自待查记录而非查询输入框；取消不发 POST、不清除待查记录，确认时再次核对原记录与重试资格后按原目标编号、原请求体提交一次。仅 `Active` 对象开放撤销，已撤销对象重复撤销由服务端返回原状态；`Consumed` Permit 撤销返回 `409 INVALID_STATE`，按明确未生效处理并展示错误。mock 中撤销只改本地演示数据，不伪造链上 `VALID`。
- Task（A4）：`POST /api/v1/tasks` 链下创建，`GET /api/v1/tasks/:taskId` 查询；表单字段与 `TaskInput` 一致（金额单位为分，`preference` 固定 `FASTEST_DELIVERY`），身份由服务端按会话绑定，前端不提交。mock 默认值取共享 fixture（`demo01_task` / `demo01_grant` / `keyboard` / 10 件 / 200000 分 / 3 天 / 24 个月）。同 `taskId` 同输入返回原 Task（`replayed`），不同输入返回 409 `IDEMPOTENCY_CONFLICT`；查询不存在的 Task 返回 404 `NOT_FOUND`。创建或查询成功后展示任务关键字段，并把 `taskId` 带入 Run 表单。
- Plan（A4）：Run 进入 `WaitingApproval` 且返回 `planId` 后，Run 卡出现“查看方案”入口，Run 表单下方同步预填 `planId`；也可手工输入 `planId` 查询。方案卡展示 `status`、选中报价与版本、`supplierId`、数量、单价、总额、交期、保修、`planHash`、说明与 `quoteRefs`。方案查询只读：不审批、不发证、不消费。Run 返回的 `planId` 变化时输入框跟随新 Run；用户手工改过的值不被轮询覆盖，上一条自动跟随的方案会从页面移除。“查看当前 Run 的方案”绑定发起时的 Run，切换后其晚到响应失效；手工按 ID 查询不受切换 Run 影响。
- 刷新后的 Task / Plan 自动恢复不占用按钮状态，也不覆盖用户随后发起的查询或已改的 Plan 输入：后发请求使慢响应过期。启动尝试未确认（结果待查或请求在途）时，“清除保存的 ID”按钮禁用并提示保留原编号：原 `runId` / `taskId` 是恢复的唯一依据，确认后再清除。确认后清除会停止后续轮询并使在途响应失效（已发送的 HTTP 请求无法取消），旧响应不再把 ID 写回本地。202 / `COMMIT_TIMEOUT` 返回的原 `operationId` 记在该次未确认尝试上：刷新后待查横幅仍显示原操作号并按原 `runId` 查询，同参数重试沿用原操作号，确认或明确丢弃后随尝试一起清除。横幅以未确认尝试为唯一状态来源，编号冲突等明确失败不会残留“结果待查”提示。该操作号只用于展示追溯，页面不使用主管会话代查 agent 专属 Operation。
- mock 的 Task / Plan 保存在 `localStorage`（`chainpermit.mock.procurement.v1`）；Run 进入等待审批时生成 mock Plan，`planId` 与 `planHash` 沿用 6 号服务的算法（B2.4 有序数组 SHA-256），但只是本地演示数据，不代表链上审批或发证。`demo01` 默认快照的 `planHash` 与共享 fixture 一致；改编号或数量会重算。
- 启动 Run：`Running` → 约 1.2 秒后推进为 `WaitingApproval`。状态推进按 `createdAt` 在查询时补算（不依赖页面定时器），`Running` 中刷新或恢复查询也能自动补上推进；页面在 `Running` 期间每 2 秒自动轮询状态与轨迹，轮询连续失败会提示“显示的可能是上次成功查询的结果”。
- 发送启动请求前即保存“未确认的启动尝试”（原 `runId` / `taskId`），并写回输入框：响应丢失或结果待查时按原 ID 恢复；存在未确认尝试时不得换号启动其他任务（页面会提示先“按保存的 ID 恢复”），重试 POST 也只能复用原 `runId` / `taskId`。此时表单主按钮为“按保存的 ID 恢复”（提交按钮，输入框回车同样只做**按原 ID 查询 GET**），“按原参数重试”（重发 POST）为次要按钮，须显式点击。结果未知（网络错误 / 202）保留尝试；仅当本次请求是该尝试的首次发送时，400（明确拒绝）或 503（确定未发送）丢弃尝试且不覆盖已确认记录；对更早的未知结果做同参数重试得到 400 / 503 不清除该尝试（重试失败不能证明首次未生效）；409 `IDEMPOTENCY_CONFLICT`（编号已绑定不同输入）无论第几次都丢弃本次尝试。
- 确认不依赖临时待查横幅：任何一次按 `runId` + `taskId` 成功取到该 Run（启动响应、待查横幅查询、刷新或离页后自动恢复）都会把匹配的尝试转为已确认记录并清除尝试；待查横幅只对本次尝试的 `runId` 查询。404 只表示“当前查询未查到”（可能尚未持久化），不清除未确认尝试，可稍后继续按原 ID 查询或按原参数重试。响应的 `runId` 与请求不一致时不采纳该响应：不更新页面、不加载轨迹、不确认尝试。
- `demo02_task`（任意 runId）触发 503 / `DEPENDENCY_UNAVAILABLE` 样例，页面显示错误横幅并保留原 ID。
- 同 `runId` 再次启动返回原 Run（`replayed`）；同 `runId` 不同 `taskId` 报 409 / `IDEMPOTENCY_CONFLICT`。
- `WaitingApproval` 时由主管在采购服务/页面完成人工审批与显式发证；审批成功不会自动发证，发证确认后刷新 Run 才会推进。mock 不再提供一次点击同时审批、发证、消费的模拟按钮；mock 的审批与发证均为本地演示，不代表链上结果。
- Task / Run / Plan / Grant / Approval / Execution / Order 的最近业务 ID 与未确认启动尝试、采购写操作待查记录保存在浏览器 `localStorage`（`chainpermit.supervisor.session.v1`；`chainpermit.mock.runs.v1`、`chainpermit.mock.procurement.v1` 保存 mock 数据），刷新后分别按原 ID 做 GET 恢复。点页面“清除保存的 ID”在存在未确认启动尝试或采购写操作待查时禁用；要重置 mock 演示数据（Task / Grant / Plan / Approval / Permit / Run / Execution / Order 快照），再删除两个 `chainpermit.mock.*` 键。
- real 模式下，若 AI 服务响应带 `meta.mode=mock`，主管页会提示“后端运行在 mock 模式”；`/health` 不携带令牌（契约 A1）。健康检查失败时明确显示不可达或 HTTP 状态；服务返回 503 关键依赖故障（A8 允许携带 `data`）时，展示服务返回的依赖明细并提示错误，不用本地样例冒充服务结果。

- 供应商（A5）：输入 `orderId` 后“查询订单”走 `GET /orders/:orderId`，展示业务状态（`PendingSupplier` / `Confirmed`）、金额（分）、`executionId` / `permitId`、交易字段与 `verification`（`sourceOrg:OrgS`、peer、核验时间），业务状态与交易状态分栏展示。“确认接单”只在 `PendingSupplier` 且输入框仍指向已核验订单时可用，走 `POST /orders/:orderId/confirm`，成功后显示 `confirmationId` 与确认交易；重复确认返回原记录并标注未重复写入。查询与确认在途时互相禁用，慢响应不覆盖后发查询。`orderId` 保存在 `chainpermit.supplier.session.v1`，刷新只做查询、不重复确认。确认请求发出前先落盘原 `orderId`（写入 `chainpermit.supplier.session.v1`），请求在途时刷新也能按原编号恢复且不重复确认；存在待查记录时确认按钮禁用、事件入口也拦截，查询其他订单不会丢掉待查记录。确认返回 202 / `COMMIT_TIMEOUT` 或连接中断时保留原 `orderId` 与原 `operationId`，横幅提示“确认结果待查”；点“查询确认结果”只用供应商会话 `GET /operations/:operationId`（无操作号时改查原订单），核对返回的 `operationId`、`resourceType` / `resourceId` 与原订单一致（`requestId` 是独立字段，不等于订单号，不作为归属依据），不一致时提示人工核对且不更新订单。`VALID` / `INVALID` 都必须成功回读原订单才更新页面：回读失败或 `VALID` 但业务仍待确认时保留原操作号；`INVALID` 且回读成功才清除并展示 `validationCode`；`UNKNOWN` / `PENDING` 只提示继续等待，**不自动重发确认**。供应商服务的响应在 API 边界核对（`assertOrderOf`）：返回的订单号必须等于请求的订单号、确认响应必须是 `Confirmed`、订单状态须在契约取值内，否则按 `RESPONSE_MISMATCH` 抛错，不交给页面也不解除待查。只有 `409 + COMMIT_INVALID` 或 `503 + DEPENDENCY_UNAVAILABLE`（且 `transaction.status` 不是 `UNKNOWN`/`VALID`）才按未生效处理；处理时先回读原订单，回读成功且仍为 `PendingSupplier` 才解除待查占位并重新开放确认，回读为 `Confirmed` 时只刷新并提示人工核对，回读失败则保留待查、不解锁。其余 4xx/5xx、无契约错误码的 503、状态码与错误码不匹配（如 `500 + COMMIT_INVALID`）、响应体不可解析或缺字段、`transaction.status=UNKNOWN` 都按结果未知保留原编号。mock 样例取契约 C10（`demo01_order` 为本地快捷编号），确认结果存 `chainpermit.mock.supplier.v1`，不代表链上 `ConfirmOrder` 已执行。
- 审计（A6）：输入 `orderId` 后“查询关联”走 `GET /audit/orders/:orderId`，展示订单、Grant / Approval / Permit / Execution 是否存在与状态、五类历史记录条数、`missing` 名单与 `source`（OrgA）；缺失项单独提示“不代表订单不存在”。“刷新证据清单”只刷新已加载关联的订单；切单会清空上一单的证据编号、内容与核验结果，复位核验忙碌状态，并让旧证据、旧核验响应与旧文件读取一起失效，晚到的结果不写回。文件核验走 `POST /audit/verify-evidence` 并绑定已加载订单：粘贴 base64 或选择本地文件，空串代表零字节文件，勾选“不提供文件”则省略 `contentBase64`，结果区分 `MATCH` / `MISMATCH` / `MISSING` 并显示 `expectedHash` / `actualHash` / `reason`。发送前做严格标准 base64 预检（`INVALID_ARGUMENT`），读文件期间核验按钮禁用，超过 5 MiB 的本地文件在读取前拒绝（`PAYLOAD_TOO_LARGE`）；`orderId` 保存在 `chainpermit.audit.session.v1`，刷新只做只读查询。mock 用 `demo01_order` 与 `demo01_order_missing` 覆盖关联齐全与缺关联两种情形。

## 复验步骤（mock）

1. 设置 `VITE_USE_MOCK=true` 后运行 `npm.cmd run dev`，打开 `http://localhost:5173/supervisor`，确认顶栏“mock 模式”和六个卡片：`1. 创建 / 查询 Task`、`2. 创建 / 查询 Grant`、`3. 启动 / 恢复 Run`、`4. 查看 Plan（方案）`、`5. 人工审批与显式发证`、`6. 查询执行与订单`。
2. 保持默认值（`demo01_task` / `demo01_grant` / `keyboard` / 10 件 / 200000 分 / 3 天 / 24 个月），点“创建 Task”：显示任务信息（含 `2000.00 元（200000 分）`），Grant 表单沿用 `demo01_task` / `demo01_grant` / 预算，`agentIdentity` 显示本地配置（mock 默认 `mock:orgp-agent-01`），Run 表单的 `taskId` 自动带入 `demo01_task`。
3. 点“创建 Grant”：显示 Grant 信息（`Active`、`2000.00 元（200000 分）`、`allowedSuppliers=supplier_01`、`policyVersion=v1`），交易栏明确显示“mock 本地结果（无链上交易，不代表 VALID）”。
4. 把 `taskId` 改成 `demo_unknown_task` 点“按 taskId 查询已有任务”：显示 `NOT_FOUND（HTTP 404）` 与“未查到该 Task”；改成 `bad id!` 再查：显示 `INVALID_ARGUMENT`。改回 `demo01_task` 可再次查询到任务。
5. Run 表单的 `runId` 可留空自动生成（或填 `run_ui_flow_01`），点“启动 Run”：状态从“运行中”自动轮询到“等待审批”，轨迹出现 SearchProducts / GetQuote / SubmitPlan，Run 返回 `planId`，Run 卡出现“查看方案”。
6. 点“查看方案”：方案卡显示 `PendingApproval`、`quote_C` @ `v1`、`supplier_01`、`1900.00 元（190000 分）`、`planHash` 与 4 条 `quoteRefs`。
7. 按 F5 刷新：按保存的原 `taskId` / `grantId` / `runId` / `planId` 恢复任务、Grant、Run（等待审批）与方案；恢复期间只发 GET，不重新启动 Run。
8. 手工把方案 `planId` 改成 `plan_missing_404` 点“查询方案”：显示 `NOT_FOUND（HTTP 404）` 与“未查到该方案”；改成 `bad plan!`：显示 `INVALID_ARGUMENT`。改回原 `planId` 可重新查询。
9. 把 Task 表单数量改为 11 再点“创建 Task”：同 `taskId` 不同输入返回 `IDEMPOTENCY_CONFLICT（HTTP 409）`。
10. 输入 `taskId=demo02_task`、新 `runId` 启动：显示 `DEPENDENCY_UNAVAILABLE` 错误并保留原 ID；用已有 `runId` + 不同 `taskId` 启动：显示 `IDEMPOTENCY_CONFLICT`。
11. 在“等待审批”时填写 `approvalId=appr_ui_flow_01` 点“提交审批”：只出现审批结果（`Approved`、`交易状态` 为 mock 本地结果），**不会出现 Permit 结果，Run 仍为等待审批**。随后单独点“显式发证”：出现凭证结果；mockAgent 模拟消费后 Run 刷新为“已完成”，页面自动用 `GET /executions/:executionId` 取得 `orderId` 并带入订单输入框。
12. 点“查询订单”：显示订单结果（`待供应商确认（PendingSupplier）`、`1900.00 元（190000 分）`、`尚未由供应商确认`），业务状态与交易状态分栏。再按 F5：按保存的原 `taskId` / `grantId` / `runId` / `planId` / `approvalId` / `executionId` / `orderId` 恢复全流程，零 `/api/v1` 请求。
11. 切到“供应商”，输入 `demo01_order` 点“查询订单”：显示“待供应商确认”、`1900.00 元（190000 分）`、`sourceOrg=OrgS`；把输入改成别的编号（不点查询）：确认按钮禁用并提示不一致，改回原编号后可继续；点“确认接单”：状态变“已确认接单”并显示 `confirmationId`（`c_` 开头）与确认交易。按 F5：按原 `orderId` 恢复、`confirmationId` 不变且不会重复确认。
12. 供应商页把 `orderId` 改成 `order_not_exist` 再查：显示 `NOT_FOUND（HTTP 404）`。
13. 切到“审计”，输入 `demo01_order` 点“查询关联”：Grant / Approval / Permit / Execution 均显示编号与状态，历史记录 5 类，证据清单 3 类（`EXECUTION_LOG` 已登记，另两类缺失）。
14. 在“文件核验”粘贴 `Y2hhaW5wZXJtaXQgZXZpZGVuY2UgZGVtbw==`（即 `chainpermit evidence demo`）点“核验文件”：结果为“摘要一致”；改成 `dGFtcGVyZWQgY29udGVudA==` 再核验：结果为“摘要不一致”；清空内容再核验：结果为“摘要不一致”（空串按零字节文件发送）；勾选“不提供文件”再核验：结果为“缺失”且原因为 `CONTENT_NOT_PROVIDED`；输入 `not base64!`：提示 `INVALID_ARGUMENT`；选择超过 5 MiB 的本地文件：提示 `PAYLOAD_TOO_LARGE` 且未读取。选择内容为 `chainpermit evidence demo` 的本地文件再核验：结果为“摘要一致”。
15. 审计页输入 `demo01_order_missing` 查询：提示“OrgA 未查到：Approval、history:Approval”，Approval 行显示“缺失”；按 F5 恢复原 `orderId` 的关联查询。
16. 主管页 Grant 撤销：加载 Active Grant 后点“撤销 Grant”，确认框显示完整 `grantId`；点“取消”状态不变；再次确认后显示 `Revoked`、撤销按钮禁用，刷新后仍为 `Revoked`。已撤销 Grant 不开放重复撤销。
17. 主管页 Permit 撤销：仅在凭证为 `Active` 时可点“撤销 Permit”，确认框显示完整 `permitId`；取消不变，确认后回读显示 `Revoked` 且按钮禁用。mock 中主管显式发证后 `mockAgent` 会模拟消费，页面显示 `Consumed` 且不开放撤销；验证 Active Permit 撤销时使用独立测试数据（在 `localStorage` 的 `chainpermit.mock.procurement.v1` 中准备 Active Permit 并“查询凭证（只读 GET）”，或按下方撤销专用测试步骤操作）。`Consumed` Permit 撤销会展示 `INVALID_STATE（HTTP 409）`。

> 待查（202/COMMIT_TIMEOUT）时的 GET 语义在 mock 中无法触发，用下方 real 模式 + HTTP 替身回归验证：待查时主操作和回车只发 GET，显式“按原参数重试”才重发 POST 且复用原参数。

## 浏览器回归（`test:ui`）

`npm.cmd run test:ui` 先用测试专用配置构建（`vue-tsc -b` + `vite build --config test/ui/vite.test.config.mjs`），再用 Edge headless（CDP）驱动真实页面：

- **隔离**：每次运行在临时目录下自建独享的 real/mock 产物目录与 `envDir`，Vite 只从该 `envDir` 读 `.env*`，因此不读取 `web/.env`、不覆盖 `web/dist`；正常结束或捕获到失败时清理临时目录（进程被强制终止时不保证）。构建前先剔除调用方 shell 继承的 `VITE_*`，只注入显式测试值；`envDir`/`outDir` 缺失或输出目录等于 `web/dist` 时构建直接失败，不回退固定目录；构建失败会记入汇总并让 `test:ui` 退出非零。自检会验证哨兵配置生效、real 产物含替身地址与占位令牌且不含采购默认地址、mock 产物不含前两者、`web/dist` 内容摘要未变。
- **静态服务**：只提供测试产物，请求路径与解析链接后的实际文件都须位于测试根内；自检用根外 fixture 验证越界路径与坏编码被拒绝，并确认根内资产与 SPA 回退可用。根内符号链接指向根外文件的子项在系统无创建权限时跳过，日志会标注。
- **real + HTTP 替身（202 待查）**：202 显示原 `operationId`；待查时真实 Enter 只发原 ID GET；刷新不重发启动 POST 并恢复横幅；原 Run 暂时 404 时保留尝试；恢复 200 后确认并清除。
- **real + HTTP 替身（边界）**：同参数重试沿用原操作号（重试 503、请求在途、响应丢失后刷新仍显示）；替身确认已收到并挂起重试请求后才刷新页面，并用替身收到的请求体核对与首次一致；409 丢弃本次尝试但保留上一条已确认 Run；同一待查操作返回不同 `operationId` 时保留首次记录并提示；已有操作号后重试断连，刷新后的业务请求只有原 Run GET；上一版本地记录自动并入尝试。
- **real + HTTP 替身（供应商 / 审计）**：服务端计数证明确认只发一次，刷新与恢复都不重发；三角色各配不同占位令牌，替身断言订单/确认/Operation 请求带供应商令牌、审计请求带审计令牌；输入指向其他订单时确认禁用；202 保留原 `operationId`、按供应商会话查询 Operation 后恢复；待查期间确认按钮禁用且点不出 POST，查询其他订单不丢待查记录；Operation `VALID` 但订单回读 503 时保留原操作号，回读成功后才清除；`VALID` 但业务仍待确认时保留；`INVALID` 展示 `validationCode` 后允许人工重新确认；恢复时核对返回的操作号、资源类型与 `resourceId`（省略 `resourceId` 时 `requestId` 不同不算冲突）；只有 `409 + COMMIT_INVALID` 或 503 `DEPENDENCY_UNAVAILABLE` 才按未生效处理，`500 + COMMIT_INVALID`、`409 COMMIT_INVALID + transaction VALID`、500、500+`UNKNOWN`、裸 503、缺 `data`、响应体不可解析、返回其他订单都保留待查；按未生效处理时先回读原订单，回读成功且仍待确认才清除占位并重新开放确认（不新增 POST），回读失败保留待查、不解锁；订单 GET 错返其他订单时（手工核对、刷新恢复、待查期间切单后刷新）都保留待查且不展示错单；操作状态不在契约取值内时保留待查；请求在途时刷新保留原订单号且不新增 POST；断连无操作号时按原订单号查询并保留记录（替身持续拒绝，因为浏览器会重试被中断的 POST）；`UNKNOWN` 刷新后仍保留原操作号且不自动重试；审计切单用可控挂起让旧核验与旧文件读取确实在切单之后才完成，验证不写回、核验按钮不卡死、新订单仍可核验；跨订单证据核验返回 404；空串按零字节发送、缺文件省略字段、非法 base64 预检拦截、超 5 MiB 文件不读取。
- **real + HTTP 替身（主管主流程）**：Task → Grant（`grantId`/预算沿用 Task，`agentIdentity` 为本地 canonicalIdentity 配置）→ Run → Plan → 审批（`POST /approvals`，不发证 POST）→ 显式发证（先 503 错误反馈，再显式点击成功）→ 发证确认后 GET 原 Run → 主管会话 GET `/executions/:executionId` 取得 orderId → GET `/orders/:orderId`；业务状态与交易状态分栏；刷新零新增 POST 并按原 ID 恢复；所有采购请求携带主管令牌。
- **real + HTTP 替身（主管采购待查与 INVALID）**：审批 202 保存原 operationId/业务编号/原参数；待查时提交审批与显式发证禁用；刷新零新增 POST，按主管会话 GET 原 Operation；`UNKNOWN` 保留待查；Operation `VALID` 后回读 Approval 才清待查并展示交易状态；`INVALID` 展示 `validationCode`，业务回读（404）完成前不允许重试，回读后人工“按原参数重试”复用原请求体并成功；400 明确拒绝清待查并展示错误；发证 Operation `VALID` 但 `resourceId` 与回读 Permit `permitId` 不一致时保留待查且不展示成功，刷新时 Plan 已带 `permitId` 也不得被普通 Permit 查询绕过，修正匹配后再次查询才清除；`500 + COMMIT_INVALID`、`409 COMMIT_INVALID + transaction VALID`、`409 COMMIT_INVALID + 空 transaction`、`503 DEPENDENCY_UNAVAILABLE + transaction INVALID`、`400 INVALID_ARGUMENT + 未知交易状态` 均不解除待查，待查交易栏显示 `UNKNOWN`，仍可按原 Operation 恢复；发证开始后挂起的普通 Permit GET 晚到不展示凭证、不清除待查、不新增 POST，恢复后查询按钮不卡死。
- **real + HTTP 替身（主管 Grant / Permit 撤销）**：确认框展示完整目标编号；取消不发撤销 POST；确认后 POST `{}` 带主管令牌，成功（200 VALID）后按原编号 GET 回读才展示 `Revoked`；200 但回读 503 时保留原 `operationId`、不提前展示 `Revoked`、不重发，恢复后按原 Operation 回读；202/UNKNOWN 保存原 `operationId`/目标编号/`{}`，刷新零新增 POST 并按主管会话查原 Operation，待查期间拦截撤销、创建 Grant、提交审批、发证及普通凭证查询；`VALID` 后回读清除待查；`INVALID` 展示 `validationCode`，回读 503 时不允许重试，回读 404 虽完成回读但明确不解锁重试，回读对象仍 Active 后才允许点击重试；点击“按原参数重试”只打开确认框（目标编号取自待查记录，不使用查询输入框），取消不发 POST 且保留待查，确认后仅新增一次 POST 并复用原请求体；刷新恢复旧待查记录时先清除旧重试许可，原 Operation 暂未查到时重试禁用且零新增 POST，本页重新回读原对象仍 Active 后才开放重试并仍需再次确认；回读发现已 Revoked 时禁用重试、可放弃本次尝试且不新增 POST；`Consumed` Permit 撤销返回 `409 INVALID_STATE`，不保留待查、不伪装 `Revoked`，刷新后凭证为 `Consumed` 且撤销按钮禁用。
- **mock**：Task → Grant → Run → 只读 Plan → 人工审批（不自动发证）→ 显式发证 → mockAgent 模拟消费 → 执行/订单查询；刷新按原 ID 恢复全流程，零 `/api/v1` 请求；mock 明确标记且不伪造链上 VALID。
- **mock（主管撤销）**：Grant / Permit 撤销确认框展示完整编号、取消不发请求、确认后回读展示 `Revoked` 并持久化、已撤销/已消费对象不开放撤销；Grant 404 `NOT_FOUND` 与 Consumed Permit `409 INVALID_STATE` 错误反馈不伪装成功；刷新后恢复已撤销/已消费状态。
- **mock（供应商 / 审计）**：供应商查询 → 切单时确认禁用 → 确认 → 刷新后 `confirmationId` 不变且不重复确认，未知订单 `NOT_FOUND`；审计关联齐全 / 缺失提示、证据三类、`MATCH` / `MISMATCH` / `MISSING`、零字节与缺文件区分、非法 base64、真实文件选择、超限文件、刷新恢复原 `orderId`。

前置：`web/` 已 `npm.cmd install`；本机有 Edge/Chrome（用 `EDGE_PATH` 覆盖默认路径）；端口 4180–4189、4197–4199、9333–9341 空闲。脚本只在本机起静态服务和 HTTP 替身，不连真实服务、不写 `.env`。

## 联调配置与操作单（D6–8 真实服务）

### 配置核对（`web/.env.example`）

`.env.example` 已包含四个独立服务地址、三角色会话令牌和 agent 身份配置，均为占位值；联调时复制为本地 `.env` 后按实际环境填写，不提交 Git：

| 配置项 | 默认/占位 | 联调需确认 |
|---|---|---|
| `VITE_USE_MOCK` | `true` | 真实联调改为 `false`，不调用前端 mock |
| `VITE_PROCUREMENT_BASE_URL` | `http://localhost:3101` | 1 号采购服务浏览器可达地址 |
| `VITE_SUPPLIER_BASE_URL` | `http://localhost:3102` | 5 号供应商服务浏览器可达地址 |
| `VITE_AUDIT_BASE_URL` | `http://localhost:3103` | 7 号审计服务浏览器可达地址 |
| `VITE_AGENT_BASE_URL` | `http://localhost:3104` | 6 号智能体服务浏览器可达地址 |
| `VITE_SUPERVISOR_TOKEN` / `VITE_SUPPLIER_TOKEN` / `VITE_AUDITOR_TOKEN` | 空占位 | 三角色各自有效测试会话，分别匹配 OrgP / OrgS / OrgA 权限；不得写入 Git |
| `VITE_AGENT_IDENTITY` | 空占位 | 1 号提供的 agent `canonicalIdentity`；不从 alias 推导；agent/模型凭据只留后端 |

联调前向组员拿齐以下信息，并记录到本机（不含真实令牌）：

- **四个服务地址**：协议、主机、端口均以浏览器能访问为准；跨机器部署不要写死 `localhost`。
- **CORS**：前端实际 Origin（如 `http://localhost:5173`）加入采购、供应商、审计、智能体的 `CORS_ALLOWED_ORIGINS`；确认放行 `Authorization`、`Content-Type` 与 `OPTIONS` 预检。
- **三角色会话**：supervisor、supplier、auditor 各自可用令牌及对应角色；采购 `AUTH_SESSIONS_JSON` 能识别主管会话。
- **样例编号**：已有可查询 `orderId`（优先准备一个 `PendingSupplier` 与一个已 `Confirmed` 的样例；已确认样例只做查询）、该订单在供应商/审计侧可用的查询编号；新闭环使用的 `taskId`、`grantId`、`runId`、`approvalId` 及预期 `planId`（由 1/6 号确认可用范围）；撤销专用的一组 Active Grant 与一组未消费 Active Permit。

### 操作单 A：已有订单（供应商核验 + 审计查询）

1. 浏览器打开前端，确认顶栏为 `real 模式`；如需先核对服务连通，查看各页健康状态（`/health` 不携带令牌）。
2. 切到“供应商”，输入组员提供的已有 `orderId`，点“查询订单”：确认展示金额（分）、业务状态（`PendingSupplier` / `Confirmed`）、`executionId` / `permitId`、交易字段与 `verification.sourceOrg=OrgS`。
3. 若该样例为 `PendingSupplier` 且组员确认允许写入，点“确认接单”：应显示 `confirmationId` 与确认交易，刷新后按原 `orderId` 恢复且不重复确认。若样例已 `Confirmed`，只核对展示，不点确认。
4. 切到“审计”，输入同一订单约定编号，点“查询关联”：核对 Grant / Approval / Permit / Execution / Order 是否齐全、历史记录条数、`missing` 名单与 `source.org=OrgA`；需要时刷新证据清单，并用约定内容核验 `MATCH` / `MISMATCH` / `MISSING`。留存脱敏后的订单号、确认交易、核验结果。

### 操作单 B：新编号完整闭环（主管 → 供应商 → 审计）

1. 主管页加载/创建组员提供的新 `taskId`（及对应 `grantId`），确认 `Task` 信息；点“创建 Grant”，核对 `agentIdentity` 为本地 `VITE_AGENT_IDENTITY`、`allowedSuppliers` 与 `policyVersion=v1`，记录返回的 Grant 状态与交易信息。
2. 在“启动 / 恢复 Run”输入新 `taskId` 与 `runId`，点“启动 Run”；等待进入 `WaitingApproval` 并返回 `planId`，点“查看方案”核对方案只读信息。
3. 在“人工审批与显式发证”填写 `approvalId`，点“提交审批”：确认只出现 Approval 结果且不会自动发证；随后单独点“显式发证”，等待凭证结果。
4. 发证确认后页面按原 `runId` 刷新 Run；待 Run 返回 `executionId` 后主管页自动带入并查询执行，再点“查询订单”，核对订单 `orderId`、金额与 `PendingSupplier`。记录 `taskId / grantId / runId / approvalId / permitId / executionId / orderId` 与交易 `txId`；遇到 `202/UNKNOWN` 按原 `operationId` 查询并回读，不换号重跑。
5. 切到“供应商”，输入该 `orderId` 查询并（如为 `PendingSupplier`）确认接单，记录 `confirmationId` 与确认交易。
6. 切到“审计”，输入该 `orderId` 查询关联与证据清单，核对五类历史、缺失项与 `source.org=OrgA`，按约定文件核验并记录结果。

### 操作单 C：撤销专用测试数据（独立于 A/B）

1. 准备独立于主流程的 Active Grant 与未消费 Active Permit（由 1 号提供或按约定新编号创建；不要撤销 A/B 正在使用的对象）。
2. **Grant 撤销**：主管页查询该 Grant，点“撤销 Grant”，核对确认框中的完整 `grantId`；先点“取消”确认无请求、状态不变；再点确认，成功后核对回读展示 `Revoked`、按钮禁用，并记录 `operationId` / `txId`。刷新后仍为 `Revoked`。遇到 `202/UNKNOWN` 保留原 `operationId`，刷新后点“查询原 Operation 并回读”，待查期间不重复点撤销；`INVALID` 时核对 `validationCode`，只有回读原对象仍为 `Active` 才会开放“按原参数重试”，点击后仍需在确认框中核对原目标再提交；回读 404 或已不可撤销时不要重试，可放弃本次尝试。
3. **Permit 撤销**：主管页加载该未消费 Active Permit（按审批查询或按 `permitId` 回读），点“撤销 Permit”，核对确认框中的完整 `permitId`；先取消再确认，成功后核对回读 `Revoked`、按钮禁用并记录操作号/交易号。若凭证已 `Consumed`，页面不开放撤销；服务端返回 `409 INVALID_STATE` 时页面展示错误、不保留待查、不伪装成功。
4. 两种撤销均单独留存脱敏证据（目标编号、原 `operationId`、`txId`、回读状态）；不要用 A/B 的主流程数据验证撤销。

## 本轮验证记录（2026-12-18，D6–8 主流程 + 撤销本地交付）

- 使用 Node v22.24.0 在 `web/` 执行 `npm.cmd run build`：`vue-tsc -b` 与 `vite build` 通过，退出码 0。
- 同 Node 22 执行 `npm.cmd run test:ui`：退出码 0，全部场景通过（隔离自检 + 9 个浏览器场景）：
  - real 模式 202 待查与刷新恢复：22/22；待查操作号/重试/冲突/响应丢失：32/32。
  - real 模式主管主流程（HTTP 替身）：33/33；主管采购待查与 INVALID（HTTP 替身）：66/66。
  - real 模式主管 Grant / Permit 撤销（HTTP 替身）：131/131。
  - real 模式供应商确认与审计核验：79/79。
  - mock 模式 Task → Grant → Run → Plan → 审批发证 → 执行订单：30/30；主管 Grant / Permit 撤销：37/37；mock 供应商/审计：30/30。
- 本轮修复：审批后的后台 Plan 刷新触发自动凭证查询时，若晚于手动凭证查询启动并递增 `permitSeq`，手动查询的 `finally` 不再满足序号条件导致 `permitBusy` 残留、查询按钮一直禁用；现改为最新一次凭证查询结束时清除忙碌状态，并在 mock 回归中覆盖该时序。
- 复审修正（2026-12-18）：撤销 `INVALID` 回读 404 不再解锁重试（仅回读原对象且仍为 `Active` 才开放）；点击“按原参数重试”改为先按待查记录弹出确认框（展示原目标编号，不使用查询输入框），取消不发 POST、不清待查，确认时再次校验原记录与重试资格后按原目标编号与原请求体提交一次。real 撤销回归由 99/99 增至 115/115，覆盖 Grant / Permit 的 404 不解锁、重试确认取消与确认单次 POST；其余场景计数不变。
- 复审补充（2026-12-18）：撤销重试许可改为正向证据（本页回读原对象仍为 `Active` 的 `retryAllowed=true`），刷新恢复先清除旧许可；按钮、确认与提交入口共用同一判断，旧记录恢复时原 Operation 暂不可核对不会解锁重试。补 Grant / Permit 旧记录刷新恢复回归：Operation 未查到时零新增 POST，本页回读 Active 后仍需确认再单次提交；README 区分回读失败（暂不可重试/放弃）与 404（可放弃）。real 撤销回归由 115/115 增至 131/131，其余场景计数不变。
- 本轮真实验收范围：仅 **HTTP 替身**（`web/test/ui/servers.mjs` 的主管替身，共享 state 同时监听采购/agent 端口）与前端 **mock**；未连接真实 Fabric，未运行真实模型。真实环境核对结果：本机 `3101–3104` `/health` 探测超时、Docker Desktop Linux 引擎未运行、四个服务及前端无本地 `.env`，因此未做真实服务只读核对与浏览器闭环。
- 下一项联调依赖：按上方“联调配置与操作单”拿齐四个服务地址、CORS、三角色会话、agent `canonicalIdentity` 与样例编号；就绪后先用 `VITE_USE_MOCK=false`、服务 `SERVICE_MODE=real`、智能体 `MODEL_MODE=mock` 跑操作单 A，再用新编号跑操作单 B，撤销用操作单 C 的独立测试数据，并记录 txId、最终订单状态、OrgS 确认与 OrgA 核验结果。

## 本轮验证记录（2026-12-23，v2 定向复验 · 第 1 轮：回归基线，不改业务代码、不写账本）

- 起点：分支 `feature/08-web-console`，HEAD `1c2ccca`（已合入 v2 基线 `325bb0c`），工作区干净。系统默认 `node` 为 v24.16.0；本轮全部命令使用本机便携版 Node v22.24.0（`%LOCALAPPDATA%\Temp\node22\node-v22.24.0-win-x64`，经 `scripts/use-node22.ps1 -NodeDirectory ...` 前置到 PATH，未改系统安装），npm 10.9.9。仅用 v22.24.0 的结果计作 Node 22 验收。
- 网关归档与会话测试：`node --test services/gateway/archive.test.mjs services/gateway/server.test.mjs`（Node v22.24.0）退出码 0，3/3 通过（归档重试/原件校验、供应商邀请与身份、邀请与会话权限）。
- Web 锁定安装：`npm.cmd --prefix web ci --offline`（Node v22.24.0）退出码 1，`ENOTCACHED`（`lucide-vue-next-0.468.0.tgz` 等不在本机 npm 缓存）；改用 `npm.cmd --prefix web ci --prefer-offline` 退出码 0，按 `package-lock.json` 完成安装（有 5 项 npm audit 提示：4 moderate、1 critical，未处理）。
- v2 构建：`npm.cmd --prefix web run build -- --mode v2`（Node v22.24.0）退出码 0，`vue-tsc -b` 与 `vite build` 通过，产物写入 `web/dist`（已忽略，不入库）。
- 旧 `test:ui`（`web/test/ui/run-all.mjs`）对 v2 的适用范围：脚本是 v1 冻结版回归，面向独立角色令牌与四服务地址，不含同源登录网关 `/auth/*`、`X-ChainPermit-Session`、邀请注册和退出换号；real 场景只连 `web/test/ui/servers.mjs` 的 HTTP 替身（端口 4197–4199），mock 场景验证本地演示流程，均不连接真实 v2 服务。v2 可复用的是 `node web/test/ui/product-catalog.mjs`（临时库保存需求，不授权、不写链）和 `node web/test/ui/order-inbox.mjs`（真实只读组织查询，不提交订单），本轮未运行，留待真实闭环轮次。
- 本轮未运行 `tests/rfq.mjs`、真实服务与浏览器闭环，未写入账本或业务数据库；旧冻结版 176 轮统计沿用原归档。

## 本轮验证记录（2026-12-23，v2 定向复验 · 第 2 轮：登录与会话隔离，不写账本）

- 聚焦用例：新增 `web/test/ui/session-isolation.mjs`（Node v22.24.0，Edge headless + CDP）。临时内存网关库 + 三个临时邀请账号 + Vite v2 页面，业务接口由脚本内 HTTP 替身应答，不连接真实服务、不写账本或业务数据库。覆盖 45 项：未登录访问 `/supervisor`、`/supplier`、`/audit`、`/supplier?view=confirmed` 引导登录且不渲染业务菜单；三个独立浏览器配置（清空存储与 Cookie 后）逐个登录，核对主管（工作台/采购申请/待我审批/订单跟踪）、供应商（商品报价/询价大厅/待确认订单/已确认订单）、审计员（订单追溯/材料核验）的菜单、工作台首屏、身份与打开他人地址回到本角色；同一配置主管退出后供应商登录；返回旧主管页；旧标签页换号后请求 401 并重载；挂起的主管请求在换号为审计员后才放行；网关账号记录按账号隔离；重新登录按原编号恢复；刷新保持当前账号与未登录停留登录页。
- 修复前复现（HEAD `5ed8259` 源码在临时目录跑同一用例）：45 项中 1 项失败——退出换号后 `localStorage` 残留上一账号写入的演示数据键（`chainpermit.leak_canary`），44/45。另逐项回退核对：把 `api/session.ts` 换回 `HEAD` 版本后为 45/45，说明会话代际与退出清理由该文件承担、其余页面改动不单独构成回归断言（待查横幅与离页过期属防御性加固，不改变正常流程）。修复后 45/45 通过，退出码 0。
- 修复内容（仅 `web/src/`）：`api/session.ts` 增加会话代际 `sessionEpoch()`/`invalidateSession()`，退出、换号、跨标签页会话变更时递增并清空内存账号与记录，退出时清除本 origin 的 `localStorage`（仅保留会话变更信号）；`writeContext` 在代际或账号变化后丢弃旧页面写入；`api/http.ts` 在发送前与响应落地前核对代际，过期响应按 `SESSION_CHANGED` 拒绝；`App.vue` 已登录访问非本角色地址先回 `/` 登录页并带 `from`；`SupervisorView.vue`、`Dashboard.vue` 离页时使在途请求过期；`SupplierView.vue`、`OrderInbox.vue` 待查恢复先按原 `operationId` 核对、只读回读原订单，详情页不重复显示“查询原结果”横幅。
- 回归：`npm.cmd --prefix web run build -- --mode v2`（Node v22.24.0）退出码 0；`node --test services/gateway/archive.test.mjs services/gateway/server.test.mjs` 退出码 0，3/3 通过。
- 未运行：`product-catalog.mjs`、`order-inbox.mjs`（依赖 `services/gateway/.env.v2`、`services/procurement/.env.v2`，本机未配置，留待真实闭环轮次）；真实服务与真实链写入本轮未做。旧冻结版 176 轮统计沿用原归档。

## 答辩版 v2 定向复验（第 3 轮及后续）

本地分支为 `feature/08-web-console`，登录隔离修复提交为 `4c7315a`。以下通过项使用 Node v22.24.0。Edge 用例使用临时浏览器配置、临时账号和本机隔离服务。脱敏日志位于 `%LOCALAPPDATA%\ChainPermit\v2-regression-08\`。

| 命令 | 退出码 | 实测范围 |
| --- | ---: | --- |
| `node web/test/ui/session-isolation.mjs` | 0 | 70/70。独立配置核对三角色与未登录跳转，同配置换号后返回旧主管详情历史项。同账号在首条写入挂起时切页，后续写入仍落盘，刷新只按账号记录回读原申请。第 11、12 步的页面刷新请求分别收到上游 200 和 202，网关在退出后拒绝回包，两账号记录与当前工作台均未受影响。供应商待查使用账号中的原操作号。 |
| `node --test services/gateway/archive.test.mjs services/gateway/server.test.mjs` | 0 | 3/3。邀请席位、会话和角色权限，以及登记待查、回执丢失、审计原件校验和改动内容。 |
| `npm.cmd --prefix web ci` | 0 | 按锁文件安装。npm 报告 5 项依赖审计告警，本轮未改依赖。 |
| `npm.cmd --prefix web run build -- --mode v2` | 0 | 类型检查和 v2 生产构建。 |
| `git diff --check HEAD` | 0 | 登录隔离差异检查。 |
| `npm.cmd --prefix services/procurement run build`、`npm.cmd --prefix services/supplier run build`、`npm.cmd --prefix services/agent run build` | 各 0 | 构建本地服务测试产物。 |
| `node tests/rfq.mjs` | 0 | 01/02 分别报价，供应商视图隔离，03 非受邀拒绝。模型替身筛选报价，更新报价后旧推荐版本不能选用，改选须填理由，方案保留所选报价版本。 |
| `node --test services/agent/dist/test/agent.test.js` | 0 | 16/16。无合格候选时不提交方案或订单，待审批时零消费请求，重启按原编号恢复且只消费一次，并生成三类归档任务。 |
| 在 `services/procurement` 内运行 `node --test dist/test/authorization.test.js dist/test/executions.test.js dist/test/evidence.test.js` | 0 | 13/13。审批后单独显式签发，签发前查询凭证为 404，按原编号恢复审批和签发，消费与证据登记幂等。链路由采购服务夹具提供。 |
| `node web/test/ui/product-catalog.mjs` | 0 | 临时采购库、供应商目录及需求分析替身。自定义报价、辅助填写需求、保存刷新、修改删除草稿和 390 px 布局。 |
| `node web/test/ui/archive-v2.mjs` | 0 | v2 界面使用本地网关与替身。01 接单遇 202，刷新后按原操作号从 UNKNOWN 查到 VALID，仅一次确认提交。审计追溯同一模拟订单的五个交易环节，复读归档等待状态，下载并逐字节核对三类材料，核验未提供文件、原件和改动副本。 |
| `npm.cmd --prefix web run test:ui` | 1 | 旧入口的构建完成，哨兵和旧注入值断言、旧页面挂载断言失败。这些场景仍依赖旧版页面与接入方式，本次按上面的 v2 专用入口取证。 |

第 3 轮初跑在第 11 步等待刷新请求超时，随后手动终止未退出的脚本进程，终端退出 1。第一次复跑的 200/202 已通过，仅刷新恢复断言失败（69/70、退出 1），改为核对刷新后应用实际发出的原编号 GET。追加采购测试第一次从仓库根目录运行时相对夹具路径错误（退出 1），切换到该服务目录复跑通过。目录用例迭代期间先遇到模拟账本无法查询草稿的 Grant，再遇到 Fastify 启动后追加 hook 被拒绝，均以退出 1 留档，最终用隔离 HTTP 夹具返回草稿应有的 404。归档首次模拟响应遗漏 `CONTENT_NOT_PROVIDED`，补齐后用例通过。

| 供应商席位 | 本地隔离覆盖 | 真实覆盖 |
| --- | --- | --- |
| `supplier_01` | 受邀报价、订单查询、确认及原操作号恢复。 | 未验证。 |
| `supplier_02` | 受邀报价、报价修订与可见性。订单查询和确认未运行。 | 未验证。 |
| `supplier_03` | 非受邀时列表不可见且提交被拒绝。受邀提交、订单查询和确认未运行。 | 未验证。 |

真实只读预检发现 3100–3104 均不可达，Docker Linux 引擎未启动，工作区缺少六份本机 `.env.v2` 和 `network/organizations/`。未运行依赖这些条件的 `node web/test/ui/order-inbox.mjs` 和 `node tests/multi-supplier.mjs`。真实模型、组织身份和获准写入的开发环境尚未确认。恢复现有开发网络及配置后，先完成服务健康、模型、主管、智能体、OrgA 和三个 OrgS 席位核对，再用专用编号执行一笔采购并留存链上结果。真实写入与新订单彩排证据均待联调。主管浏览器完整询价、改选、审批和签发的连贯点击仍待复验，表中的业务结果来自隔离服务测试。

## 历史验证记录（2026-12-16，D3–5）

- `cd web; npm.cmd run build`：vue-tsc 类型检查与 vite 构建通过（Node v24.16.0、npm 11.13.0）。
- 前端 mock + Edge headless/CDP：18/18 断言通过。覆盖三段流程与 mock 徽标、fixture 默认值、创建 Task 与 `taskId` 带入、查询不存在/非法 Task、Run 到 `WaitingApproval` 并返回 `planId`、查看方案（报价/金额/状态/4 条 `quoteRefs`）、长 ID `break-all`、刷新恢复 Task+Run+Plan、`IDEMPOTENCY_CONFLICT`、不存在/非法 Plan、mock 模式零 `/api/v1` 请求、无 JS 异常。
- 服务 mock 配置 + real 模式页面：19/19 断言通过。启动方式（临时端口/临时 SQLite/随机令牌，不写本地 `.env`）：
  - 采购：`SERVICE_MODE=mock`、`MOCK_READ_MODEL_PATH=services/procurement/fixtures/plan-read-model.example.json`、`DEFAULT_AGENT_ALIAS=orgp-agent-01`、`AUTH_SESSIONS_JSON` 含主管与 agent（`mock:` 身份）。
  - 供应商：`SERVICE_MODE=mock` + 三个随机令牌。
  - AI：`SERVICE_MODE=mock`、`MODEL_MODE=mock`、`POLL_INTERVAL_MS=300`，指向上述采购/供应商地址，不调用 DeepSeek。
  - 页面：`VITE_USE_MOCK=false`，`VITE_PROCUREMENT_BASE_URL` / `VITE_AGENT_BASE_URL` / `VITE_SUPERVISOR_TOKEN` 指向上述实例。
  - 结果：页面创建 Task（POST 200）→ 启动 Run（POST 200）→ 等待审批 → 查看方案（GET `/plans/:planId`，`PendingApproval`、`quote_C`、190000 分、`planHash` 与 fixture `da255b…` 一致）→ 刷新后按原 ID 恢复；整个页面流程（含刷新）只发送 1 次 `POST /api/v1/runs`。直接 HTTP 复验：Task 重放 `replayed`、不同输入 409、未知 Task/Plan 404、Run 重放 `replayed`、轨迹含 SearchProducts / GetQuote / SubmitPlan。
- real 模式 + HTTP 替身（202 待查与恢复竞态回归）：23/23 断言通过。启动得到 202 后显示 `operationId`；待查期间“清除保存的 ID”禁用且原尝试保留，确认后恢复可用；**CDP 真实 Enter 键事件**只发 GET（POST 仍为 1 次）；点“按原参数重试”才发第 2 次 POST，两次请求体完全一致；替身恢复 200 后按原 ID GET 确认并清除待查横幅；方案查询只发 GET；刷新恢复不重发启动请求。慢速恢复（替身延迟 1.2–1.5 秒）下：手工查询 `task_fast` 不被 `task_slow` 恢复覆盖，本地保存 `task_fast`；清除保存的 ID 后，在途 Task 恢复不写回本地也不重新展示；手工查询 `plan_fast` 不被 `plan_slow` 恢复覆盖；自动恢复不覆盖用户已改的 Plan 输入；旧 Run 的“查看方案”在途时切到 `run_b`，晚到响应不改写 `plan_b`，旧方案从页面移除，新方案仍只读展示；与当前 Run 方案同编号的**独立按 ID 查询**不因切换 Run 被丢弃。另用替身扣住响应（不放行）验证：同一 `planId` 下切换 Run，关联查询的晚到响应仍被忽略；同一 `planId` 下的独立查询在切换 Run 后仍被采纳；启动 POST 仍在途时清除按钮同样禁用、原尝试保留，响应确认后恢复可用；全程无 JS 异常。
- 复审修复项：Task / Plan 请求加序号，慢速自动恢复不再覆盖后发查询；自动恢复不占 busy、不回填用户正在编辑的 Task / Plan 输入；清除保存的 ID 时使在途 Task / Plan / Run 响应与轮询过期，并重置 pending/错误状态；Run 返回的 `planId` 变化时输入框跟随新 Run，用户手工值不被覆盖，旧自动方案被移除；“查看当前 Run 的方案”以发起时的 `(runId, planId)` 归属，Run 或方案目标变化后仅该关联查询失效，独立按 ID 查询保留；未确认尝试（待查或请求在途）期间禁用“清除保存的 ID”。修复后重跑上述三套回归与构建，结果不变。
- 环境备注：本机 mock 回归首次运行遇到一次开发服务器启动竞态（页面骨架未挂载，0/3），重跑为 18/18；真实服务 mock 回归 19/19、待查竞态 23/23 均一次通过。
- 服务端环境说明：本机系统安装仍为 Node v24.16.0；采购与审计声明 `node >=22.13.0`，供应商与 AI 服务声明 `>=22.13 <23`，团队联调统一按 Node 22。合并 `main` 后复验改用临时便携版 Node v22.24.0（未改系统安装）：采购 55 项（51 + 4）、供应商 17 项、智能体 14 项测试全部通过；采购需先 `npm.cmd ci` 补装缺失的 Fabric SDK 依赖（`@grpc/grpc-js`、`@hyperledger/fabric-gateway`、`@fidm/x509`）。
- 契约核对：A3/A4/A7 的路径、封套、Task/Plan 字段与当前实现一致，未发现需 1 号裁决的冲突。Task 响应不含所属主管/agent 字段（A4 由会话绑定），页面不展示身份；Plan 只能在 agent 提交后按 `planId` 查询，页面不构造 `planId`。
- 合并 `main` 后复验（2026-12-16，Node v24.16.0）：`npm.cmd run test:ui` 通过（含 real/mock 两种测试构建与 7 项隔离自检）。real 202 待查场景 22/22：202 显示原 `operationId`、待查时真实 Enter 只发原 ID GET、刷新不重发启动 POST 且恢复待查横幅与原操作号、原 Run 暂时 404 时保留尝试、恢复 200 后确认并清除。real 边界场景 32/32：同参数重试沿用原操作号（重试 503、请求在途、响应丢失后刷新仍显示，POST 计数不变）、在途重试请求体与首次一致、409 丢弃本次尝试但保留已确认 Run、同一待查操作返回不同 `operationId` 时保留首次记录并提示、已有操作号后重试断连后刷新只查原 Run 且不代查 agent Operation、上一版本地记录自动并入。mock 场景 17/17：Task → Run → 只读 Plan、刷新按原 ID 恢复、零 `/api/v1` 请求。测试构建使用每次运行独享的临时 `envDir` / `outDir`，运行结束清理，不读取 `web/.env`、不覆盖 `web/dist`；真实 Fabric 与真实模型仍未联调。
- 供应商与审计 mock 验收（2026-12-16）：`test:ui` 场景 4 通过 30/30。供应商：查询展示业务状态、金额与 OrgS 来源；输入指向其他订单时确认禁用、改回原编号后恢复可用；确认生成 `confirmationId`；刷新按原 ID 恢复且 `confirmationId` 不变、无“确认成功”横幅；未知订单 `NOT_FOUND`。审计：关联四类对象与五类历史、缺失关联单独提示、证据三类、`MATCH` / `MISMATCH` / `MISSING`、空串按零字节核验、非法 base64 预检、真实文件选择核验、超 5 MiB 文件不读取、刷新恢复原 `orderId`、未知订单 `NOT_FOUND`。
- 供应商与审计 real 替身验收（2026-12-16）：`test:ui` 场景 5 通过 79/79。确认由替身服务端计数：首次确认 1 次 POST、刷新后仍为 1 次；三角色各用不同占位令牌，替身核对确认 POST、订单与 Operation GET 带的是供应商令牌，审计 GET 带的是审计令牌；输入回切到已确认旧单时确认禁用且不产生 POST；待查期间确认按钮禁用、点击不产生 POST，查询其他订单不丢待查记录；202 显示原 `operationId`，点“查询确认结果”只用供应商会话 GET `/operations/:operationId`；Operation `VALID` 但订单回读 503 时保留原操作号，回读成功后才清除；`VALID` 但业务仍待确认时保留原操作号；`INVALID` 回读成功后清除并展示 `MVLS_INVALID`，随后允许人工重新确认；返回的操作号、`resourceType`、`resourceId` 与待查订单不一致时保留待查且不更新订单，`requestId` 不同不算冲突；503 `DEPENDENCY_UNAVAILABLE` 才清除待查占位，500、500+`UNKNOWN`、无契约错误码的 503、缺 `data`、响应体不可解析、确认返回其他订单都按结果未知保留；只有 `409 + COMMIT_INVALID` 或 503 `DEPENDENCY_UNAVAILABLE` 才清除，`500 + COMMIT_INVALID` 与 `COMMIT_INVALID + transaction VALID` 都保留；订单 GET 错返其他订单时，手工核对、刷新恢复与待查期间切单后刷新都保留待查且不展示错单；操作状态不在契约取值内时保留待查；请求在途时刷新保留原订单号且不新增 POST；断连无操作号时按原订单号查询并保留记录，且恢复点击不新增 POST（替身持续拒绝，因为浏览器会重试被中断的 POST）；202 `UNKNOWN` 刷新后保留原操作号，再查询仍为 `UNKNOWN` 且 POST 数不变。审计切单用 CDP `loadingFinished` 确认 A 的旧核验响应确实在切到 B 之后才送达页面、用可控 `FileReader` 让 A 的旧文件读取在切单后才完成（等 `readyState=DONE` 再断言），两者都不写回；核验按钮不卡在禁用、新订单仍可核验且核验请求绑定新订单；跨订单证据核验 404、缺失关联提示、未知订单 `NOT_FOUND`；空串发送 `contentBase64:""`、缺文件省略字段、非法 base64 预检不发请求、超限文件未读取。mock 的确认与核验仍为本地演示，未接真实 OrgS / OrgA，也不代表链上 `ConfirmOrder` 或摘要登记；真实服务联调待 5/7 号环境。
- 总入口负向自检（2026-12-16）：`CHAINPERMIT_UI_SELFCHECK=build-fail` 时总入口改用仓库内受控坏配置（`test/ui/fixtures/build-fail.config.mjs`，加载即抛错），汇总出现“构建（real）”失败且退出码 1，未残留临时目录；正常路径退出码 0。复跑日志按 `%TEMP%\chainpermit-evidence\` 保留，不入库（`.gitignore` 已忽略 `*.log`）。

## 历史验证记录（2026-12-15，首轮 mock）

- `npm.cmd run build`：vue-tsc 类型检查与 vite 构建通过。
- Edge headless + CDP 实测 16 项断言全部通过：页面骨架与 mock 徽标、空输入字段错误、启动 Run（含“`Running` 中立即刷新后按原 `runId` 恢复并补算推进”回归）、轨迹内容、等待审批中再次刷新恢复、模拟审批至已完成、503 依赖故障、幂等冲突、供应商/审计骨架与健康检查、浏览器控制台无错误。
- real 模式 + 本地 AI 服务测试替身（HTTP 双，含 CORS 预检）实测 36 项断言全部通过：服务收到 POST 且替身确认已持久化后连接被重置，页面显示网络错误且原 ID 已保存；解除故障后**只用 GET**（“按保存的 ID 恢复”）恢复成功、确认后尝试清除且未重发 POST；同 `runId` 不同 `taskId` 的 409 冲突丢弃尝试、保留已确认记录；**先 404 后查到**：404 期间尝试保留且未重发 POST，稍后按原 ID 查到并确认；**首次结果未知后同参数重试得到 503 / 400**：尝试保留（未确认时主按钮为“按保存的 ID 恢复”、重试为次要按钮），随后 GET 确认；**响应 `runId` 与请求不一致**：忽略响应、保留尝试，不显示错误 Run；202 / COMMIT_TIMEOUT（错误横幅与待查横幅分别断言）显示 `operationId`，待查期间仅一次 POST，**待查时在输入框按真实 Enter 只触发原 ID 的 GET、不重发 POST**；**尝试仍未确认时直接刷新**：按持久化尝试自动 GET 恢复，日志证明恢复期间仅对原 `runId` 发起 GET、未新增任何 POST；等替身实际收到旧 Run 的轮询 GET 后再启动新 Run，慢轮询响应不覆盖新 Run；供应商与审计页 `/health` 503 均展示具名依赖明细（依赖名在 `message` 中，A8 未要求独立字段）与错误提示；全程无 JS 异常。
- 复审修复项：启动请求发送前持久化原 ID；待查横幅只查询本次尝试的 `runId`；mock 状态推进改为查询时按 `createdAt` 补算；`/health` 去除令牌且失败时不再用本地样例冒充；轮询加过期响应丢弃与连续失败提示。
- 二次复审修复项：启动尝试与已确认 Run 分开保存（`attempt` / `confirmed`），确认改为按 `runId`+`taskId` 匹配且不依赖临时横幅（刷新后自动恢复同样生效）；未确认尝试期间禁止换号启动其他任务、重试复用原参数；409 冲突与首次发送的 503 丢弃尝试；前台请求使后台轮询结果过期、轮询不再抢占前台请求的响应序号；健康检查 503 时展示服务返回的依赖明细。
- 三审修复项：404 不再清除未确认尝试（404 可能只是尚未生效，保留原 ID 继续查询）；采纳响应前校验 `data.runId` 与请求一致，不一致则忽略该响应并保留尝试；对更早未知结果的重试得到 503 不清除尝试（仅首次发送的 503 视为确定未发送）。
- 四审修复项：400 的自动清理同样仅限该尝试的首次发送（后一次重试被拒不能证明首次未生效）；202 刷新恢复补日志断言（恢复期间仅对原 `runId` 发起 GET）。
- 五审修复项：未确认尝试期间表单提交/回车与主按钮都只做按原 ID 查询（GET），“按原参数重试”（重发 POST）为次要按钮须显式点击，避免回车误重发；回归补“待查时提交只 GET、不重发 POST”与按钮主次断言。
- 六审修复项：待查主按钮改为 `type="submit"` 统一走 `onSubmit`（并加 `busy` 防重入），保证输入框内回车能触发恢复查询；回归改用 CDP 真实 Enter 键事件断言只发 GET，并把“尝试未确认时刷新自动恢复”拆为独立用例（`pending2_run`）。

## 页面结构

- `src/views/SupervisorView.vue`：主管页，含 Task 创建/查询、Grant 创建/查询/撤销、AI Run 启动/恢复/状态/轨迹、Plan 查询、人工审批、显式发证、Permit 撤销、采购写操作待查恢复、执行与订单查询。
- `src/views/SupplierView.vue`、`src/views/AuditView.vue`：供应商确认与审计核验操作台（沿用前轮实现）。
- `src/api/`：契约类型（`types.ts`，含 Grant/Approval/Permit/Execution/Order）、公共封套（`http.ts`）、AI 服务 mock 与真实客户端（`mockAgent.ts` / `client.ts`）、采购服务 mock 与真实客户端（`mockProcurement.ts` / `procurement.ts`）、健康检查（`health.ts`）。
- `src/stores/session.ts`：保存最近 `taskId` / `grantId` / `planId` / `approvalId` / `runId` / `executionId` / `orderId`、未确认启动尝试与采购写操作待查记录（原操作号、业务编号、原参数、INVALID 回读状态），刷新后按原 ID 恢复。
- `src/components/`：状态徽标、轨迹时间线；`src/styles/main.css`：三角色统一样式令牌。

## 待联调与已知限制

- 真实服务联调（D6—8）：需要采购、供应商、AI 服务可达地址，与采购 `AUTH_SESSIONS_JSON` 匹配的主管令牌，agent canonicalIdentity（`VITE_AGENT_IDENTITY`），以及各服务的 `CORS_ALLOWED_ORIGINS`。本轮仅用 HTTP 替身和前端 mock 验证页面路径，未接真实 Fabric 与真实模型。
- 采购的 Grant 创建/查询、Grant/Permit 撤销、人工审批、显式发证、执行/订单查询已接入主管页；真实审批/发证/撤销/待查恢复仍以采购服务确认 `VALID` 并回读业务对象为准，页面不会把待查或 INVALID 当作成功。撤销的链上结果与真实 `operationId` / `validationCode` 需在真实联调时按操作单 C 核对。
- 真实消费由 6 号智能体服务在凭证生效后完成；主管页只读查询执行与订单，不代 agent 调用 `POST /executions`。真实模型运行模式（`MODEL_MODE`）尚未在浏览器闭环中验证。
- 供应商、审计业务页面沿用前轮交付；本轮未改其接口。
