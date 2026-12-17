# 4 号 pyz · 消费、预算和订单

2026-12-15。基于 3 号分支的提交 `2ba150c`，共用 TypeScript 业务链码。结果来自模块自测与本地三组织网络预跑，未计入 9 号正式实验。

## 交易机制

[消费与确认实现](../../chaincode/src/consumption.ts) 在入口校验真实签名角色、字段集合、安全整数和快照摘要。请求索引由 Fabric 复合键 `request(canonicalIdentity, requestId)` 构成。首次消费读取授权、审批、凭证，检查身份绑定、父子引用、状态、动作、供应商、金额及审批快照。先以预算上限减去已用预算，再判断本笔能否计入。

同一笔交易写入 Grant、Permit、Execution、Order 和请求索引。不同凭证也读写同一个 Grant 键，过期提案在提交校验时可能因 MVCC_READ_CONFLICT 失效。调用方应先查原请求和最新对象，再判断是否重试。链码不能承诺提案已生效。

重试先比较 payloadHash，随后核对原执行、订单和审批快照。原授权后来撤销时仍能返回成功请求的既有结果，保留最新订单状态，预算不变。确认只接受对应供应商身份与按订单号派生的 confirmationId。重复确认不增加订单历史。

QueryExecution 按调用 agent 和 requestId 恢复。QueryExecutionById 按关联身份授权，二者都返回 execution 和 order。QueryOrder、分页和历史共用[订单关联检查](../../chaincode/src/queries.ts)。3 号的共享样例摘要、消费摘要及各确定性 ID 已与 9 号独立实现交叉校验。

## 复验与证据

[构建、部署和运行步骤](../../chaincode/README.md) 包含前置条件及命令。在 chaincode 目录运行 `npm test`。本机 Node 26.15.0 与 Node 22.12.0 均通过 26 项，含 12 项新增消费测试。覆盖最后一次写入失败、读集竞争、预算上限、权限、替换快照、并发确认及损坏索引。见 [Node 22 输出](../../chaincode/results/04-unit.txt) 和 [用例源码](../../chaincode/test/consumption.test.cjs)。

临时 Fabric 2.5.14 开发网络使用三个组织、一个通道和独立账本卷。容器构建环境 fabric-nodeenv 2.5，fabric-shim 2.5.8。版本 1.1 在空账本首次部署，sequence 1。若已有 1.0 定义，需由 2 号按升级流程递增 sequence。见 [三组织部署记录](../../chaincode/results/04-deploy.txt)。

从仓库根目录运行 `node chaincode/scripts/consume-smoke.cjs --supplier --observe-timeout`。运行编号 `consume_d6381745273d`。原始输入和查询结果中的证书 DN 已换成别名，保留业务 ID、交易 ID、错误及各 peer 结果。见 [脱敏真链记录](../../chaincode/results/04-consumption.txt)。

| 场景 | 本轮结果 |
|---|---|
| 方案 C，10 件共 190000 分 | 首笔消费等待 1 秒超时，按原 requestId 找回订单，OrgA 的创建历史与 consumeTxId 一致 |
| 撤销后重放 | 先消费后撤销 Grant，原请求仍返回同一执行和订单。改金额冲突，换请求编号被拒绝 |
| 供应商确认与证据 | 5 号 verifyOrder 在 PendingSupplier 和 Confirmed 均通过。重复确认后订单历史仅创建和确认各一次。供应商登记证据，OrgA 读到相同摘要 |
| 同一凭证、10 个并发请求 | 1 个有效订单，9 笔 MVCC_READ_CONFLICT，预算占用 190000 分。失效请求查询不到执行记录 |
| 同一授权、3 张凭证并发 | 上限 200000 分，每笔 190000 分。1 个有效订单，2 笔 MVCC_READ_CONFLICT，重读后超预算请求被拒绝 |
| 撤销凭证后消费 | PERMIT_REVOKED，未找到执行记录，预算占用为 0 |
| 回归授权侧 | `node chaincode/scripts/smoke.cjs` 通过，见 [授权回归记录](../../chaincode/results/04-auth-regression.txt) |

## 局限和后续对接

- 本次直接调用 peer CLI 和供应商核验函数，尚未验证 1 号 HTTP 网关中断重启、5 号本地 SQLite 接单或 7 号审计服务端到端流程。并发场景各预跑一轮，正式样本由 9 号另行采集。
- `npm --prefix tests test` 通过 60/61 项。[现有目录变更提醒](../../tests/scripts/selfcheck.js#L649-L656) 在 chaincode 目录存在时必然失败，需要 9 号按交付情况复核用例就绪度。未更改其脚本和判定。
- 3、4 号合并前仍需互审。网络验证记录对应本地隔离环境，临时容器和测试账本已清理。

## 2026-12-17 补充验证

基线为 `c2caa9e`，本地隔离三组织 Fabric 2.5.14 使用 `chainpermit 1.3 / sequence 1` 和 `cpnetcheck 1.0`。版本仅对应本次新建通道。见[复验命令](../../chaincode/README.md#真链复验)和[脱敏结果与交易号](../../chaincode/results/04-20261217.txt)。以下为开发预跑，formal=false。

| 检查 | 结果 |
|---|---|
| AC-06 | 复现空页缺少 metadata 时读取 bookmark 报错。修复后空账本 5 组查询返回空数组和空书签，三个服务 real 健康检查均为 200。权限过滤后仍有下一页时保留书签。 |
| 摘要交叉验证 | [自动复算](../../chaincode/test/crosscheck.test.cjs)使用 p6-loop-01 的最终快照和实际身份。planHash、permitId、payloadHash、executionId、orderId、confirmationId 与 9 号算法、归档对照表及 OrgA 审计响应逐项相同。 |
| CP-LOOP-001 | 三服务完整闭环 1 轮，30 项断言通过。使用 9 号执行器的隔离副本，仅将环境记录中的链码版本改为本次部署值。 |
| 并发与 UNKNOWN | 首笔等待 1 秒超时，原 requestId 查回。相同请求 10 笔、同凭证不同请求 10 笔、同授权 3 张凭证并发各跑一轮，分别有 9、9、2 笔 MVCC 失效。每组仅 1 笔执行、1 张订单，占用 190000 分。 |
| CP-RECOV-001 | 消费 VALID 后停止采购进程，使用同一数据库重启。3 轮均按原 requestId 取回、重放及确认。OrgA 复查每轮只有 1 条执行历史和 2 条订单历史（创建、确认）。 |

链码测试 32/32，仓库自检 61/61。模拟读冲突另覆盖余额足够时原号重试成功、余额不足拒绝、同号换凭证冲突。正式并发采样由 9 号另行组织。此次未模拟供应商进程中断，也未修改共享网络部署。
