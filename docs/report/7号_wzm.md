# 7 号 wzm · 独立审计与材料核验

本节记录截至 2026 年 12 月 16 日在主分支 `293cae7` 基础上完成的实现和本地验证。审计员可以按订单号追溯授权、审批、凭证和执行，查看历史并对照登记摘要核验文件。团队 Fabric 上的业务查询、真实停服复查和正式实验数据仍待联调。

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

在 `services/audit` 执行 [验收手册](../../services/audit/ACCEPTANCE.md)第 7 节的 `npm.cmd run check:all`。Node.js 22.24.0 的隔离副本按四份锁文件全新安装，Node.js 26.4.0 在开发目录复验。两次均开启彩色输出，通过严格类型检查、54 项审计测试、26 项链码测试、6 项联调及回放、1 项停服预演。每次共 87 项，失败、跳过和取消均为 0。见[脱敏输出](../../services/audit/results/local-2026-12-16.txt)。

| 证据 | 本地结果 |
|---|---|
| [样例回归](../../services/audit/test/day1.test.ts)与 [HTTP 测试](../../services/audit/test/day2.test.ts) | 共 25 项。重放 [16 组脱敏请求响应](../../services/audit/test/day2-examples.json)，检查权限、大小边界和错误码 |
| [关联与材料测试](../../services/audit/test/reader.test.ts) | 17 项。覆盖缺失关联、历史删除、订单串联错误、摘要不符、同类多条证据、独立查授权、索引矛盾和跨单拒绝 |
| [Gateway 测试](../../services/audit/test/orga.test.ts) | 6 项。一次性测试证书与本机 TLS 回环端点核对 SDK 签名、目标组织、参数、超时和断连，并区分链码错误。端点返回测试记录，无真实区块 |
| [导出与对比测试](../../services/audit/test/cli.test.ts) | 6 项。相同快照复用、缺少审批、不同环境混用均未通过完整性检查。采购响应金额增加 1 分，仅报告 amount 差异 |

独立启动并重启模拟 HTTP 服务，两轮均查到 190000 分和五类历史，原件、修改件和缺件依次为 MATCH、MISMATCH、MISSING。未知订单、无会话和自报角色分别为 404、401、403。独立复算[报价原件](../../services/audit/fixtures/original/quote.json)的 SHA-256 为 `b1a6c370021ba1753d53f4a93532c787e2ae27d74e397d3234ccb615e4bf747a`，与样例登记值相同。

9 号的 [CP-EVID-003 预跑记录](../../artifacts/prerun-05/CP-EVID-003/p5-cp-evid-003-001/result.json)另有 6 项断言通过，记录为 mock、formal=false、NOT_SUBMITTED。本轮本机公开配置检查通过，真实身份检查和账本探测均停在 CREDENTIALS_MISSING。真实模式下健康检查和带正确会话的订单查询都返回 503。

## 5. 业务链码、脱敏日志与停服预演

[链码交叉验证](../../services/audit/test/authorization.integration.ts)通过[内存账本](../../chaincode/test/ledger.cjs)执行主分支的 CreateGrant、ApprovePlan、IssuePermit、ConsumePermitAndCreateOrder、ConfirmOrder 和 RegisterEvidence。审计身份直接使用 QueryOrder 与 QueryExecutionById，ListRecords 仅用于健康探测。HTTP 经本机 TLS 回环、Gateway SDK 签名和链码处理，覆盖全部九个只读方法。测试没有生成区块或执行真实背书与提交校验。

确认订单金额为 190000 分。授权、审批、凭证、执行、订单各有 2、2、2、1、2 条历史。消费前撤销时，未发现执行和订单，预算占用为零。消费后撤销时，重放原请求仍可读原单，预算占用不变。不同请求再次消费同一凭证被拒绝。双订单测试验证了跨订单核验不返回对方摘要。登记冲突未覆盖原文件摘要，三类材料覆盖了原件、修改件、缺件、空文件和二进制样例。

[日志回放](../../services/audit/test/fabric-log.integration.ts)使用 [4 号真实网络的脱敏输出](../../chaincode/results/04-consumption.txt)。QueryOrder 和 QueryApproval 的记录来自供应商，其他读数来自审计员。只在测试中用公开身份映射解析日志别名，复算执行号。五类对象一致，执行和订单分别有 1、2 条历史，其余三类历史未随该笔日志提供，均标入 missing。按[原脚本](../../chaincode/scripts/consume-smoke.cjs#L97-L102)复算 requestId 样例字节，与 ListEvidence 中的执行日志登记摘要相符。日志没有 QueryEvidence 回包，正式业务原件仍待实查。

[停服预演](../../services/audit/test/offline.integration.ts)在随机回环端口启动 1 号采购应用，使用 mock 模式和临时 SQLite。采购健康检查依次为 200、连接被拒绝、200。停止期间，5 号 verifyOrder 和 7 号 HTTP 从内存账本分别复查同一确认订单，五类历史齐全，原件为 MATCH，停服前后两次独立采集无差异。订单由测试直接调用业务链码创建。此次未覆盖团队实际采购写入、生产证书、独立物理节点、区块提交及供应商落库。该预演不计入 CP-OFFLINE-001 正式轮次。

8 号[健康检查客户端](../../web/src/api/health.ts)在直连模式下能读取本机审计服务的 mock 成功结果和 real 缺凭据时的错误详情。浏览器跨域预检请求返回 204。页面的订单追溯和材料上传仍需 8 号接入。9 号独立自检的就绪度提醒和 Windows 换行问题详见[验收手册第 8 节](../../services/audit/ACCEPTANCE.md#8-额外复核与-9-号交接)。

## 6. 真实验收待补证据

| 实验 | 协作与条件 | 留存材料 |
|---|---|---|
| 真实订单闭环 | 2 号确认 OrgA 身份及业务链码部署，1、3、4、5 号提供同一笔已提交、已确认订单 | 各对象编号、交易验证结果、实际查询来源及历史 |
| CP-EVID-001 至 003 | 与 3、5、9 号使用同一证据编号和原始文件 | 原件、修改件、缺件结论与错误响应，按轮次记录 |
| CP-OFFLINE-001 | 由采购端负责人停止应用，5、7 号独立复查，9 号记录停服与恢复 | 同一订单的两次独立采集、差异清单、停服证据和节点状态 |

正式实验按[用例索引](../../tests/cases/case-index.md)和[归档规范](../../tests/README.md)留存脱敏结果。每轮记录真实版本、模式、订单编号、时间、验证结果和异常。没有完成的轮次留待实测，避免把模拟预跑计入成功率。
