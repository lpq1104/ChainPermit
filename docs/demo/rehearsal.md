# ChainPermit 答辩演示脚本

## 开场前

- 用 Node 22 按人工检查说明启动演示环境。确认采购 3101、供应商 3102、审计 3103 和智能体 3104 的 `/health` 均为 HTTP 200。打开 `http://127.0.0.1:5173/`，确认页面为 real，服务响应同为 real。已有编号回看无需生成模型结果。 [启动与复查步骤](../manual-check.md)
- 预先打开主管、供应商、审计三个页面，备好同一订单号、材料原件和改动后的副本。开录前确认角色切换、长编号、业务状态和交易状态在录制画面中可读。录制从操作台开始，会话配置留在录制画面外。
- 实时演示使用已有订单做查询、刷新和材料核验。审批、发证和消费过程用本轮真实页面截图讲解。如团队安排新任务录制，按人工检查说明准备新前缀并启用 real 模型，待故障测试窗口结束后执行。

## 画面和验收点

以前端操作台复查 `closeout_20261220_03`。复用 [人工检查页](../manual-check.md) 中的 Task、Run 和订单号。

| 画面 | 操作与讲解 | 通过条件 |
|---|---|---|
| 主管查看提案 | 有原会话时点“按保存的 ID 恢复”，再查看 Run 轨迹及方案。新浏览器可在主管台按 [归档 Plan ID](../../artifacts/ai-ui-closeout/closeout_20261220_03-resume-1797780609182/result.json) 直接点“查询方案”，用等待审批截图展示原 Run。 | 真实运行选择报价 C，金额为 190000 分。提案形成后由主管决定是否审批。 |
| 审批、发证和消费 | 用“等待审批”和“执行完成”截图串讲审批与显式发证的两个独立动作。可用 `closeout_20261220_03_approval` 点“查询审批”，再点“查询凭证”查看原结果。 | Plan 为 `Approved`，Run 为 `Completed`，Permit 为 `Consumed`，预算扣减一次。提交状态未知时沿原 `operationId` 查询，确认 `VALID` 后回读业务状态。 |
| OrgS 供应商 | 输入同一订单号，点“查询订单”，展示供应商核验来源和确认交易。刷新后核对同一确认记录。 | OrgS 来源，订单为 `Confirmed`，确认编号保持一致。 |
| OrgA 审计 | 输入同一订单号，点“查询关联”，展开五类历史。选用报价快照 `materials_20261221_01_quote_snapshot`，点“核验文件”。依次上传原件、改动副本、勾选“不提供文件（模拟缺文件）”。 | 可看到 OrgA 及 Grant、Approval、Permit、Execution、Order 五类历史。核验依次为 `MATCH`、`MISMATCH`、`MISSING`。 |
| 离线与恢复 | 用归档结果讲解采购应用离线后 OrgS、OrgA 分别读取订单和历史。实时停服由 1 号协调，7 号复查审计，5 号复查供应商恢复及接单计数。 | 只读查询仍成功。恢复后同一订单只保留一条接单记录，服务回到健康状态。 |

用于讲解的 [等待审批](../../artifacts/ai-ui-closeout/closeout_20261220_03-resume-1797780609182/01-waiting-approval.png)、[执行完成](../../artifacts/ai-ui-closeout/closeout_20261220_03-resume-1797780609182/02-completed.png)、[供应商确认](../../artifacts/ai-ui-closeout/closeout_20261220_03-resume-1797780609182/03-supplier-confirmed.png) 和 [独立审计](../../artifacts/ai-ui-closeout/closeout_20261220_03-resume-1797780609182/04-independent-audit.png) 均为同一真实预跑的画面。 [材料原件与用例](../manual-check.md#材料核验) · [采购停服归档](../../artifacts/offline-closeout/offline_20261221_01/result.json)

## PPT 与录像口径

- 先用三角色页面说明 AI 提案、主管授权、供应商确认和 OrgA 复核，再用 `Confirmed` 与 `VALID` 的区别解释画面上两列状态。
- 真实页面证据来自 `formal=false` 的单轮闭环。正式批次共执行 176 轮，其中 173 轮通过，3 轮健康检查断言失败并在汇总中归为 `invalid`。统计页用 9 号核对后的同一汇总。 [正式批次说明](../formal-plan.md) · [汇总](../../artifacts/formal-01/summary.json)
- 彩排和录像单独记录使用的环境、业务编号、刷新恢复结果与素材路径。现场服务无法复现时，可展示标有日期的归档画面并说明当前展示的是历史取证。
