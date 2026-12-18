# 7 号 wzm · 独立审计与材料核验

截至 2026 年 12 月 17 日，基于主分支 `55e3ff8`，审计员已能通过 OrgA 的 peer 按订单号追溯授权、审批、凭证和执行，核对历史、交易状态与证据摘要。单机真实 Fabric 完成三轮闭环和采购停服预跑，三笔订单均已确认，21 笔关联写入均为 VALID。正式实验按团队批次另行统计。

## 1. 审计数据来源

审计服务监听 3103 端口，只向 auditor 会话提供三个 [A6 接口](../api-contract.md#L141-L155)。调用方只能指定订单号、证据编号和可选的文件原始字节。身份由服务端配置绑定。服务拒绝由客户端选择角色、签名者和参考摘要。

在真实模式下，[连接模块](../../services/audit/src/orga.ts)根据 [OrgA 连接配置](../../network/connections/orga.json)与[身份映射](../../network/identities/identity-map.json)读取本机对应凭据。加载时核对证书摘要、有效期与密钥配对。首次发起查询时，通过自检链码 cpnetcheck 的 WhoAmI 核对 MSP、证书身份和 auditor 属性。随后使用 Gateway 的 Evaluate 只读调用，目标组织限定为 OrgAMSP。审计服务没有提交交易的入口。

该路径不读取采购数据库，也不依赖采购应用提供订单。当前拓扑中 OrgA 只有一台 peer，响应中的 peerAlias 来自该连接配置，checkedAt 记录本次查询时间。限定组织和记录别名无法替代独立的节点执行证明。联合实验还需保存当时的网络拓扑、节点日志和采购应用停服证据。

## 2. 如何从一笔订单追到人工批准

[查询实现](../../services/audit/src/reader.ts)先读取 Order。凭订单中的 executionId、permitId 和方案中的 grantId，查询执行、凭证和授权。QueryExecutionById 返回两项，必须检查附带的订单与首次查询的订单一致。再通过执行记录或凭证中的 approvalId 查询审批。

服务依据 [B2.4](../api-contract.md#L214-L232) 复算方案摘要与消费摘要，核对订单、执行、凭证、审批之间的编号、金额、供应商、身份和摘要。独立复算凭证、执行、订单和确认编号，检查授权允许的供应商与动作、已用预算范围，以及发证、消费和确认的交易号。授权可能在后续被撤销或有其他消费，因此不会强制其最后一次写入等于当前订单的消费交易。每类对象分别调用 QueryHistory，保留 peer 返回的顺序以及删除项。订单不存在返回 404，已有订单缺少关联时保留现有对象，对缺项返回 null 和 missing。网络故障、结构错误或跨对象关联矛盾会阻止返回看似完整的成功结果。

多次 Evaluate 不构成单个区块上的原子快照。若查询期间发生供应商确认等并发更新，应重查并对照交易号与历史。记录内的交易号只作定位线索，交易有效性以网络的提交验证证据为准。

## 3. 材料核验能说明什么

ListEvidence 逐条返回报价快照、智能体轨迹和执行日志的登记信息。没有登记的类别单独列出。REGISTERED 代表已存在参考摘要，实际比对需要提供文件。审计端从 QueryEvidence 读取对应订单的 sha256，对上传内容进行严格 Base64 解码，直接对解码后的原始字节计算 SHA-256，不解析和重新序列化 JSON。

| 观察 | 返回 | 可支持的结论 |
|---|---|---|
| 两个摘要相等 | MATCH | 提交的文件字节与登记摘要相符 |
| 两个摘要不同 | MISMATCH | 文件内容与登记摘要不一致，换行等字节差异也会影响结果 |
| 没有登记或没有提供文件 | MISSING | 通过 EVIDENCE_NOT_REGISTERED 或 CONTENT_NOT_PROVIDED 区分原因 |
| 证据属于其他订单 | 404 | 不返回其他订单的摘要或证据 |
| 网络不可用 | 503 | 暂时无法作出判断 |

摘要比对无法单独证明报价内容属实、登记前没有被更改或供应商实际履约。方案摘要绑定业务字段，文件摘要绑定原始字节，两者用途不同。

## 4. 本地验证记录

在 `services/audit` 执行[验收手册](../../services/audit/ACCEPTANCE.md)第 7 节的 `npm.cmd run check:all`。Node.js 22.24.0 在独立副本按四份锁文件全新安装，Node.js 26.4.0 在开发目录复验。两次均开启彩色输出，通过严格类型检查、56 项审计测试、32 项链码测试、9 项联调及回放、1 项停服预演。每次共 98 项，失败、跳过和取消均为 0。团队自检均通过 61/61。

| 证据 | 本地结果 |
|---|---|
| [样例回归](../../services/audit/test/day1.test.ts)与 [HTTP 测试](../../services/audit/test/day2.test.ts) | 共 26 项。重放 [16 组脱敏请求响应](../../services/audit/test/day2-examples.json)，检查权限、大小边界和错误码 |
| [关联与材料测试](../../services/audit/test/reader.test.ts) | 17 项。覆盖缺失关联、历史删除、订单串联错误、摘要不符、同类多条证据、独立查授权、索引矛盾和跨单拒绝 |
| [Gateway 测试](../../services/audit/test/orga.test.ts) | 6 项。一次性测试证书与本机 TLS 回环端点核对 SDK 签名、目标组织、参数、超时和断连，并区分链码错误。端点返回测试记录，无真实区块 |
| [导出与对比测试](../../services/audit/test/cli.test.ts) | 6 项。相同快照复用、缺少审批、不同环境混用均未通过完整性检查。采购响应金额增加 1 分，仅报告 amount 差异 |
| [提交结果解析](../../services/audit/test/transaction.test.ts) | 1 项。用人工构造的 Protobuf 检查无效交易、背书组织缺失、交易号、方法、输入、通道和链码不符时的拒收行为 |

独立启动并重启模拟 HTTP 服务，两轮均查到 190000 分和五类历史，原件、修改件和缺件依次为 MATCH、MISMATCH、MISSING。未知订单、无会话和自报角色分别为 404、401、403。独立复算[报价原件](../../services/audit/fixtures/original/quote.json)的 SHA-256 为 `b1a6c370021ba1753d53f4a93532c787e2ae27d74e397d3234ccb615e4bf747a`，与样例登记值相同。

9 号的 [CP-EVID-003 预跑记录](../../artifacts/prerun-05/CP-EVID-003/p5-cp-evid-003-001/result.json)另有 6 项断言通过，记录为 mock、formal=false、NOT_SUBMITTED。12 月 16 日未安装身份时，真实身份检查和账本探测均报告 CREDENTIALS_MISSING。12 月 17 日使用隔离开发身份通过了真实查询，见第 6 节。

## 5. 业务链码、脱敏日志与停服预演

[链码交叉验证](../../services/audit/test/authorization.integration.ts)通过[内存账本](../../chaincode/test/ledger.cjs)执行主分支的 CreateGrant、ApprovePlan、IssuePermit、ConsumePermitAndCreateOrder、ConfirmOrder 和 RegisterEvidence。审计身份直接使用 QueryOrder 与 QueryExecutionById，ListRecords 仅用于健康探测。HTTP 经本机 TLS 回环、Gateway SDK 签名和链码处理，覆盖全部九个只读方法。测试没有生成区块或执行真实背书与提交校验。

确认订单金额为 190000 分。授权、审批、凭证、执行、订单各有 2、2、2、1、2 条历史。消费前撤销时，未发现执行和订单，预算占用为零。消费后撤销时，重放原请求仍可读原单，预算占用不变。不同请求再次消费同一凭证被拒绝。双订单测试验证了跨订单核验不返回对方摘要。登记冲突未覆盖原文件摘要，三类材料覆盖了原件、修改件、缺件、空文件和二进制样例。

[日志回放](../../services/audit/test/fabric-log.integration.ts)使用 [4 号真实网络的脱敏输出](../../chaincode/results/04-consumption.txt)。QueryOrder 和 QueryApproval 的记录来自供应商，其他读数来自审计员。只在测试中用公开身份映射解析日志别名，复算执行号。五类对象一致，执行和订单分别有 1、2 条历史，其余三类历史未随该笔日志提供，均标入 missing。按[原脚本](../../chaincode/scripts/consume-smoke.cjs#L97-L102)复算 requestId 样例字节，与 ListEvidence 中的执行日志登记摘要相符。日志没有 QueryEvidence 回包，正式业务原件仍待实查。

[停服预演](../../services/audit/test/offline.integration.ts)在随机回环端口启动 1 号采购应用，使用 mock 模式和临时 SQLite。采购健康检查依次为 200、连接被拒绝、200。停止期间，5 号 verifyOrder 和 7 号 HTTP 从内存账本分别复查同一确认订单，五类历史齐全，原件为 MATCH，停服前后两次独立采集无差异。订单由测试直接调用业务链码创建。此次未覆盖团队实际采购写入、生产证书、独立物理节点、区块提交及供应商落库。该预演不计入 CP-OFFLINE-001 正式轮次。

8 号[健康检查客户端](../../web/src/api/health.ts)在直连模式下读到本机审计服务的 real、fabric.status=UP。三个 A6 路径对已配置来源的跨域预检均返回 204，未配置来源没有获得许可。当前[审计页面](../../web/src/views/AuditView.vue)仍需 8 号接入订单追溯和材料上传。健康客户端将依赖声明为数组，实际响应是以 fabric 为键的对象，接入时需对齐类型。

## 6. 单机真实 Fabric 验证

采用独立目录、全新测试身份、一个排序节点和三个组织各一台 peer。Fabric 2.5.14，CA 1.5.22。各组织通过 CCaaS 运行自检和业务链码，业务版本 1.1，sequence 1。OrgA 的 WhoAmI 核对身份及 auditor 属性后，使用自己的证书和 peer 查询。三组织复核时高度均为 30，末块散列一致。

[本机记录](../../services/audit/results/fabric-2026-12-17.json)按轮列出订单号、交易号、停机和恢复时间、原件及两次快照的摘要。9 号闭环脚本创建三笔新订单，每轮 30 项断言通过，金额均为 190000 分。五类历史分别为 2、2、2、1、2 条。另用[归档复核](../../services/audit/test/archive.ts)核对仓库中的 prerun-06、09，并拒收 10、11、12 三轮失败归档。

[交易复核脚本](../../services/audit/test/check-commits.ts)通过 OrgA 的 QSCC 查询已提交交易，核对通道、链码、方法和关键输入。每轮五笔业务写入和两笔材料登记均为 VALID，均包含 OrgPMSP 和 OrgSMSP 的背书。三个订单上的登记权限模拟均返回 FORBIDDEN，未提交写交易。交易复核依赖节点保存的验证码，没有在客户端重新验签。

采购端和供应商端分别为同一订单登记报价原件，三个订单共六笔登记。原件核验为 MATCH，改变首字节的一位后为 MISMATCH。省略材料和没有登记两种情况均为 MISSING，原因不同。两登记端对坏编码、超限、同编号改件分别返回 400、413、409，重试后登记仍唯一，下载内容与原件相同。跨订单核验返回 404。

三次停止并恢复本机采购应用。每次在查询前后分别确认采购端口拒绝连接，期间 OrgS 独立查到同一确认订单，OrgA 重查五类历史、材料登记及原件，严格对比均无变化。另将采购响应副本金额增加 1 分，只检出 amount 差异，没有更改数据库。短暂停止 OrgA peer 时，三组健康检查、订单、清单和文件核验均返回 503，恢复后再次核验均为 MATCH。

另按 CP-HEALTH-001 对 OrgA peer 独立执行三轮停机与恢复。每轮审计健康状态均为 200、503、200。停机期间订单、登记清单和核验都报告 DEPENDENCY_UNAVAILABLE，恢复后原件为 MATCH。同期 mock 服务将 Fabric 标注为 NOT_CONFIGURED。

## 7. 团队正式实验

以上单机记录为 `formal=false`。各组织使用不同身份和进程，但共享一台宿主机。正式实验还需在团队选定的环境、批次和证据目录中完成下表协作。

| 实验 | 协作与条件 | 留存材料 |
|---|---|---|
| 真实订单闭环 | 2 号确认 OrgA 身份及业务链码部署，1、3、4、5 号提供同一笔已提交、已确认订单 | 各对象编号、交易验证结果、实际查询来源及历史 |
| CP-EVID-001 至 003 | 与 3、5、9 号使用同一证据编号和原始文件 | 原件、修改件、缺件结论与错误响应，按轮次记录 |
| CP-OFFLINE-001 | 由采购端负责人停止应用，5、7 号独立复查，9 号记录停服与恢复 | 同一订单的两次独立采集、差异清单、停服证据和节点状态 |

正式实验按[用例索引](../../tests/cases/case-index.md)和[归档规范](../../tests/README.md)留存脱敏结果。每轮记录真实版本、模式、订单编号、时间、验证结果和异常。没有完成的轮次留待实测，避免把模拟预跑计入成功率。
