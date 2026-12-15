# 7 号 wzm · 独立审计与材料核验

本节记录截至 2026 年 12 月 15 日在主分支 `d8b878b` 基础上完成的实现和本地验证。审计员可以按订单号追溯授权、审批、凭证和执行，查看历史并对照登记摘要核验文件。团队 Fabric 上的业务查询、真实停服复查和正式实验数据仍待联调。

## 1. 审计数据来源

审计服务监听 3103 端口，只向 auditor 会话提供三个 [A6 接口](../api-contract.md#L141-L155)。调用方只能指定订单号、证据编号和可选的文件原始字节。身份由服务端配置绑定。服务拒绝由客户端选择角色、签名者和参考摘要。

在真实模式下，[连接模块](../../services/audit/src/orga.ts)根据 [OrgA 连接配置](../../network/connections/orga.json)与[身份映射](../../network/identities/identity-map.json)读取本机对应凭据。加载时核对证书摘要、有效期与密钥配对。首次发起查询时，通过自检链码 cpnetcheck 的 WhoAmI 核对 MSP、证书身份和 auditor 属性。随后使用 Gateway 的 Evaluate 只读调用，目标组织限定为 OrgAMSP。审计服务没有提交交易的入口。

该路径不读取采购数据库，也不依赖采购应用提供订单。当前拓扑中 OrgA 只有一台 peer，响应中的 peerAlias 来自该连接配置，checkedAt 记录本次查询时间。限定组织和记录别名无法替代独立的节点执行证明。联合实验还需保存当时的网络拓扑、节点日志和采购应用停服证据。

## 2. 如何从一笔订单追到人工批准

[查询实现](../../services/audit/src/reader.ts)先读取 Order。凭订单中的 executionId、permitId 和方案中的 grantId，查询执行、凭证和授权。QueryExecutionById 返回两项，必须检查附带的订单与首次查询的订单一致。再通过执行记录或凭证中的 approvalId 查询审批。

服务依据 [B2.4](../api-contract.md#L214-L232) 复算方案摘要与消费摘要，核对订单、执行、凭证、审批之间的编号、金额、供应商、身份和摘要。每类对象分别调用 QueryHistory，保留 peer 返回的顺序以及删除项。订单不存在返回 404，已有订单缺少关联时保留现有对象，对缺项返回 null 和 missing。网络故障、结构错误或跨对象关联矛盾会阻止返回看似完整的成功结果。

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

在 `services/audit` 执行 [验收手册](../../services/audit/ACCEPTANCE.md)第 1 至 4 节。Node.js 22.24.0 的隔离副本从待提交文件和锁文件干净安装，Node.js 26.4.0 在开发目录复验。两者均开启彩色输出，通过严格类型检查及 50 项测试，失败、跳过和取消均为 0。

| 证据 | 本地结果 |
|---|---|
| [样例回归](../../services/audit/test/day1.test.ts)与 [HTTP 测试](../../services/audit/test/day2.test.ts) | 共 25 项。重放 [16 组脱敏请求响应](../../services/audit/test/day2-examples.json)，检查权限、大小边界和错误码 |
| [关联与材料测试](../../services/audit/test/reader.test.ts) | 14 项。覆盖缺失关联、历史删除、订单串联错误、摘要不符、同类多条证据、独立查授权、索引矛盾和跨单拒绝 |
| [Gateway 测试](../../services/audit/test/orga.test.ts) | 6 项。一次性测试证书与本机 TLS 回环端点核对 SDK 签名、目标组织、参数、超时和断连，并区分链码错误。端点返回测试记录，无真实区块 |
| [导出与对比测试](../../services/audit/test/cli.test.ts) | 5 项。相同快照复用、缺少审批、不同环境混用均未通过完整性检查。采购响应金额增加 1 分，仅报告 amount 差异 |

独立启动并重启模拟 HTTP 服务，两轮均查到 190000 分和五类历史，原件、修改件和缺件依次为 MATCH、MISMATCH、MISSING。未知订单、无会话和自报角色分别为 404、401、403。独立复算[报价原件](../../services/audit/fixtures/original/quote.json)的 SHA-256 为 `b1a6c370021ba1753d53f4a93532c787e2ae27d74e397d3234ccb615e4bf747a`，与样例登记值相同。

9 号的 [CP-EVID-003 预跑记录](../../artifacts/prerun-05/CP-EVID-003/p5-cp-evid-003-001/result.json)另有 6 项断言通过，记录为 mock、formal=false、NOT_SUBMITTED。本轮本机公开配置检查通过，真实身份检查和账本探测均停在 CREDENTIALS_MISSING。真实模式下健康检查和带正确会话的订单查询都返回 503。

## 5. 与 3 号的模块兼容性验证

另在隔离目录编译了 [3 号 2ba150c](https://github.com/lpq1104/ChainPermit/commit/2ba150c7e70b884829022c4671e36003b4b8cf85) 的授权链码，其 14 项测试通过。随后从 7 号模块执行[交叉验证](../../services/audit/test/authorization.integration.ts)。3 号内存账本实际执行了 QueryGrant、QueryApproval、QueryPermit、QueryHistory、ListRecords、ListEvidence 和 QueryEvidence。验证了审计身份不能登记，供应商登记后可核验原件、修改件、缺件及无登记情形。

4 号的两个单查入口尚未出现在该版本。交叉验证仅在测试中用 ListRecords 的结果组装 QueryOrder 和 QueryExecutionById 响应。消费由内存样例模拟，执行与订单没有对应历史，审计输出如实记录 `history:Execution` 和 `history:Order`。此项验证独立于前述 50 项本地测试。团队节点上的授权实查可先运行 `npm run check:grant -- <grantId>`，具体命令及条件见验收手册。

## 6. 真实验收待补证据

| 实验 | 协作与条件 | 留存材料 |
|---|---|---|
| 真实订单闭环 | 2 号确认 OrgA 身份及业务链码部署，1、3、4、5 号提供同一笔已提交、已确认订单 | 各对象编号、交易验证结果、实际查询来源及历史 |
| CP-EVID-001 至 003 | 与 3、5、9 号使用同一证据编号和原始文件 | 原件、修改件、缺件结论与错误响应，按轮次记录 |
| CP-OFFLINE-001 | 由采购端负责人停止应用，5、7 号独立复查，9 号记录停服与恢复 | 同一订单的两次独立采集、差异清单、停服证据和节点状态 |

正式实验按[用例索引](../../tests/cases/case-index.md)和[归档规范](../../tests/README.md)留存脱敏结果。每轮记录真实版本、模式、订单编号、时间、验证结果和异常。没有完成的轮次留待实测，避免把模拟预跑计入成功率。
