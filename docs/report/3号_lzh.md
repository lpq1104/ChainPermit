# 3 号 lzh · 授权审批与发证链码

2026-12-15，基于主分支 d8b878b。以下为模块自测及独立网络验证，未计入 9 号正式实验。

## 实现范围

[TypeScript 链码](../../chaincode/src/index.ts) 提供授权创建与撤销、完整快照审批、发证与撤证、授权侧单查、列表和历史，以及证据登记、单查和按订单列举。共享类型、金额校验、确定性 ID、复合键与摘要见 [shared/chainpermit.ts](../../shared/chainpermit.ts)。

链码从签名者证书读取真实 DN、MSP、cp.role 和 cp.supplierId，核对打包时读取的受控身份表。主管只能管理自己创建的授权及其子对象。审批逐项校验 PlanSnapshot，按契约固定顺序重算 SHA-256，再校验任务、授权、供应商、动作和可用预算。审批及发证不占用预算。

发证以 approvalId 派生 permitId，并读取审批、授权与目标凭证。在同一交易写入凭证和审批关联，竞争提案通过 Fabric 的版本校验裁决。原凭证存在时返回其当前状态。重复创建只比较原始不可变输入，保留 budgetUsed、关联 ID、撤销和消费结果。撤销后拒绝新审批和新发证。

证据登记从订单沿 Execution、Permit、Approval 追溯至 Grant，并检查签名者是否为所属主管或对应供应商。登记主键与订单索引同交易保存。链上仅记录摘要和关联信息，文件由链下服务保存及核对。

## 环境与方法

- Windows、WSL2 Ubuntu、Docker Desktop。临时网络使用 Fabric peer/orderer/tools 2.5.14、CA 1.5.22、fabric-nodeenv 2.5，三组织各一个 peer，一个开发排序节点。通道及业务链码名均为 chainpermit。
- 复制 2 号网络脚本到临时目录，关闭宿主端口映射，内部 Docker 适配器连接本机 socket。通过 WSL 调用 Windows Docker CLI。初次安装因 peer 的 Docker 端点指向未挂载路径而失败，修正临时网络的端点后复用相同构建产物安装。未更改项目网络配置。
- 包使用 fabric-shim 2.5.8、TypeScript 5.9.3 和 @types/node 22.20.8。容器使用 Node 22.12.0 与 npm 10.9.0。容器内独立构建后移除开发依赖，仍可加载 13 个方法。三组织均批准版本 1.0、sequence 1。见 [安装和定义提交记录](../../chaincode/results/72-test.txt)。
- 在 chaincode 目录运行 `npm ci`、`npm test`、`npm run stage`。本机 Node 26.15.0 和 Node 22.12.0 均通过 14 项模块测试。见 [测试源代码](../../chaincode/test/authorization.test.cjs) 和 [模块输出](../../chaincode/results/unit.txt)。未换编号的样例 planHash 为 `da255bf5b3ca52b3057360febbfd52724a24184406b11a434c65837e5f478c46`。原样例与换号样例均和 9 号独立实现一致。
- 网络部署和调用命令见 [链码说明](../../chaincode/README.md)。每轮重新生成前缀，按方案 C 的 190000 分重算摘要。主管并发提交两笔 IssuePermit，按原审批查关联，再重复发证。审计方独立检查凭证历史。以下日志把证书 DN 替换为身份别名，保留业务 ID 与交易 ID。

## 真链验证

| 轮次与证据 | 命令 | 观察 |
|---|---|---|
| [1 · auth_6db0b2de749a](../../chaincode/results/real1.txt) | `node scripts/smoke.cjs` | 通过。双组织提交有效，agent 发证被拒绝。撤销后重放保持 Revoked。 |
| [2 · auth_4b6927a2c222](../../chaincode/results/real2.txt) | `node scripts/smoke.cjs --observe-timeout` | 脚本断言失败。OrgA 已读到 Revoked，CLI 的超时消息未包含 txId，旧脚本无法按错误文本比对。保留本轮记录。 |
| [3 · auth_3337aeeac221](../../chaincode/results/real3.txt) | `node scripts/smoke.cjs --observe-timeout` | 修正后通过。等待 1 秒超时，按原 grantId 在 OrgA 查到唯一撤销，状态与历史中的 lastTxId 一致。未再提交撤销。 |
| [4 · auth_990294e0b8a3](../../chaincode/results/real4.txt) | `node scripts/smoke.cjs` | 通过。验证跨页书签、撤销后新审批被拒绝、旧凭证重放保持 Revoked。 |

四轮并发发证均出现一笔 VALID 和一笔 MVCC_READ_CONFLICT，OrgP 与 OrgS 对每笔交易的结果一致。四轮在重复调用后、撤销前均由 OrgA 读到一条凭证历史。全脚本完成 3/4 轮。第二轮后只更改测试脚本，未升级链码。第三轮 UNKNOWN 是客户端等待超时，在本轮专用的新授权上按状态与历史复核。服务层仍需持久化 Operation 和原 txId。

## 12 月 15 日的局限与交接

1. 未接入 4 号真实消费及订单。已消费凭证重放、不退预算、订单关联权限和 Evidence 的正常路径使用模拟账本验证。待 4 号交付后与 5、7 号在真链复验。4 号需复核共享键、身份、摘要和 Grant 对象。
2. 当前供应商按 Grant 查授权材料时遍历订单，适用于课程样例。链码不独立证明报价事实或自然语言需求，任务硬约束与 planId 映射由 1 号负责。
3. 9 号跨模块自检在仓库原始 LF 文件上通过 60/61。剩余项为 [检测新增 chaincode 目录的提醒](../../tests/scripts/selfcheck.js#L649-L656)，由 9 号按实际接入情况更新。Windows 自动转 CRLF 时，用例索引解析另有换行敏感问题。未修改测试基线。
4. 本次验证仅覆盖授权侧。D5 采购到确认、正式实验、成员互审和最终彩排尚待团队联调。

## 2026-12-17 授权、消费与证据联调

本次基于主线 `c2caa9e`，使用独立三组织 Fabric 2.5.14、`chainpermit 1.4 / sequence 1`、`cpnetcheck 1.0` 和 Node.js 26.15.0。版本号仅对应本地新建通道。见[执行方法](../../chaincode/README.md#授权撤销与证据联调)和[脱敏记录](../../chaincode/results/03-20261217.txt)。

### 自动化回归

- `npm --prefix chaincode test` 通过 33/33。内存账本改用 4 号的消费交易生成执行、订单、预算和请求索引。覆盖撤销提案过期、已消费凭证再发证、无写入重放、无关身份越权、同一编号跨订单冲突、证据索引写入失败与原号恢复，以及供应商可见范围。
- `npm --prefix services/audit run check:authorization` 通过 6/6，含内存联调与历史日志回放。`npm --prefix tests test` 通过 61/61。此前的目录就绪度检查已通过。

### 隔离真链预跑

| 路径 | 观察 |
|---|---|
| 先撤销凭证 | 叠加撤证和发证重试后仍为 Revoked。消费返回 PERMIT_REVOKED，原号无执行，预算为零。 |
| 消费后撤销授权 | 授权重建、审批重放、重复发证及原请求消费均保留原关联。预算仍为 190000 分。OrgA 核对授权、审批、已消费凭证、执行、订单历史分别为 3、2、2、1、1 条，供应商查询一致。未发证的审批无法再发证，其他有效凭证无法新增消费。 |
| 证据权限与并发 | 主管和供应商可登记，绑定代理和审计员只读。同编号并发登记出现 1 笔 VALID、1 笔 MVCC_READ_CONFLICT，原号重放保留首笔交易号。OrgP 与 OrgS 对本轮 22 笔提交的判断一致。 |
| 三服务 HTTP | 新订单由采购侧发起、供应商确认。代理上传两端均返回 403。主管登记执行日志和测试轨迹，供应商登记报价快照。三份材料均可重放，同编号修改内容返回 409，原件下载未变。OrgA 独立核验分别得到 MATCH、MISMATCH 和 MISSING，区分未登记和未提供文件。 |

以上是开发预跑，未计入正式样本。额外的主管、代理及供应商身份隔离用内存账本模拟。轨迹使用请求号和执行号生成。共享网络部署、正式多轮实验和团队互审仍需单独记录。
