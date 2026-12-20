# 5号供应商测试记录

2026 年 12 月 13 日，macOS arm64，Node 22.24.0。使用 f44d558 的共享采购样例和采购端，供应商在隔离目录重新安装锁定依赖并执行。命令均退出 0。

| 检查 | 执行结果 |
|---|---|
| 供应商 npm ci --ignore-scripts 和 npm test | TypeScript 编译通过，17 项通过，0 失败，0 跳过 |
| 采购端 npm ci --ignore-scripts 和 npm test | 原有 19 项全部通过，未改动采购端 |
| npm run test:procurement | 使用采购端的 createPlanSources 通过 HTTP 读取四份报价，与共享样例逐字段相同。v2 缺失返回 NOT_FOUND，真实采购模式拒收模拟响应 |
| node dist/src/main.js 临时端口 | mock 健康检查和 C 报价均为 200，未配置 OrgS 的 real 模式分别返回 503 |

## 可重复的故障验证

以下交易结果由 test/ledger.test.ts 注入测试对象，仅验证服务端逻辑。生产启动入口不加载该对象。

- 核对 C6 的确定性 ID、消费摘要与确认 ID。替换供应商、金额、交易关联、批准快照或调用者，均未接单。
- 对同一笔订单并发 8 次，只提交 1 次，SQLite 仅接单 1 次。确认重放返回原结果。
- UNKNOWN 和提交响应丢失时返回 202，接单数为 0。关闭并重新打开文件数据库，查到有效结果才补单，累计提交仍为 1 次。
- 模拟 INVALID 时返回 409，接单数为 0。显式重试先核验订单，保留旧操作的失败记录。
- 首屏为空且有后续页时继续查询。有效确认缺少本地记录时补入一次。回读暂时失败后可通过原操作恢复。
- 证据准备失败后原文件仍在。重启后可核对原始字节，同 ID 不同元数据或字节报冲突。拒绝自填摘要、非法 Base64 和超过限额的文件。
- 未验证真实背书、上链、故障注入及跨组织审计。待 2、3、4 号交付后，按公共验收矩阵与 9 号复跑，并保留实际 operationId、txId 和脱敏结果。

## 2 号网络配置的兼容性

将 PR #4 的 a6fe0f0 版本中两份公开 JSON 放入临时目录，执行 npm run check:profile。解析得到 OrgSMSP、chainpermit 通道和同名业务链码，节点别名为 peer0.orgs.example.com。检查仅读取 JSON，未连接网络、未读取私钥或运行其他组员的部署脚本。

## 12 月 16 日真实网络预跑

基线 `71baece`。供应商、网络和业务链码与 `65ed3fd` 一致。macOS arm64、Node 22.24.0、Fabric peer 与 orderer 2.5.14、Fabric CA 1.5.22、LevelDB。在独立本机网络签发四个测试身份，OrgP、OrgS、OrgA 各一个 peer。通过通道 `chainpermit` 部署业务链码 1.1 / sequence 1，写入要求 OrgP 和 OrgS 共同背书。

本轮采用临时副本和 Fabric 内置的外部链码服务构建器（CCaaS），三个 peer 各连一个独立 Node 链码进程，执行合并后的业务实现。端口只绑定回环地址。未挂载宿主 Docker 套接字，未改 Docker 守护进程。身份、TLS、签名、背书、排序及提交均使用真实 Fabric 组件。环境与 2 号默认 Docker 构建路径有差异。未连接小组共享网络，未用付费模型，未计入正式实验。

[订单与交易号记录](live-results.json)中三组预跑相互独立。

| 场景 | 实际操作与观察 |
|---|---|
| live | 用链码脚本中的授权、审批、发证、消费步骤创建新订单，运行[本地验证脚本](../scripts/check-live.mjs)。8 条路由均走真实 HTTP。缺令牌 401、agent 确认 403、确认参数多余 400。确认和证据写入均为 VALID。关闭再打开连接和库，前后各并发重复确认 8 次，返回同一交易号，同一订单各查到一行。证据同内容重试返回原交易，改内容 409，原字节和摘要仍相同。OrgA 独立回读核对摘要与交易号。 |
| crash | 对另一笔订单启动 `dist/src/main.js`，发起确认。SQLite 首次出现 PENDING 后约 400 毫秒终止本次测试子进程，未取得 HTTP 成功响应。进程停机期间，OrgA 查到 Confirmed 和原交易号，本地接单数为 0。使用原库和相同 OrgS 身份重新启动两次，分别检查恢复扫描、原操作、订单与重放。两次均为 VALID，原交易号不变，接单数为 1。临时停止 OrgP peer 后，供应商 GET 仍能从 OrgS 核对订单、执行与批准快照。随后恢复节点。 |
| p51-loop-01 | 在采购、供应商和审计服务均为 real 时，从 tests 执行 `node scripts/run-loop.js --batch prerun-51 --rounds 1`。30 个断言通过，重试沿用原执行和订单，授权预算使用 190000 分，OrgA 五类历史齐全。另以本轮订单号直接查询供应商 SQLite，确认操作 VALID、交易号一致、接单行数为 1。 |

上述 live、crash 的 OrgA 订单历史分别只有创建和确认两次。中断实验的首次外部查询工具未找到本机 Docker 上下文，恢复 CLI 上下文后，保持供应商停机再次查询，确认链上已生效、本地尚未接单，之后才启动恢复。

### 其余检查及未覆盖项

- 供应商 `npm test` 17 项、链码 `npm test` 26 项、tests 自检 61 项通过。供应商 `npm run check:profile` 和 `npm run test:procurement` 通过。采购侧测试首次停在超时用例，结束该测试后独立重跑 52 + 5 项通过。未确定首次停滞原因。
- 从 8 号前端调用 `fetchHealth('supplier')`，有订单时返回 200、real、OrgS 和 SQLite 均为 UP。检查了允许来源的 CORS 响应。未验证浏览器端完整订单操作。
- 本地空账本的 `ListRecords` 返回内部错误，供应商健康检查据实返回 503。确认有订单后查询正常，按每页一条可遍历三笔订单。空账本问题仍需链码侧复核。
- 仅验证本地真实交易和单次故障恢复。未做正式多轮统计、跨主机验收或真实 INVALID 故障注入。没有提交令牌、私钥、数据库和原始网络日志。

## 12 月 17 日接口样例与空账本复验

基线 `461f217`，macOS arm64、Node 22.24.0、Fabric 2.5.14、LevelDB。本轮沿用隔离三组织开发网络的构建方式，在全新通道部署本次业务链码（CCaaS 1.2 / sequence 1）和 cpnetcheck 1.0 / sequence 1。部署版本以本轮实际提交为准。未向共享环境写入，未使用模型。

### AC-01 离线样例

在 `services/supplier` 下执行 `npm ci --ignore-scripts` 和 `npm test`，18 项通过、0 跳过。新增用例通过回环 HTTP 发起 [25 组请求](../examples/http.json)，覆盖成功、参数错误、无令牌、越权、重放、同编号不同内容、依赖故障和三种交易状态。逐项比对角色、方法、路径、请求体、状态码及响应体，替换动态编号时保留跨请求引用关系。生产模式和存储逻辑保持原样。

在临时副本分别改错 UNKNOWN 操作号、将冲突响应改成 200、删掉无令牌样例，定向测试均退出 1。恢复后两次执行下列命令，均通过。

```sh
node --test --test-name-pattern=AC-01 dist/test/ledger.test.js
```

另在已构建的模块上运行采购侧报价核对 `node scripts/check-procurement.mjs` 和 Agent 目录的 `node --test test/quotes.integration.mjs`，后者 4 项通过，均未请求模型。链码单测 32 项，tests 自检 61 项，均通过。

### AC-04 和 AC-06 真实服务

先启动采购、供应商和审计服务，分别使用本机签发的 OrgP、OrgS 和 OrgA 业务身份，全部设为 real。以下为有顺序要求的独立开发链预跑。每次使用新批次编号，不能覆盖旧结果。

1. 在首笔业务写入前，从仓库根目录执行 `node chaincode/scripts/check-empty.cjs`。主管和代理查询 Grant，供应商和审计查询 Order，审计查询 Execution。五次均得到空数组和空书签。三个服务的健康检查均返回 200，供应商启动恢复没有待处理项。昨日空账本 503 在本轮未复现。
2. 在 tests 下执行 `node scripts/run-loop.js --batch prerun-71 --rounds 1`，30 条断言通过。按订单号直接检查供应商 SQLite，确认操作 VALID 且交易号一致，接单行数为 1。
3. 使用 `chaincode/scripts/consume-smoke.cjs` 中的准备与消费步骤创建三笔独立待确认订单。第一笔执行 README 的 `check-live.mjs`，覆盖 8 条业务路由。重新打开本地库和 Gateway 前后分别重放 8 次，接单数始终为 1。证据原文、重放和同 ID 冲突均符合预期。
4. 第二笔将供应商进程的 `COMMIT_WAIT_MS` 设为 550，出块超时为 2 秒。首次确认和立即重放均为 202，操作号与交易号相同，本地接单数为 0。等待 2.8 秒后查询原操作，状态 VALID，接单数为 1。再次确认返回原交易号。
5. 第三笔先由同一开发链授权供应商提交确认，在出块前同时通过 HTTP 确认该订单。HTTP 交易返回 409、COMMIT_INVALID、MVCC_READ_CONFLICT，此时本地接单数为 0。独立确认先发交易已有效后重试，回读胜出交易并接单一次。原操作仍为 INVALID。

[脱敏实测摘要](http-recheck-20261217.json) 中的 `operationId` 指本次 HTTP 操作，`confirmTxId` 指链上最终有效的确认，冲突场景另列失败交易号。用 OrgA 对照四笔订单的创建、确认交易号，历史均为两条，每笔对应的授权预算使用 190000 分。另核对第一笔独立订单的证据摘要。上述为本机预跑，尚未经过 9 号独立复核，未计正式实验轮数。

## 12 月 19 日供应商工作台刷新恢复

基线 `45fb1f5`。使用该版本的 web 原代码、Node 22.24.0 供应商服务、SQLite 及独立三组织 Fabric 2.5.14 网络。业务链码使用 CCaaS 1.3 / sequence 1。通过测试身份进行真实背书与提交，未调用 AI。订单仅用于本地模拟业务。

### 复现与对照

用 `chaincode/scripts/consume-smoke.cjs` 中的准备与消费步骤生成独立的 PendingSupplier 订单。按供应商 README 加载 OrgS 身份，配置允许的本地工作台来源。前端以 `VITE_USE_MOCK=false` 构建，供应商会话只用于此次本地测试。浏览器进入 `/supplier` 查看健康、输入订单号、查询并确认。通过服务端 HTTP 方法与状态、按订单过滤的 SQLite 记录及 OrgA 查询交叉核对。

| 场景 | 页面和请求 | 本地及链上核对 |
|---|---|---|
| 修复前 | 设置 `COMMIT_WAIT_MS=550`。确认返回 202 和操作号。等链上确认后直接刷新，页面只查询原订单，显示已确认并清除待查入口 | 操作仍为 UNKNOWN，本地接单 0 条。之后重新启动服务，原恢复扫描补齐 1 条 |
| 修复后正常确认 | 等待时限 12000 毫秒，POST 返回 200。刷新后确认按钮禁用 | 同一交易号，VALID，接单 1 条 |
| 修复后超时刷新 | 等待时限 550 毫秒，出块时限 2 秒。POST 返回 202。待链上确认后连续刷新两次，只有两次订单 GET，没有再次提交或查询操作 | 刷新前 UNKNOWN、0 条，刷新后原操作 VALID、1 条。此次恢复期间未重启服务 |
| 手工查询 | 联调中另用独立订单触发 202，点击“查询确认结果”两次。第一次仍在待查，第二次显示原操作 VALID 并回读订单 | 只提交一次，本地接单 1 条 |

[三组关键对照的脱敏记录](browser-recovery.json)保留订单号、交易号、HTTP 顺序和本地结果。各订单由 OrgA 独立回读，创建和确认各一笔，每笔对应授权的预算占用均为 190000 分。手工查询场景为联调期间补测，未计入三组对照。

### 自动化回归

在 `services/supplier` 执行 `npm ci --ignore-scripts`、`npm test`。旧逻辑复现超时刷新漏单、缺失证明时错误放行及竞争确认未恢复，三项新增测试失败。初步修正后补测竞争交易的证明暂不可用，发现提前结束原操作会导致下次查询无法恢复。当前逻辑先核验实际确认并完成幂等接单，再分别处理原交易。最终 23 项通过，0 失败，0 跳过。测试节点覆盖竞争与依赖故障，未在本轮浏览器中注入并发故障。

## 12 月 20 日同机真实模式启动复核

[给 9 号的启动清单](../REAL.md)使用默认端口 3102。基线 `967f2ac`，macOS arm64、Node 22.24.0、Fabric 2.5.14。隔离网络按 12 月 16 日记录的 CCaaS 路径运行，业务链码 1.3 / sequence 1，cpnetcheck 1.0 / sequence 1。网络、链码及供应商程序源自 `b642d55`，这些目录到 `967f2ac` 无变动。使用本机签发的临时身份和独立 SQLite 库。没有使用团队共享网络、模型密钥或正式实验额度。

从 services/supplier 执行 `npm ci --ignore-scripts`、`npm test` 和 `npm run check:profile`。24 项测试通过，0 失败、0 跳过。新增回环测试覆盖模式不一致、服务名不符、缺少依赖、错误状态、重定向、错误正文和非法端口。公开配置检查返回 5号 public mapping OK。

在独立副本中分别启动下列配置，各次切换均停止前一次进程。有服务的场景先执行 `npm start`，再在另一终端运行 `npm run check:real`。以下退出码属于检查命令。

| 条件 | GET /health | 退出码和观察 |
|---|---|---|
| 服务尚未启动 | 无连接 | 1，提示核对本机端口 |
| mock | 200，orgS 为 NOT_CONFIGURED | 1，拒绝模拟模式 |
| real，留空 ORGS_KEY_PATH | 503，orgS 为 NOT_CONFIGURED | 1，提示配置缺失 |
| real，OrgS 指向无监听端口 | 503，orgS 为 DOWN | 1，提示节点不可用 |
| real，连接本地 OrgS | 200，sqlite 与 orgS 均 UP | 0，输出 SUPPLIER_READ_READY，启动恢复 deferred 为 0 |

另外以临时 agent 会话查询 quote_C/v1，金额为 190000 分。使用 `967f2ac` 的采购和 Agent 代码重建后，同时启动 3101 和 3102，两个健康端点均返回 200、real。供应商和 Agent 各自的 `npm run check:real` 均退出 0。Agent 预检未发起模型调用。本次只核对启动与读取，未发起业务写交易。正式实验需在实际网络确认背书、交易结果及接单唯一性。
