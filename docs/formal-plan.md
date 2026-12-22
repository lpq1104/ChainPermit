# 正式实验执行计划（D9—10）

> 2026-12-21 合并更新：下文分批表及“未跑过”等状态为 main 原计划。当前已通过 `tests/scripts/formal-plan.mjs` 调度全部29条用例，在 formal-01 执行176轮：173条通过，3条HEALTH断言失败，不能宣称全部通过。这3条同时缺少失败路径的commit.json，汇总归为invalid，并非另外3个样本。AI及治理使用 `run-ai-formal.mjs`、`run-governance-formal.mjs` 专用执行器；后者使用AC-06隔离网络。无需按旧表重新执行或消耗模型额度。
>
> 合并后的闭环、矩阵及数据库执行器同时保留本地 `formal.js` 的冻结输入校验与 main `freeze.js` 的冻结清单/指纹功能。`npm run stats` 扫描本地散落原始记录；已归档的 formal-01 不能据此判为零轮。正式结果见 `artifacts/formal-01/summary.json`、`batch-manifest.json`，恢复原始记录及复算方法见 [artifacts/README.md](../artifacts/README.md)。人工操作见 [阶段 4 操作指南](defense-v2.md#阶段-4-供应商接单与独立审计)。

冻结版本：`freeze-20261221-r1`，业务源码 `933dc9e`，清单 `artifacts/freeze-20261221/freeze-manifest.json`。
正式样本合计 **176 轮**，口径以 [用例索引](../tests/cases/case-index.md) 的"正式样本"列为准；本文件只做批次编排，不新增样本。

## 1. 门禁（已实现）

- `run-loop.js`、`run-matrix.js`、`run-db-baseline.js` 都通过 `tests/lib/freeze.js` 校验冻结清单：`status` 必须是 `pre-freeze-verification-passed`，`release` 与 `businessSourceGitHead` 必须存在。
- 校验通过才允许 `--batch formal-XX`；否则直接报错退出，不会产生半套证据。
- 每轮 `env.json` 写入 `formal: true` 与 `freeze: {release, sourceCommit, manifest}`；`result.json` 的 `formal` 同源。
- 统计入口 `npm run stats` 只把 `formal=true` 的轮次计入正式分母。

## 2. 批次编排

| 序 | 批次 | 用例 | 轮次 | 执行命令 | 依赖 |
|---|---|---|---|---|---|
| 1 | `formal-02` | CP-DB-001（A组，本地 SQLite） | 30 | `node scripts/run-db-baseline.js --batch formal-02 --rounds 30` | 无 |
| 2 | `formal-01` | CP-LOOP-001 八步闭环 | 30 | `node scripts/run-loop.js --batch formal-01 --rounds 30` | 三服务 real + 链码 |
| 3 | `formal-03` | PERMIT、AUTHZ、TAMPER、IDEM、REVOKE-001/002、EVID-001/002/003、API-001/002/003/006、AI-004、HEALTH（共 15 条） | 45 | `node scripts/run-matrix.js --batch formal-03 --group permit,authz,tamper,idem,revoke,evid,api,ai,health` | 含 3104（HEALTH、AI-004） |
| 4 | `formal-04` | CONC-001（每轮 10 并发请求）、BUDG-001（每轮 3 凭证） | 20 | `node scripts/run-matrix.js --batch formal-04 --group conc,budg` | 三服务 real；账本持续累积 |
| 5 | `formal-06` | AI-001/002/003 各 10 轮 | 30 | `node scripts/run-matrix.js --batch formal-06 --group ai --case CP-AI-001,CP-AI-002,CP-AI-003` | 需 AI real（见 §3） |
| 6 | `formal-05` | RECOV-001/002、OFFLINE-001、QUORUM-001、API-004/005（共 6 条） | 18 | `node scripts/run-matrix.js --batch formal-05 --group recov,offline,quorum,api --case CP-RECOV-001,CP-RECOV-002,CP-OFFLINE-001,CP-QUORUM-001,CP-API-004,CP-API-005` | **必须落在 1号 给的故障窗口内** |
| 7 | `formal-07` | CP-GOV-001 | 3 | `node scripts/run-matrix.js --batch formal-07 --group gov` | **必须落在 2号 给的治理窗口内** |

合计：30 + 30 + 45 + 20 + 30 + 18 + 3 = **176 轮**，与 [用例索引](../tests/cases/case-index.md) 的正式样本口径一致：
22 条"3 轮"用例 = 45（`formal-03`，15 条）+ 18（`formal-05`，6 条）+ 3（`formal-07`，GOV-001）；CONC、BUDG 各 10 轮；AI 三类各 10 轮；闭环与 A组各 30 轮。

开跑前用 `npm run stats` 与 case-index 再对一次；如口径变化，先改 case-index 与本表，不允许直接改样本量凑数。

## 3. 开跑前置（未满足不得启动）

| # | 条件 | 现状 | 需要谁 |
|---|---|---|---|
| 1 | AI real 可用：3104 `SERVICE_MODE=real` + `MODEL_MODE=real`，模型固定 DeepSeek-V4.1-Flash、temperature=0、maxTokens=4096、timeoutMs=60000；先用 `prerun-*` 跑通 AI-001/002/003/004 各 1 轮 | 未跑过 | 6号 提供启动方式与模型访问 |
| 2 | CP-GOV-001 预跑 1 轮（单组织不生效、双组织生效） | 0 预跑 | 2号 提供治理窗口与脚本 |
| 3 | 故障窗口：`formal-05` 停 peer/orderer 的时段、备份与恢复责任人 | 未约定 | 1号 统一安排 |
| 4 | 服务与链码用冻结版本构建，构建产物 SHA 记录进 `env.json` | 已具备 | 9号 |
| 5 | 账本容量与查询延迟预检：连续 5 轮闭环后抽查 `GET /audit/orders/:orderId` 与 `by-request` 延迟 | 未做 | 9号 |

## 4. 执行纪律

1. 失败轮次保留，不补跑替换；脚本自身故障才重跑，并作废原批次、写进批次备注。
2. UNKNOWN 轮次标 `undetermined=true`，不进通过率分子，也不从分母剔除。
3. 预跑（`prerun-*`）不计入正式样本，统计脚本以 `formal` 字段强制区分。
4. 正式期间不清卷、不重建网络、不升级链码；主通道保持 `chainpermit 1.1/seq1`。
5. 停起类用例 `try/finally`，恢复后三服务 `/health` 均为 200、16 容器 Up 才记为完成一轮。
6. 每批结束后立即运行 `npm run stats -- --formal-only`，把当期分母与通过率写进批次记录，不等到最后一次性统计。

## 5. 产出

- `artifacts/formal-0X/<caseId>/<prefix>/{result,request,response,checks,env}.json`，失败另有 `failure.json`
- `artifacts/stats/<日期>-formal.json`（统计脚本 `--out` 输出）
- `docs/report/9号_zzy.md` 正式结果章节：按用例表 + 延迟分布（样本数、均值、中位数、P95，区分端到端/提交/AI 模型）+ 与 A组 的对比（安全行为、延迟、依赖故障），不预写"区块链更快/更安全"
- 彩排交接：闭环演示路径、采购停机后独立审计、重启不重复接单三项，对应 `formal-01`、`formal-05` 证据

## 6. 未完成即不得宣称

在 176 轮全部落盘、统计脚本核对一致之前，任何对外表述只能是"正式实验未完成"，不得以预跑数据替代正式样本。

## 7. 外部任务单（1号 / 2号 / 6号）

以下是正式开跑前必须由他人完成的动作，可直接转给对方；每项都写了"要什么、怎么做、验收看什么、我拿到后做什么"。

### 7.1 6号：AI 真实模式，给出模型KEY

**要什么**：3104 以 `SERVICE_MODE=real` + `MODEL_MODE=real` 启动，模型与采样参数按冻结文档固定。

**怎么做**（`.env` 键，密钥不入库）：

```ini
SERVICE_MODE=real
MODEL_MODE=real
DATABASE_PATH=./data/agent-real.sqlite
PROCUREMENT_BASE_URL=http://127.0.0.1:3101
SUPPLIER_BASE_URL=http://127.0.0.1:3102
MODEL_NAME=deepseek-flash
MODEL_TEMPERATURE=0
MODEL_MAX_TOKENS=4096
MODEL_TIMEOUT_MS=60000
```

```powershell
cd services/agent; npm ci; npm run build; npm start
Invoke-RestMethod http://127.0.0.1:3104/health
```

**验收看什么**：
1. `/health` 返回 `mode=real`，且依赖里采购 `fabric`、供应商 `orgS` 均为 `UP`
2. `POST /api/v1/runs` 能跑出 `Completed`，`GET /runs/:runId/traces` 有模型调用记录
3. trace 里的模型名与 `temperature/maxTokens/timeoutMs` 与上表一致

**我拿到后做什么**：先用 `prerun-*` 跑 `CP-AI-001/002/003/004` 各 1 轮；全通过才把 `formal-06` 排进正式批次。

### 7.2 2号（按理来讲我也能跑，但是sequence会递增，担心出问题）

**要什么**：一个明确时段（起止）+ 授权"期间允许链码 approve/commit、允许停起 peer"+ 执行人。

**怎么做**（仓库现成脚本，按序执行）：

```bash
network/scripts/82-verify-governance.sh    # 单组织批准不应生效
network/scripts/86-verify-upgrade.sh       # 双组织批准后才生效
```

**验收看什么**：
1. 单组织 approve 后，链码定义仍是旧 sequence
2. 补第二组织 approve 后 commit 成功、sequence 递增
3. 失败分支的输出被保留，不删改
4. 结束后链码恢复到 `chainpermit 1.1 / sequence 1`，三服务 `/health` 仍 200

**我拿到后做什么**：跑 `CP-GOV-001` 预跑 1 轮，记录"操作时间 + 前后 sequence + 是否回滚"，作为 `formal-07` 的证据前置。

### 7.3 1号：故障窗口与备份

**要什么**：书面确认四件事。

| # | 内容 | 具体值 |
|---|---|---|
| 1 | `formal-05` 停 `peer0.orgp`、`peer0.orgs`、`orderer.example.com` 的时段 | 起止时间；每次停机 ≤20 秒，共约 12 次停起 |
| 2 | 正式期备份责任 | 账本卷、三服务 SQLite、`network/identities` 的备份频率与保留位置 |
| 3 | 故障注入后的恢复闸门 | 容器 Up + 等 25 秒收敛 + 三服务 `/health` 200（实测 peer 重启后 20—25 秒内双背书必失败） |
| 4 | 正式期纪律 | 不清卷、不重建网络、不升级链码；主通道保持 `1.1/seq1` |

**我拿到后做什么**：把时段写进 `formal-05` 批次备注；每轮停起前后快照写入 `env.json.operations`；恢复不满足闸门就判该轮失败并保留证据。

### 7.4 依赖回收表

| 项 | 谁 | 交付形式 | 我据此启动 |
|---|---|---|---|
| AI real 配置与模型访问 | 6号 | `.env` 键名 + 启动命令 + 一次 Completed 的 runId | `CP-AI-001..004` 预跑 |
| 治理窗口 | 2号 | 时段 + 授权句 + 脚本执行结果 | `CP-GOV-001` 预跑 |
| 故障窗口与备份 | 1号 | 四件事的书面确认 | `formal-05` |
| 账本容量预检 | 9号 | 5 轮后审计与 by-request 延迟记录 | `formal-01` |
