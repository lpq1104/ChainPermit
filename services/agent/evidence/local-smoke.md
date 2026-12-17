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

## 2026-12-16 共享摘要复验

基于 `main` 的 `b59bc59`，在 Windows、Node.js 22.24.0 下重新构建采购、供应商和智能体。智能体目录执行 `npm.cmd test`，14 项全部通过。新增的两项测试使用模拟交易响应。

| 场景 | 结果 |
|---|---|
| 重放返回 `originalTxId`，回查却收到另一交易号 | 保持待查，原交易号匹配后完成，全程一次消费请求 |
| 返回 `VALID`，但消费摘要对应另一金额 | 保持待查，读取一致的执行与订单后完成，全程一次消费请求 |

北京时间 15:49 执行 `npm.cmd run smoke:mock`。真实 `deepseek-flash` 耗时 1075 ms，输入 732、输出 206 tokens。采购与供应商为 mock。选中 `quote_C`，方案摘要与上表一致，采购端保存 `PendingApproval`，智能体停在 `WaitingApproval`，重放复用原方案。1300 元预算返回 `NoSolution`，未提交方案或请求消费。此次未调用真实 Fabric，不计入正式实验。

## 2026-12-17 询价参数复验（AC-07）

基于 `main` 的 `c2caa9e`，Node.js 22.24.0。针对 [9 号记录的 AC-07](../../../tests/cases/api-conformance.md)，在 `services/agent` 执行 `npm.cmd run test:quotes`，3 组子测试通过。使用 5 号供应商 mock HTTP 服务，缺参请求单独构造，完整查询使用 6 号智能体的 `Gateways`。

| 请求（省略 /api/v1） | 结果 |
|---|---|
| `GET /quotes?productId=keyboard` 或 `GET /quotes/quote_C` | 400，`INVALID_ARGUMENT`，分别缺少数量、版本 |
| `GET /quotes?productId=keyboard&quantity=10` | 200，返回四条报价，按共享任务约束选中 C |
| `GET /quotes/quote_C?version=v1` | 200，方案快照及摘要均与共享样例一致 |
| `GET /quotes?productId=keyboard&quantity=11` | 200，报价列表为空 |
| `GET /quotes/quote_C?version=missing_version` | 404，`NOT_FOUND`，未回退到 v1 |

`npm.cmd test` 通过 14 项模块自测。重新编译采购服务后，北京时间 15:56 执行 `npm.cmd run smoke:mock`，真实 `deepseek-flash` 耗时 1995 ms，输入 732、输出 187 tokens。采购与供应商均为 mock。智能体选中 C，进入 `WaitingApproval`，重放复用原方案。1300 元预算返回 `NoSolution`，未提交方案或发起消费。本次未验证链上审批或订单，不计入正式实验。
