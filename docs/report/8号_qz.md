# 8 号 · 前端三角色操作台与浏览器回归

前端用 Vue 3 + Vite 提供主管、供应商、审计三个操作台，共用同一套接口封套与错误展示。主管台支持 Task、Grant、Run 恢复、Plan 查询、人工审批、显式发证、Grant 与 Permit 撤销，以及执行和订单查询。供应商台负责订单核验与确认接单，审计台展示业务关联、五类历史和材料核验结果。业务状态与交易状态分栏显示。

## 刷新恢复与不重复写入

主管台把最近业务 ID 与未确认的启动尝试分开保存。启动请求发出前先持久化原 `runId` / `taskId`，刷新后只按原 ID 查询，不重新启动；202 或 `COMMIT_TIMEOUT` 时保留原 `operationId`，重试必须显式点击并复用原参数，`UNKNOWN` 不自动重发。主管不使用自己的会话代查 agent 专属 Operation。

供应商台把确认绑定到已核验订单：输入框指向其他编号时确认禁用，查询与确认在途时互相禁用，慢响应不覆盖后发查询。确认请求发出前先落盘原订单号，请求在途时刷新也能按原编号恢复；存在待查记录时确认按钮与事件入口都拦截，查询其他订单不会丢掉该记录。确认返回 202 或连接中断时保留原 `orderId` 与原 `operationId`，横幅提示“确认结果待查”，点“查询确认结果”只用供应商会话查询 Operation，并核对返回的操作号、资源类型与 `resourceId` 与原订单一致（`requestId` 不等于订单号，不作为归属依据），不一致时提示人工核对且不更新订单。`VALID` 与 `INVALID` 都必须成功回读原订单才更新页面：回读失败或 `VALID` 但业务仍待确认时保留原操作号，`INVALID` 且回读成功才清除并展示校验码。供应商服务的响应在 API 边界核对（`assertOrderOf`）：返回的订单号必须等于请求的订单号、确认响应必须是 `Confirmed`、订单状态须在契约取值内，否则按 `RESPONSE_MISMATCH` 抛错，不交给页面也不解除待查。只有 `409 + COMMIT_INVALID` 或 `503 + DEPENDENCY_UNAVAILABLE`（且 `transaction.status` 不是 `UNKNOWN`/`VALID`）才按未生效处理：先回读原订单，回读成功且仍为 `PendingSupplier` 才解除待查占位并重新开放确认，回读为 `Confirmed` 只刷新并提示人工核对，回读失败保留待查、不解锁；其余 4xx/5xx、无契约错误码的 503、状态码与错误码不匹配、响应体不可解析或缺字段、`transaction.status=UNKNOWN` 都按结果未知保留原编号。刷新只做查询，不重复确认。

审计台把证据清单与核验绑定已加载订单，切单时清空上一单的证据编号、内容与核验结果，复位核验忙碌状态，并让旧证据、旧核验响应与旧文件读取一起失效。发送前按契约做严格标准 base64 预检，读文件期间核验按钮禁用，超过 5 MiB 的本地文件在读取前拒绝；空串按零字节文件发送，勾选“不提供文件”才省略 `contentBase64`。缺失关联单独提示，不推断为订单不存在。

## 开发验证与限制

截至 2026-12-16，`npm.cmd run test:ui` 用 Edge headless（CDP）驱动真实页面，五个场景全部通过：real 202 待查恢复 22/22、real 待查操作号与重试边界 32/32、real 供应商与审计 79/79、mock 主管主流程 17/17、mock 供应商与审计 30/30。real 场景由本机 HTTP 替身按服务端计数证明确认只发一次、刷新与恢复都不重发；待查期间确认被拦截、Operation 成功但订单回读失败时仍保留原操作号；归属核对与失败语义分支覆盖操作号/资源类型/`resourceId` 不一致、`requestId` 不同不冲突、仅 `409 + COMMIT_INVALID` 与 503 `DEPENDENCY_UNAVAILABLE` 才清除占位、裸 503/缺 `data`/`500 + COMMIT_INVALID`/`COMMIT_INVALID + transaction VALID`/错单 GET（核对、刷新与待查期间切单后刷新）/非法操作状态都保留待查；三角色使用不同占位令牌并由替身核对请求头；审计切单用可控挂起证明旧核验与旧文件读取确实在切单之后才完成且不写回。mock 场景核对刷新前后 `confirmationId` 一致。隔离自检覆盖临时产物目录、`web/dist` 内容未变与静态服务越界拒绝；受控坏配置下总入口退出 1 并清理临时目录。

2026-12-18 扩展浏览器回归，补齐主管主流程、采购待查与 `INVALID`、Grant 与 Permit 撤销。Node 22.24.0 下 `npm.cmd run build` 和 `npm.cmd run test:ui` 通过，浏览器回归包含隔离自检和 9 个场景。撤销的 HTTP 替身场景 131/131，mock 场景 37/37。撤销待查返回 `INVALID` 后，页面须回读原对象仍为 `Active`，才开放按原参数重试。 [前端自测记录](../../web/README.md)

2026-12-21 在 `a6edaf1` 上用 Node 24.16.0 复跑 `npm.cmd run test:ui` 和 `npm.cmd run build`，均退出 0，9 个浏览器场景全部通过。隔离自检因本机无符号链接权限跳过链接子项。

## 真实结果与证据

| 验证层 | 观察结果 | 证据 |
|---|---|---|
| 真实 AI 与三角色页面 | `closeout_20261220_03` 续验 24 项通过。AI 选报价 C（190000 分），主管人工审批后显式发证，Run 为 `Completed`，Permit 为 `Consumed`，预算扣减一次，订单为 `Confirmed`。主管与供应商刷新均无新增 `POST`，OrgA 读到五类历史。 | [浏览器结果及截图](../../artifacts/ai-ui-closeout/closeout_20261220_03-resume-1797780609182/) · [接单唯一性](../../artifacts/ai-ui-closeout/supplier-uniqueness-03.json) |
| 真实材料核验接口 | 报价快照、智能体轨迹、执行日志三类材料各通过登记回读和 `MATCH` / `MISMATCH` / `MISSING` 三态，共 12 项。浏览器文件选择另有 mock 和 HTTP 替身回归。 | [材料结果](../../artifacts/material-closeout/materials_20261221_01/result.json) |
| 采购应用离线 | 停止采购应用后，OrgS 仍可读取原已确认订单，OrgA 仍可读取 Grant、Approval、Permit、Execution、Order 历史。5 项检查通过，采购应用已恢复。 | [离线复查结果](../../artifacts/offline-closeout/offline_20261221_01/result.json) |

页面闭环是一次真实预跑（`formal=false`）。材料和离线结果来自接口收尾核验。正式 `formal-01` 共执行 176 轮，173 轮通过，3 轮 `CP-HEALTH-001` 断言失败且因缺少 `commit.json` 归为 `invalid`，两处记录指向同三轮。真实撤销的浏览器复验和面向答辩的全流程彩排仍待执行。 [正式批次汇总](../../artifacts/formal-01/summary.json) · [演示脚本](../demo/rehearsal.md)

[前端说明与复验步骤](../../web/README.md) · [统一接口契约](../api-contract.md)
