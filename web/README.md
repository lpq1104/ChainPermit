# 链证 ChainPermit 前端操作台（web/）

8 号 qz · Vue 3 + Vite + TypeScript 三角色操作台。当前为**首轮 mock 交付**：主管 AI Run 全流程可用，供应商与审计为页面骨架。接口行为以[统一接口契约](../docs/api-contract.md) A1–A3、A7 为准，不自行改字段。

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
| `VITE_USE_MOCK` | `true`（默认）使用前端 mock，不调用任何后端；`false` 直连真实服务 |
| `VITE_PROCUREMENT_BASE_URL` | 采购服务（1号），默认 `http://localhost:3101` |
| `VITE_SUPPLIER_BASE_URL` | 供应商服务（5号），默认 `http://localhost:3102` |
| `VITE_AUDIT_BASE_URL` | 审计服务（7号），默认 `http://localhost:3103` |
| `VITE_AGENT_BASE_URL` | AI 服务（6号），默认 `http://localhost:3104` |
| `VITE_SUPERVISOR_TOKEN` 等 | 浏览器会话令牌占位，实际值来自本地配置 |

`.env.example` 只含占位值。**agent / 模型凭据只留在后端（6号服务），前端不配置、不展示密钥**。跨机器部署时 BASE_URL 不要写死 `localhost`（契约 A1）。

## mock 模式行为

- 所有响应标注 `meta:{mode:"mock"}`，顶栏显示“mock 模式”徽标；不伪造链上 `VALID`。
- 启动 Run：`Running` → 约 1.2 秒后推进为 `WaitingApproval`。状态推进按 `createdAt` 在查询时补算（不依赖页面定时器），`Running` 中刷新或恢复查询也能自动补上推进；页面在 `Running` 期间每 2 秒自动轮询状态与轨迹，轮询连续失败会提示“显示的可能是上次成功查询的结果”。
- 发送启动请求前即保存“未确认的启动尝试”（原 `runId` / `taskId`），并写回输入框：响应丢失或结果待查时按原 ID 恢复；存在未确认尝试时不得换号启动其他任务（页面会提示先“按保存的 ID 恢复”），重试 POST 也只能复用原 `runId` / `taskId`。此时表单主按钮为“按保存的 ID 恢复”（提交按钮，输入框回车同样只做**按原 ID 查询 GET**），“按原参数重试”（重发 POST）为次要按钮，须显式点击。结果未知（网络错误 / 202）保留尝试；仅当本次请求是该尝试的首次发送时，400（明确拒绝）或 503（确定未发送）丢弃尝试且不覆盖已确认记录；对更早的未知结果做同参数重试得到 400 / 503 不清除该尝试（重试失败不能证明首次未生效）；409 `IDEMPOTENCY_CONFLICT`（编号已绑定不同输入）无论第几次都丢弃本次尝试。
- 确认不依赖临时待查横幅：任何一次按 `runId` + `taskId` 成功取到该 Run（启动响应、待查横幅查询、刷新或离页后自动恢复）都会把匹配的尝试转为已确认记录并清除尝试；待查横幅只对本次尝试的 `runId` 查询。404 只表示“当前查询未查到”（可能尚未持久化），不清除未确认尝试，可稍后继续按原 ID 查询或按原参数重试。响应的 `runId` 与请求不一致时不采纳该响应：不更新页面、不加载轨迹、不确认尝试。
- `demo02_task`（任意 runId）触发 503 / `DEPENDENCY_UNAVAILABLE` 样例，页面显示错误横幅并保留原 ID。
- 同 `runId` 再次启动返回原 Run（`replayed`）；同 `runId` 不同 `taskId` 报 409 / `IDEMPOTENCY_CONFLICT`。
- `WaitingApproval` 时出现“模拟审批通过（mock）”按钮，点击后推进到 `Completed` 并补全审批、发证、消费轨迹（仅 mock，真实审批由主管在采购服务操作）。
- Run 状态保存在浏览器 `localStorage`（`chainpermit.mock.runs.v1`），刷新后按原 `runId` 恢复查询。清除演示数据可删除该键与 `chainpermit.supervisor.session.v1`。
- real 模式下，若 AI 服务响应带 `meta.mode=mock`，主管页会提示“后端运行在 mock 模式”；`/health` 不携带令牌（契约 A1）。健康检查失败时明确显示不可达或 HTTP 状态；服务返回 503 关键依赖故障（A8 允许携带 `data`）时，展示服务返回的依赖明细并提示错误，不用本地样例冒充服务结果。

## 复验步骤（mock）

1. `npm.cmd run dev` 后打开 `http://localhost:5173/supervisor`，确认顶栏“mock 模式”。
2. 空 `taskId` 点“启动 Run”，应显示 `INVALID_ARGUMENT` 字段错误。
3. 输入 `taskId=demo01_task`（`runId` 可留空自动生成），点“启动 Run”：状态从“运行中”自动轮询到“等待审批”，轨迹出现 SearchProducts / GetQuote / SubmitPlan。
4. 按 F5 刷新：页面按保存的原 `runId` 恢复“等待审批”状态；也可点“按保存的 ID 恢复”。
5. 点“模拟审批通过（mock）”：状态到“已完成”，`approvalId` / `permitId` / `requestId` / `executionId` 补全，轨迹共 5 条。
6. 输入 `taskId=demo02_task`、新 `runId` 启动：显示 `DEPENDENCY_UNAVAILABLE` 错误，原 ID 保留。
7. 用已有 `runId` + 不同 `taskId` 启动：显示 `IDEMPOTENCY_CONFLICT`。
8. 切到“供应商”“审计”：骨架页 + 健康检查（mock 返回 `NOT_CONFIGURED` 依赖，不代表账本可用）。

## 本轮验证记录（2026-12-15，mock）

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

- `src/views/SupervisorView.vue`：主管 AI Run（启动 / 恢复 / 状态 / 轨迹 / mock 审批）。
- `src/views/SupplierView.vue`、`src/views/AuditView.vue`：本轮骨架，含服务配置、健康检查与待联调清单。
- `src/api/`：契约类型（`types.ts`）、mock 适配器（`mockAgent.ts`）、真实 HTTP 客户端（`client.ts`）、健康检查（`health.ts`）。
- `src/components/`：状态徽标、轨迹时间线；`src/styles/main.css`：三角色统一样式令牌。

## 待联调与已知限制

- 真实服务联调（D6—8）：`VITE_USE_MOCK=false` + 各服务 BASE_URL 与会话令牌就绪后，验证 Task / Grant / Plan 接入、审批发证与 `202` 待查轮询按原 `operationId` 恢复。
- 供应商、审计业务页面为骨架，待 5 号、7 号接口样例就绪后按契约 A5 / A6 填充。
- 主管页的 Task 列表、Grant 与 Plan 查询、人工审批入口按节点要求在后续轮次接入，本轮仅覆盖 AI Run。
- mock 的“模拟审批通过”仅用于演示闭环，真实流程中审批与发证由主管在采购服务触发。
