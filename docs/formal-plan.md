# 正式实验执行计划（D9—10）

> 2026-12-21 合并更新：下文分批表及“未跑过”等状态为 main 原计划。当前已通过 `tests/scripts/formal-plan.mjs` 调度全部29条用例，在 formal-01 执行176轮：173条通过，3条HEALTH断言失败，不能宣称全部通过。这3条同时缺少失败路径的commit.json，汇总归为invalid，并非另外3个样本。AI及治理使用 `run-ai-formal.mjs`、`run-governance-formal.mjs` 专用执行器；后者使用AC-06隔离网络。无需按旧表重新执行或消耗模型额度。
>
> 合并后的闭环、矩阵及数据库执行器同时保留本地 `formal.js` 的冻结输入校验与 main `freeze.js` 的冻结清单/指纹功能。`npm run stats` 扫描本地散落原始记录；已归档的 formal-01 不能据此判为零轮。正式结果见 `artifacts/formal-01/summary.json`、`batch-manifest.json`，恢复原始记录及复算方法见 [artifacts/README.md](../artifacts/README.md)。人工操作见 [阶段 4 操作指南](defense-v2.md#阶段-4-供应商接单与独立审计)。

冻结版本：`freeze-20261221-r1`，业务源码 `933dc9e`，清单 `artifacts/freeze-20261221/freeze-manifest.json`。
正式样本合计 **176 轮**，口径以 [用例索引](../tests/cases/case-index.md) 的"正式样本"列为准；本文件只做批次编排，不新增样本。

## 执行与统计入口

在仓库根目录查看批次规划，在 tests 目录复算本地统计。

```powershell
node tests/scripts/formal-plan.mjs
Set-Location tests
npm.cmd run stats -- --formal-only
```

规划脚本默认不执行。历史执行细节以[测试说明](../tests/README.md)、[用例索引](../tests/cases/case-index.md)、[批次摘要](../artifacts/formal-01/summary.json)及[归档说明](../artifacts/README.md)为准。本文不要求重新运行历史批次。

## 统计与复验原则

- 正式样本与预跑分别统计，失败和结果未知的原始记录保留。
- 173/176 描述旧冻结版本，不代表阶段 3、4 改造后的版本已通过相同规模实验。
- 更新业务代码、锁文件、身份或模型配置后，重新验证受影响项并记录版本。
- 故障恢复、停机和治理试验需要使用对应脚本与恢复步骤，日常前端演示按[启动指南](../README.md#日常启动)操作。

## 文档整理记录

原正式计划中的过期成员分工、开跑前状态和分批方案已移除。原文保存在 Git 提交 1d7c3d5 的 docs/formal-plan.md，原分工报告保持不变。
