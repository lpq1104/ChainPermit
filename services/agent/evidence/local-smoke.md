# 6 号本地验证记录

2026-12-14，Windows，Node.js 22.24.0 和 npm 10.9.9。已编译 AI、采购与供应商模块。采购与供应商使用 GitHub `main` 的 `33e098f` 快照，两个服务都以 mock 模式运行。模型使用真实 DeepSeek API。

## 模块自测

`npm.cmd test` 通过 12 项。覆盖共享样例摘要、HTTP 认证与归属、并发启动与幂等、无解、拒绝不符合约束的模型参数、报价说明隔离、轮询暂停与恢复、`UNKNOWN` 重启恢复、`INVALID` 和 `VALID`，以及仅凭 HTTP 200 时继续待查。另核验了数据库模式隔离、Gateway 健康状态和恢复时的交易号一致性。交易结果由测试进程构造，验收范围为应用状态机。

## 联调冒烟

2026-12-14 15:15（北京时间）使用组内快照完成首次联调，15:29 在已同步的工作区运行 `npm.cmd run smoke:mock` 复验。两次均通过。

| 项目 | 实测结果 |
|---|---|
| 模型 | `deepseek-flash` 真实返回 `SubmitPlan`，temperature 0，max_tokens 384，非思考模式 |
| 首次模型耗时与用量 | 1749 ms，732 个输入 tokens，259 个输出 tokens |
| 复验模型耗时与用量 | 1409 ms，732 个输入 tokens，290 个输出 tokens |
| 正常任务 | 选择 `quote_C`，采购 Plan 为 `PendingApproval`，AI Run 为 `WaitingApproval` |
| 摘要 | `da255bf5b3ca52b3057360febbfd52724a24184406b11a434c65837e5f478c46`，与共享 fixture 一致 |
| 重放 | 返回 `replayed=true`，沿用原 Plan ID |
| 无解任务 | `NoSolution`，记录了预算、交期和保修未满足，未发出方案提交或消费 |

这两次运行属于开发预跑。真实 Fabric 订单数和提交耗时留待联合测试时记录。
