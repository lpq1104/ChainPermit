# 采购服务：OrgP Gateway与授权输入流程

## AC-08 修复说明（2026-12-20）

本次修复广播失败后原 Operation 长期 UNKNOWN 的恢复路径。广播前保存原 txId 与完整已签名交易至 SQLite（迁移 v6，单条 SQL 原子保存，原文不可覆盖）。后台恢复和原编号查询先查提交状态；仅在原交易未定案的 NOT_VALIDATED、查询等待超时或 NOT_FOUND 分支，重播同一签名原文，不重新背书、不换交易号。状态查询服务不可用时等待恢复。重播前校验通道、原交易号、证书身份和交易签名，终态仍只采信提交状态。

兼容限制：升级前仅存 txId 的 UNKNOWN 记录无法补造原交易，继续人工核对；不得换号绕过。新代码需要重建并重启采购服务才生效。签名原文只在本地业务库中保存，不在 Operation API 输出，不提交 Git。

本地验证：Node 26.5.0，采购完整测试 54 项业务测试及 5 项脚本测试全部通过。新增 AC-08 测试使用真实 Gateway SDK 与临时 TLS/protobuf 端点，覆盖审批和消费广播未接收、重启原交易恢复、同 requestId 重放、原签名字节一致及身份/交易号/损坏签名拒绝；不属于真实 Fabric 实验。升级前迁移回归通过。

真链状态（2026-12-20）：CP-API-004 在 prerun-64 审批3/3、CP-API-005 在 prerun-65 消费3/3通过；原操作及原交易最终 VALID，消费仅产生1单、预算190000分。AC-08 本次新交易恢复场景关闭，旧记录缺少原交易原文仍需人工核对。预跑 formal=false；历史失败保留。详见[收尾核验](../../docs/closeout-20261220.md)。


本机实测更新（2026-12-17）：采购已在Node 22.13.1下以real模式启动，OrgP双身份检查ORGP_SIGNERS_OK，http://127.0.0.1:3101/health返回200，database/fabric均UP；后台进程持续运行。独立真实数据库及随机会话仅保存在本地忽略文件，详见[当前启动记录](HANDOFF.md)。本轮只验证身份、启动、健康和会话，无业务交易；真实供应商报价对接与采购HTTP闭环待下一步。

负责人：1号lpq。代码路径：`services/procurement/`。接口依据：[统一接口契约](../../docs/api-contract.md)。已实现Task/Plan、OrgP双身份、Gateway、授权、人工审批、发证/撤证、消费及订单查询、证据上传登记与下载，并接入后台恢复和INVALID受控重试。A4的20项接口均已有处理器；尚无团队真实Fabric闭环验收。

2026-12-16已完成采购端接口缺口核查、测试基线恢复及OrgP连接配置和独立签名器：[逐项实现清单](IMPLEMENTATION-CHECKLIST.md)。本目录`.node-version`记录验证版本22.13.1，未更改全局Node。复验命令和结果统一在本文第7节维护。

第10项交付入口：[采购端交付与联调说明](HANDOFF.md)。包含独立运行包、按角色调用工具、非AI采购冒烟及原前缀续跑方式。命令均在本目录执行。

## 1. 已实现与边界

| 能力 | 当前状态 |
|---|---|
| TypeScript严格检查、Fastify HTTP服务、统一错误 | 已实现 |
| 配置校验、独立主管/agent会话、拒绝自报身份 | 已实现 |
| CORS预检、请求大小限制、mock标记 | 已实现 |
| SQLite迁移、外键、唯一索引、WAL及持久化 | 已实现 |
| Operation与恢复 | 原输入持久化、归属查询、后台追查、无txId分类、INVALID受控新尝试及关联修复已实现 |
| `/health`、`GET /api/v1/operations/:operationId` | 已实现 |
| POST/GET Task、POST/GET Plan | 已实现；新Plan须通过Grant及报价查询校验 |
| 审批与凭证 | 已实现审批唯一预留、显式发证、撤证及关联查询；GET Plan按原交易恢复关联 |
| POST/GET Grant与撤销 | 已实现Task绑定校验、Operation、SDK提交与原txId恢复；待团队真链联调 |
| 消费与订单 | 已实现agent消费、按requestId/执行ID恢复及订单查询；UNKNOWN不重发 |
| 采购端证据接口 | 已实现原始字节持久化、SHA-256、RegisterEvidence、归属与完整性校验下载及Operation恢复 |
| mock/real账本边界 | mock禁用链上写；real使用SDK，不回退mock |
| OrgP连接配置、主管/agent独立签名器 | 已实现本地加载、证书及私钥核验；临时证书签名测试通过 |
| Gateway查询/提交/状态追查 | 已实现SDK、TLS、双组织背书与按txId查提交；团队真实身份待验收 |

mock健康200只表示本地基础设施可用，Fabric仍为NOT_CONFIGURED。real健康使用两个身份实时查询WhoAmI及业务链码ListRecords；全部可读才为UP/200，否则DOWN或NOT_CONFIGURED/503。健康不证明交易可有效提交。real的Plan从OrgP Gateway查询Grant、从配置的供应商HTTP查询原版本报价。不得用mock或测试端点做正式实验。

SQLite不保存可供执行的Grant/Permit/Order权威副本，不在本地扣链上预算。`recordCommit`由Gateway提交状态观察驱动；测试端点的构造结果不是团队Fabric运行证据。

## 2. 环境与启动

目标Node.js 22.13及以上，建议团队使用Node 22。已分别在Node 22.13.1、26.5.0验证。SQLite使用内置`node:sqlite`；Node 22可能输出ExperimentalWarning，未屏蔽该提示。[Node 22 SQLite文档](https://nodejs.org/download/release/v22.13.0/docs/api/sqlite.html)

下面均在本目录运行。PowerShell使用`npm.cmd`，避免系统对`npm.ps1`的脚本限制；其他系统可使用`npm`。不需要更改系统执行策略。

```powershell
cd "D:\OneDrive\桌面\大三上\区块链导论\期末项目\ChainPermit\services\procurement"
npm.cmd ci
npm.cmd run setup:dev
npm.cmd run build
npm.cmd start
```

`setup:dev`只在没有`.env`时生成随机的两个独立mock令牌，不打印令牌，不覆盖已有配置。不要复制示例占位令牌直接启动：启动校验会拒绝。真实接链时按2号提供的证书身份配置，不能只把mock改成real就视为已经接链。

若npm默认缓存不可写，可以使用临时缓存，不更改全局设置：

```powershell
npm.cmd ci --cache "$env:TEMP/chainpermit-npm-cache"
```

默认监听`127.0.0.1:3101`。跨机器联调时显式修改HOST及BASE_URL相关配置，并限制开发令牌分发。关闭服务使用Ctrl+C。数据库首次启动自动建立在`data/procurement.sqlite`，重启保留；不提供清空或重置操作。

开发时先build；终端一运行`npm.cmd run build:watch`，终端二运行`npm.cmd run dev`。修改源码后先编译，Node监听编译产物重启。

## 3. 配置

| 变量 | 默认/要求 |
|---|---|
| HOST | 127.0.0.1 |
| PORT | 3101；1—65535的整数字符串 |
| SERVICE_MODE | mock或real，默认mock |
| DATABASE_PATH | ./data/procurement.sqlite；相对当前工作目录，服务启动不允许:memory: |
| DEFAULT_AGENT_ALIAS | orgp-agent-01；必须在会话映射中对应agent |
| CORS_ALLOWED_ORIGINS | http://localhost:5173；多个完整origin以逗号分隔，不支持* |
| COMMIT_WAIT_MS | 10000；100—120000；Gateway各阶段调用及原交易状态等待上限 |
| RECOVERY_INTERVAL_MS | 2000；100—60000；上一批恢复结束后再等待该间隔，不叠加循环 |
| RECOVERY_BATCH_SIZE | 20；1—100；每批按上次检查时间选择记录，逐项查询 |
| AUTH_SESSIONS_JSON | 必填；严格数组，最少含主管及默认agent |
| MOCK_READ_MODEL_PATH | 可选，只允许mock；只读Grant/Quote样例文件；与HTTP供应商配置互斥 |
| SUPPLIER_BASE_URL | 可选，例如http://localhost:3102；仅origin，不能带路径、用户名或密码 |
| SUPPLIER_AGENT_TOKEN | 与SUPPLIER_BASE_URL同时设置；供应商服务认可的agent令牌，不自动转发调用者令牌 |
| SUPPLIER_TIMEOUT_MS | 5000；100—30000；覆盖响应头与响应体读取 |

每条会话包含`token/role/organization/identityAlias/canonicalIdentity`，只允许OrgP，role仅supervisor/agent，token为32—256位ASCII字母数字、_、-。令牌、alias和canonicalIdentity不可重复；主管和agent不能映射到同一真实身份。mock身份使用`mock:`前缀，real拒绝该前缀。令牌轮换时保留canonicalIdentity，原Operation归属不变。

canonicalIdentity来自证书登记映射，不能由HTTP body或Header覆盖。配置OrgP后，会核对会话、映射及证书中的实际身份和角色，再绑定对应私钥签名器。

### OrgP身份配置与检查（第3项）

在采购目录启动进程，真实模式显式设置`ORGP_CONNECTION_PROFILE=../../network/connections/orgp.json`；也可使用受控挂载目录中同样层级的绝对路径。该配置只允许real模式；不设置时不加载私钥。

- profile位于`<root>/network/connections/`，相邻`../identities/identity-map.json`为受控身份表。profile中的证书、密钥及TLS CA路径以root为基准；映射中的路径以network为基准，两者必须一致。
- AUTH_SESSIONS_JSON仅保留profile中主管与agent对应会话，分别填写身份表里的alias和完整canonicalIdentity；DEFAULT_AGENT_ALIAS与agent的alias一致，使用两个独立随机令牌。不要保留setup:dev的mock身份。
- real使用独立DATABASE_PATH，例如`./data/procurement-real.sqlite`，已有mock库不能转为real。
- 按2号受控交付方式放置OrgP主管、agent及peer TLS CA。密钥目录只能有一个匹配`_sk`、`.pem`或`.key`的普通文件；其他组织身份无需挂载。
- 证书原始PEM摘要、有效期、非CA身份、Fabric DN、cp.role、空cp.supplierId、密钥配对及双身份公钥隔离均须通过。重新签发证书必须同步受控身份映射，不能关闭摘要校验。

```powershell
npm.cmd run check:orgp
```

成功输出`ORGP_SIGNERS_OK`及`networkConnection=NOT_CHECKED`，只表示本地证书与签名器可用，不连接peer、不写账本。当前无团队凭据，未取得该团队实测结果。失败返回非零退出码和固定诊断码，不打印私钥、令牌或原始异常。

服务启动时同样执行加载：配置错误时fabric为DOWN；未配置时为NOT_CONFIGURED；配置完成但尚未探测时为DOWN/GATEWAY_NOT_CHECKED。GET /health会实时探测两个身份及业务链码，失败不会沿用旧的UP。mock不加载真实密钥。

### Gateway提交与授权（第4、5项）

查询固定目标组织OrgPMSP；每个业务方法只传一个JSON字符串参数。写入要求OrgPMSP、OrgSMSP共同背书。只有提交状态为VALID才返回有效写入；提交或状态响应丢失时保留原txId和UNKNOWN，不重发。

写入先持久化Operation及已校验业务输入，背书后通过beforeBroadcast回调绑定txId，再调用SDK广播。回调落盘失败不能发送交易。确定在广播前失败且没有txId时保存安全错误和not_submitted标记；显式同参数调用可重用原Operation重试。该标记不根据peer的404推断。INVALID只按第8项的白名单和当前业务状态允许显式新尝试。

未知提交后重试同一POST时，先按原txId查询提交状态；VALID则回读当前对象并返回replayed，UNKNOWN仍202。后台和GET /operations也可查询原状态并修复本地关联；两者均不提交交易。

真实联调准备：由2号挂载匹配的OrgP凭据并部署chainpermit及cpnetcheck；采购服务使用real、独立数据库和SUPPLIER_BASE_URL/SUPPLIER_AGENT_TOKEN。启动后GET /health检查，用新编号依次创建Task、Grant、Plan，由主管显式审批及发证，再由agent消费。最终应得到Consumed Permit、190000分占用及PendingSupplier订单；供应商独立确认需另行联调。

### 审批、凭证与Plan恢复（第6项）

POST /approvals只接受approvalId、planId，快照从不可变Plan读取。Plan与Approval的唯一预留和Operation在同一SQLite事务内完成；另一approvalId竞争同Plan返回冲突。发证必须显式POST；GET /approvals/:id/permit没有发证副作用。主管可撤证，agent不能审批、发证或撤证。

审批UNKNOWN时Plan保持PendingApproval及原operationId；发证UNKNOWN时不向Plan暴露未确认permitId。GET Plan按任务所属主管的受控签名器追查原txId，确认VALID后核对链上快照并修复关联。审批已VALID但本地关联更新失败时，保留有效提交证据，后续GET可修复，不重新审批。撤证或消费不会把Plan退回PendingApproval。

### 消费与订单（第7项）

POST /executions仅agent可用，按真实身份＋requestId保存输入摘要；同requestId改变关键参数报IDEMPOTENCY_CONFLICT。原操作仍待查时只查原txId，UNKNOWN/404都不能触发换号购买。已成功请求在后续撤销Grant后仍可重放原执行与当前订单，不再占预算。

执行和订单查询核对确定性ID、所属Task、审批快照、planHash/payloadHash、凭证Consumed状态、executionId及创建/消费交易号。订单状态与确认结构也须一致；多次查询期间订单发生变化时返回依赖错误，调用方重新查询。所有预算与订单写入仍由链码原子完成。

## 4. 当前可调用接口

```powershell
Invoke-RestMethod http://127.0.0.1:3101/health
```

除health和OPTIONS预检，均须Bearer会话。使用从本地配置读取的令牌，不把它粘贴到命令历史、截图或群消息。`GET /api/v1/operations/<operationId>`仅允许原真实发起身份查询；不存在或他人记录均404，不返回内部身份、参数摘要。

| 路径 | 会话与行为 |
|---|---|
| POST /api/v1/tasks | 主管；严格TaskInput，绑定主管和默认agent，链下创建 |
| GET /api/v1/tasks/:taskId | 所属主管/绑定agent；Grant未创建也可查询 |
| POST /api/v1/grants | 主管；Task的grantId/预算/绑定agent必须一致，供应商必须在受控映射中 |
| GET /api/v1/grants/:grantId | 所属主管/绑定agent；实际OrgP查询并核对Task绑定 |
| POST /api/v1/grants/:grantId/revoke | 所属主管；同目标与动作幂等，撤销结果必须有效提交 |
| POST /api/v1/plans | agent；校验任务、Grant、所有引用报价及摘要后保存PendingApproval |
| GET /api/v1/plans/:planId | 所属主管/绑定agent；不把本地预留当作已审批 |
| POST/GET /api/v1/approvals[/:approvalId] | 主管审批；所属主管/agent读取，审批只使用存储快照 |
| POST/GET /api/v1/approvals/:approvalId/permit | 主管显式发证；所属主管/agent只读已有凭证 |
| GET /api/v1/permits/:permitId | 所属主管/agent；核对审批与绑定 |
| POST /api/v1/permits/:permitId/revoke | 所属主管撤证；保留有效提交和原操作 |
| POST /api/v1/executions | 绑定agent；提交与原requestId恢复 |
| GET /api/v1/executions/by-request/:requestId | 原agent作用域，优先恢复路径 |
| GET /api/v1/executions/:executionId、/api/v1/orders/:orderId | 所属主管/agent，交叉核对关联记录 |
| POST /api/v1/orders/:orderId/evidence | 所属主管，先保存原始字节与摘要再登记 |
| GET /api/v1/evidence/:evidenceId/content | 所属主管/agent，核对本地完整性及链上登记 |

同ID同不可变输入返回replayed=true，不同输入409，跨任务查询404。quoteRefs顺序不影响幂等；改变rationale也须使用新planId。已存Plan重试直接返回原结果，不因依赖离线而创建第二份方案；这不意味着当前Grant仍有效，执行仍须链上重新检查。

没有公开Operation创建接口；Operation由业务写接口内部创建，不接受调用方自报VALID或txId。

以上采购路由均已实现；mock或未接通真实依赖时，链上写返回503/DEPENDENCY_UNAVAILABLE。未知路由404、无效会话401、非法ID/JSON/query400、超过请求上限413。响应统一封套，mock附`meta.mode=mock`。

### 本地只读mock联调

在setup:dev生成的本地.env中显式添加：

```dotenv
MOCK_READ_MODEL_PATH=./fixtures/plan-read-model.example.json
```

重启后，使用共享fixture的demo01_task/demo01_grant和接口契约C1/C3请求。样例身份必须与setup:dev默认mock身份一致。先用主管创建Task，再用agent提交Plan，预期PendingApproval及meta.mode=mock；重复请求返回原对象。样例Grant只是只读开发输入，不会写入账本，也不产生有效授权、预算变化或订单。样例只覆盖demo01编号；换编号时须同步修改自己的本地只读样例和摘要，不改共享fixture来覆盖既有业务。

默认不启用mock读模型，未配置Gateway时新Plan因无法查询Grant而503。真实模式禁止mock读模型，使用OrgP查询Grant及供应商HTTP原版本报价，不绕过Grant校验。

## 5. 代码组织

```text
src/
  server.ts       配置、启动及退出
  app.ts          HTTP、角色门禁、CORS、错误映射、路由
  config.ts       启动配置和会话映射校验
  auth.ts         Bearer摘要匹配与角色判断
  errors.ts       公共错误码
  storage.ts      顺序迁移、SQLite连接和应用表
  operations.ts   操作记录、幂等、txId与状态保护
  ledger.ts       主管/agent独立类型入口；未连接时拒绝执行
  gateway.ts      TLS与SDK查询、背书、提交和原txId状态查询；mock不加载SDK
  orgp.ts         OrgP连接配置、身份映射、证书核验与独立SDK签名器
  check-orgp.ts   本地身份检查命令；不探测网络或提交交易
  domain/         Task/Plan/Quote/Grant严格类型及摘要兼容入口
  repositories/   不可变输入、审批唯一预留
  services/       方案校验、公共提交恢复、审批关联及执行订单核验
  integrations/   只读mock及供应商HTTP适配
  routes/         Task/Plan、Grant、审批凭证及执行订单HTTP处理器
scripts/
  setup-dev.mjs   本地随机mock凭据初始化
  client.mjs      读取本地会话、按角色调用HTTP；禁止重定向
  smoke.mjs       非AI采购冒烟、最终状态核对和原前缀续跑
  delivery.mjs    明确文件清单打包、锁定依赖及SHA-256
  verify-delivery.mjs 新目录解包、安装、启动与重启持久化验证
test/            配置、接口、仓储、真实进程重启测试
```

SQLite迁移v2增加模式绑定，v3增加未广播标记，v4增加原业务输入、广播前协议标记、恢复检查进度与本机进程所有权。v4还保护Operation原输入、已绑定txId及终态提交证据不可改写。v5增加evidence_files表，以BLOB保存证据原始字节及元数据，并禁止更新。旧迁移和旧业务记录保留。已有未分类记录不能自动划入real；切换模式须使用独立数据库，不清空现有数据。升级前先停止旧采购进程，再启动新版本。

审批仓储reserve将Operation及planId→approvalId关联放在同一SQLite事务中；冲突全部回滚。它只用于后续提交前的预留，不会把Plan改成Approved，也不会暴露未确认approvalId。operationId仅在待查时返回。

采购端已统一使用shared/chainpermit.ts的planHash、permitId、executionId、orderId和payloadHash。planDigest只保留调用入口。build/typecheck先执行prepare:shared，原样复制共享源码到被Git和Prettier忽略的src/generated，再编译到dist/src/generated。运行包无需仓库外文件；不要手工修改生成文件。业务字段仍先经采购严格校验，共享源码及独立计算向量测试校验一致性。

## 6. Operation恢复规则

1. 业务处理器先校验并持久化输入及摘要。原业务输入仅内部使用，HTTP Operation不暴露输入、签名者信息或参数摘要；不保存会话令牌或私钥。
2. 广播前必须将txId落盘；之后只能追查这个txId。VALID/INVALID终态和原验证码不回退、不覆盖。重复观察相同提交证据允许幂等写回。
3. 启动时，具备新协议标记、原输入摘要一致且无txId的中断操作可证明未越过广播门槛，保留原Operation供显式同参数重试。旧版本无协议标记的无txId记录保持UNKNOWN并显示待人工核对原因；不能仅因缺txId或404就重发。
4. real模式后台以有界批次逐条查询UNKNOWN的原交易，以及VALID但关联待修复的记录。轮次不重叠，同Operation的后台/GET查询合并；按上次检查时间轮转。mock不启动网络恢复。
5. GET /operations先检查真实发起身份，再触发只读追查；他人记录仍404且不会产生网络调用。后台按配置中的固定身份查账，不能由调用方选择签名者。
6. 后台可修复Grant关联、Plan审批/凭证关联、撤销结果及消费执行/订单关联。修复先验证原输入摘要、业务键和当前链上对象；未核对通过时保留安全诊断，不能计为修复完成。旧版未保存原输入的记录需结合业务编号人工核对，不能自动宣告关联已修复。后台从不调用submit。
7. 仅MVCC_READ_CONFLICT、PHANTOM_READ_CONFLICT允许显式同输入重试。先重读当前授权、审批、凭证和预算，再在SQLite事务中确认原INVALID仍为最新尝试，创建新Operation并保留原记录。策略/签名等失败、UNKNOWN或依赖不可用均不因此重发；审批重试保留同一planId/approvalId唯一关联。
8. 消费重试沿用原requestId及完整参数；如果凭证已消费、撤销或当前预算不足，禁止新消费。若原请求已存在有效执行则核验既有结果，不新增订单或预算占用。

本机SQLite通过事务内PID/随机标识登记保证一个活跃采购实例；存活或无法确认已退出的进程不会被新实例抢占，已退出进程可回收所有权，无额外锁文件。关闭时停止调度、取消Gateway调用并等待恢复任务，再释放所有权和数据库。该部署使用本机单实例，不支持跨主机共享SQLite或生产级吞吐。

## 7. 验证

```powershell
npm.cmd ci
npm.cmd run check
npm.cmd test
```

测试使用临时文件数据库及临时证书，不读取本地`.env`，不清空业务数据。现有30项基线外，新增4项审批/凭证与Plan恢复测试、2项消费/订单测试，覆盖同Plan并发审批、显式唯一发证、撤证、UNKNOWN恢复、有效提交后本地关联失败、关联篡改、一次性消费、参数冲突、404待查、消费后撤销重放及对象归属保护。临时文件在关闭连接后清理，证书不入库。测试端点返回构造记录，不产生Fabric区块，不计正式样本。

Node 22.13.1基线依次为第3项24/24、第4项27/27、第5项30/30、第6项34/34、第6/7项36/36、第8项44/44；第9项完成后51/51通过，类型、格式和编译检查通过，失败、跳过和取消均为0。本批仍没有团队真实Fabric验收证据。

第8项新增8项恢复与安全回归：自动后台修复、关联恢复、归属检查与信息隔离、两类无txId中断、INVALID并发新尝试、撤销/策略失败拒绝重试、活跃/退出进程所有权、原输入与终态不可篡改，以及安全关闭。2026-12-16执行`npm.cmd audit --omit=dev --json`，报告生产依赖0个已知漏洞；源码检查未发现私钥正文。审计结果是本次检查记录。

默认按测试文件串行运行，减少多套TLS/SDK测试端点争用资源；用例内部的Promise.all并发审批及消费仍保留，原启动及提交超时配置未放宽。公共测试环境统一到procurement-fixture.ts，Grant、审批和消费共享Transactions提交恢复逻辑。

默认终端为Node 26.5.0、npm 11.13.0时，可临时使用Node 22复验而不改变全局安装（首次需要访问npm源）：

```powershell
npm.cmd exec --yes --package=node@22.13.1 --cache "$env:TEMP/chainpermit-npm-cache" --call "node --version && npm run check && npm test"
```

基线历史：第一轮修复前，正常报价请求与故意挂起的响应共用200ms时限，Node 26/22均曾18/19通过；调整为正常请求5000ms、挂起响应1000ms并确认响应头已发送后19/19通过。随后扩展至24、30、36项。生产超时配置未改。

本轮先修正了Windows测试清理时SQLite仍打开的问题；随后全套测试曾因mock进程加载Gateway依赖而触发原15秒启动时限。改为仅配置真实身份时加载SDK、gRPC及protobuf后，保持原时限并通过完整回归。测试证书生成逻辑提取到orgp-fixture.ts，两个失败轮次遗留的临时目录已清理。

沙箱内覆盖旧dist产物曾出现TS5033/EPERM，同一测试命令在沙箱外可编译。未改ACL或删除构建目录，未确认更底层权限原因；再次出现时先核对执行环境及写入权限。Node 22的SQLite ExperimentalWarning保留。

## 8. 证据上传、登记与下载（第9项）

主管调用`POST /api/v1/orders/:orderId/evidence`，请求为`{evidenceId,kind,contentBase64}`。仅订单所属主管可上传；kind为QUOTE_SNAPSHOT、AGENT_TRACE或EXECUTION_LOG。拒绝额外字段，包括客户端自报sha256或磁盘路径。使用严格标准Base64，允许空串代表零字节文件；拒绝空白、URL安全变体、错误填充及非零填充位。解码后最多5 MiB，该路由JSON请求最多8 MiB，超限413。

服务端对原始字节计算SHA-256，先在同一SQLite事务中保存字节、摘要、订单、类型及归属，再创建RegisterEvidence的Operation并提交。无需证据临时文件或调用方路径；数据库及其WAL须作为本地证据存储一并妥善备份。同ID相同内容可幂等重放，不同文件或元数据409，不覆盖原件。Operation只保存登记元数据，不重复保存Base64或字节。mock不能登记。

所属主管或绑定agent调用`GET /api/v1/evidence/:evidenceId/content`，返回`{evidenceId,contentBase64,sha256}`。下载先核对本地Task及链上订单关联，再重新计算文件摘要并核对链上Evidence登记及登记身份。只读取本采购服务的原件；缺少本地文件404，完整性或链上登记不一致503，不返回损坏内容。该接口依赖链上查询，不提供离线下载或跨服务取文件。

提交失败保留原件。UNKNOWN按原txId追查；重启后的后台只查询和核验，不重新登记。确认VALID后，原始输入、链上登记和本地字节均匹配才完成恢复；缺件或损坏保留待修复诊断。已知未广播错误可显式同输入重试；INVALID仅允许原有冲突白名单重试。落盘后尚未创建Operation即中断时，可显式重传同一文件继续登记。

新增7项测试覆盖二进制及空文件、并发幂等、严格解码、5/8 MiB边界、角色门禁和冲突、广播前原件持久化、UNKNOWN重启恢复、INVALID受控重试、文件缺失与篡改及链上摘要不符。已移除两条占位处理器，消费与证据测试共用审批及发证准备流程。

## 9. 采购端交付包（第10项）

```powershell
npm.cmd run delivery
npm.cmd run verify:delivery
npm.cmd run call -- supervisor GET /health
# 仅在真实配置和health通过后，以新前缀运行；会写入账本。
npm.cmd run smoke -- lpq_20261216_a01
```

运行包生成到被Git忽略的data/delivery；凭据、数据库和冒烟记录不入包。源码scripts/delivery.mjs维护打包清单，独立包使用npm-shrinkwrap.json锁定生产依赖，可在无源码目录中安装运行。启动顺序、请求文件使用、HTTP退出码、UNKNOWN处理、跨成员配置、备份及诊断说明统一在[HANDOFF](HANDOFF.md)。

第10项新增4项交付测试：完整HTTP采购冒烟与重放、独立脚本进程中UNKNOWN后重启续跑、角色会话和重定向拒绝、mock环境拒绝真实冒烟。原有51项与新增4项均已通过（共55项）；类型、格式及编译检查通过。测试使用临时TLS/protobuf端点和证书，不产生团队Fabric区块。

2026-12-16在Node 22.13.1下执行delivery及verify:delivery，返回DELIVERY_PACKED及DELIVERY_RUNTIME_OK：包摘要和文件清单校验、新目录安装锁定生产依赖、独立包mock健康、包内CLI鉴权创建Task、重启后读回均通过。打包及验证临时目录已清理，data/delivery只保留tgz和.sha256。该记录不代表真实Fabric预跑通过。

独立[HTTP请求响应样例](examples/http.json)覆盖10种场景，包括提交三态，标记formal=false，不是真实Fabric交易。生成命令及跨成员准备清单见[HANDOFF](HANDOFF.md)。1号[报告草稿](../../docs/report/1号_lpq.md)已补齐实现、验证入口、局限和待补真实结果。

独立收尾回归：Node 22.13.1下52项TypeScript测试及5项脚本测试均通过，共57项；类型、格式及编译检查通过。新增共享源码一致性/摘要向量测试及独立样例采集测试。正式Fabric结果仍待联合验收。
