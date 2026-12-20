# 1号采购服务交付与联调

## AC-08 修复说明（2026-12-20）

本次修复广播失败后原 Operation 长期 UNKNOWN 的恢复路径。广播前保存原 txId 与完整已签名交易至 SQLite（迁移 v6，单条 SQL 原子保存，原文不可覆盖）。后台恢复和原编号查询先查提交状态；仅在原交易未定案的 NOT_VALIDATED、查询等待超时或 NOT_FOUND 分支，重播同一签名原文，不重新背书、不换交易号。状态查询服务不可用时等待恢复。重播前校验通道、原交易号、证书身份和交易签名，终态仍只采信提交状态。

兼容限制：升级前仅存 txId 的 UNKNOWN 记录无法补造原交易，继续人工核对；不得换号绕过。新代码需要重建并重启采购服务才生效。签名原文只在本地业务库中保存，不在 Operation API 输出，不提交 Git。

本地验证：Node 26.5.0，采购完整测试 54 项业务测试及 5 项脚本测试全部通过。新增 AC-08 测试使用真实 Gateway SDK 与临时 TLS/protobuf 端点，覆盖审批和消费广播未接收、重启原交易恢复、同 requestId 重放、原签名字节一致及身份/交易号/损坏签名拒绝；不属于真实 Fabric 实验。升级前迁移回归通过。

真链状态（2026-12-20）：CP-API-004 在 prerun-64 审批3/3、CP-API-005 在 prerun-65 消费3/3通过；原操作及原交易最终 VALID，消费仅产生1单、预算190000分。AC-08 本次新交易恢复场景关闭，旧记录缺少原交易原文仍需人工核对。预跑 formal=false；历史失败保留。详见[收尾核验](../../docs/closeout-20261220.md)。


## 当前电脑real启动记录（2026-12-17）

已使用本机新建网络的OrgP主管/agent凭据生成采购.env，使用两个独立随机会话及独立data/procurement-real.sqlite；未启用mock读模型。Node 22.13.1下构建与check:orgp通过（ORGP_SIGNERS_OK），采购后台监听127.0.0.1:3101，GET /health返回200、mode=real、database=UP、fabric=UP。两角色HTTP会话被接受，未登录读取返回401；本轮没有提交业务交易。

当前进程、运行时和日志位置保存在本机data/real-runtime.json，验收结果在data/real-acceptance-20261217.json。这些文件、.env及数据库均由Git忽略，不在报告或群消息中公开令牌。不要在当前进程运行时再启动第二实例。同目录后续启动可使用`npm.cmd start`（运行环境须符合Node要求）；如需固定本次验证版本，使用README中的临时Node22命令运行`npm start`。正常关闭优先向现有服务发送终止信号，等待连接和数据库关闭，保留数据后再重启。

尚未配置SUPPLIER_BASE_URL/SUPPLIER_AGENT_TOKEN；real健康通过证明OrgP查询可用，不代表新Plan的供应商报价来源已就绪。下一步接通real供应商并完成采购HTTP冒烟；本轮不是正式实验。

## 联调前准备与独立样例

包内examples/http.json包含正常、字段错误、无令牌、越权、同输入重放、冲突、依赖不可用及VALID/INVALID/UNKNOWN响应。样例由隔离HTTP应用及临时TLS测试端点生成，formal=false；角色名代替Authorization头，不含令牌。示例交易号不对应团队账本。

源码目录可用以下命令重新采集；生成文件后取消环境变量再执行常规测试，常规测试会检查交付样例覆盖与状态码。

```powershell
npm.cmd run build
$env:WRITE_PROCUREMENT_EXAMPLES="1"
node --test test/examples.test.mjs
Remove-Item Env:WRITE_PROCUREMENT_EXAMPLES
```

| 对接人 | 联调前需提供或确认 | 验收时需留存 |
|---|---|---|
| 2号及3/4号 | 当前部署版本/sequence、端点、TLS、受控身份映射及OrgP材料 | 双身份核验、真实VALID及部署来源 |
| 5号 | real供应商地址、独立agent令牌、quote_C/v1及OrgS配置 | 独立确认、接单数量、重启不重复接单 |
| 7号 | OrgA审计地址、受控审计会话、证据核验入口 | 独立来源、MATCH/MISMATCH/MISSING、采购停机可读 |
| 6/8号 | 后端及页面地址、主管会话、CORS；agent/模型凭据只留后端 | 真实AI方案、审批发证、原编号待查恢复 |
| 9号 | 更新过期的审批503及待链码就绪度，核对现有接口 | 按矩阵保存脱敏请求响应、提交证据及最终状态 |

上述配置和凭据通过受控方式提供，不放入Git、样例或报告。首次真实预跑前不填写成功轮数；当前准备清单不表示对接人已经完成交付。

交付范围：OrgP采购服务、20项采购API、持久化与恢复、证据存储，以及命令行调用和非AI采购冒烟。本文可随独立运行包使用。源码及完整本地测试在ChainPermit仓库的services/procurement目录；接口权威定义仍是仓库docs/api-contract.md。

## 源码启动

Node 22.13.1、npm；从services/procurement目录执行：

```powershell
npm.cmd ci
npm.cmd run check
npm.cmd test
npm.cmd run setup:dev
npm.cmd run build
npm.cmd start
```

setup:dev仅首次创建随机mock会话，不覆盖已有.env。已有配置时跳过此命令。默认监听127.0.0.1:3101；新终端执行以下调用，不需要手工复制令牌：

```powershell
npm.cmd run call -- supervisor GET /health
```

mock只验证本地服务、Task及配置好的只读Plan流程；不接受链上写入，不计为真实闭环。运行包和源码的相对配置路径都以当前启动目录为准。

## 生成与使用独立运行包

源码目录执行：

```powershell
npm.cmd run delivery
npm.cmd run verify:delivery
```

输出data/delivery/chainpermit-procurement-0.1.0.tgz及同名.sha256。打包先编译，采用明确文件清单，仅包含dist/src、运行脚本、公开样例、本文、README和占位配置。依赖不打进包；package-lock转换为npm-shrinkwrap.json，保持同一依赖锁。排除真实.env、证书、私钥、node_modules、业务数据库、冒烟记录及测试构建产物。打包后仅保留运行包和摘要文件，临时打包目录自动清理。交付前自行核对SHA-256：

```powershell
Get-FileHash ./data/delivery/chainpermit-procurement-0.1.0.tgz -Algorithm SHA256
```

verify:delivery需要系统tar及可用npm源或缓存。它在data下的新临时目录中校验包摘要与文件范围，解压、安装锁定生产依赖、生成临时mock会话、启动独立包，通过包内call创建Task并重启后读回；结束后关闭进程并清理临时目录。不读取个人.env或业务库，不连接团队链，不构成真实Fabric验收。

2026-12-16实测：Node 22.13.1下打包成功，verify:delivery返回DELIVERY_RUNTIME_OK，上述五项检查全部通过。完整采购HTTP冒烟与UNKNOWN续跑由临时TLS/protobuf端点验证；团队真实凭据和业务链码上的预跑仍待执行。

接收方在一个新目录解压，避免覆盖现有服务和数据：

```powershell
tar -xzf ./chainpermit-procurement-0.1.0.tgz
cd package
npm.cmd ci --omit=dev
npm.cmd run setup:dev
npm.cmd start
```

运行包已编译，不包含源码回归入口，无需再次build。若使用真实环境，跳过setup:dev，按下节建立.env后启动。独立包的README包含源码开发说明；运行包的实际启动命令以本文及包内package.json为准。重新生成相同版本会替换同名tgz和.sha256；分发时记录当前Git版本及包摘要。

## 真实环境配置与启动顺序

1. 2号启动网络，3/4号交付业务链码的部署版本及sequence；部署chainpermit和cpnetcheck，并提供受控身份映射、OrgP连接配置、主管/agent证书与各自私钥、peer TLS CA。不运行网络重置脚本。采购只挂载OrgP私钥。
2. 5号启动real供应商服务，确认其OrgS依赖可用、quote_C/v1是固定样例中的190000分报价。约定供应商认可的独立agent HTTP令牌；这不是OrgP私钥或主管令牌。
3. 从.env.example建立本地.env；设置SERVICE_MODE=real、独立DATABASE_PATH（如./data/procurement-real.sqlite）、ORGP_CONNECTION_PROFILE、SUPPLIER_BASE_URL及SUPPLIER_AGENT_TOKEN。删除MOCK_READ_MODEL_PATH。AUTH_SESSIONS_JSON用两个随机令牌及身份表中的真实别名和完整canonicalIdentity，DEFAULT_AGENT_ALIAS对准agent。绝不使用mock:身份。
4. 独立包外挂载的目录须保留root/network/connections/orgp.json、root/network/identities/identity-map.json和配置引用的root/network/organizations/...结构；ORGP_CONNECTION_PROFILE指向该orgp.json的绝对路径。保留映射的角色、MSP及供应商业务ID；不要为接采购而删除其他组织的公开映射。私钥按原路径仅挂载所需OrgP材料。
5. 执行check:orgp，成功仅证明本地身份和签名器可用；然后启动采购，再用call查询health，确认mode=real、database=UP、fabric=UP。health不能证明写入有效，必须接着运行真实冒烟。

```powershell
npm.cmd run check:orgp
npm.cmd start
```

源码中的check:orgp会先build；运行包直接使用编译产物。当前机器未挂载团队OrgP凭据，真实环境的上述启动及写入待团队实测，不将临时证书测试当作团队验收。

默认地址：采购3101、供应商3102、审计3103、AI3104、页面5173。跨机器时PROCUREMENT_BASE_URL、SUPPLIER_BASE_URL及各服务前端地址必须填写实际可达origin；HOST显式设置监听地址，CORS_ALLOWED_ORIGINS匹配浏览器origin。所有服务配置和令牌分开分发，不把.env发进群或打入包。

## HTTP调用工具

call从当前.env和进程环境读取会话；默认目标http://127.0.0.1:3101，可在.env设置PROCUREMENT_BASE_URL为采购服务origin（无路径、用户名、密码）。它不会跟随重定向，不允许通过接口路径切换目标站点。GET不接收body；POST可传一个UTF-8无BOM JSON文件，省略文件时发送空对象。

```powershell
npm.cmd run call -- supervisor GET /api/v1/tasks/RUN_task
npm.cmd run call -- supervisor POST /api/v1/tasks ./data/task-request.json
npm.cmd run call -- agent POST /api/v1/plans ./data/plan-request.json
npm.cmd run call -- supervisor POST /api/v1/approvals/RUN_approval/permit
npm.cmd run call -- agent GET /api/v1/executions/by-request/RUN_request
npm.cmd run call -- supervisor GET /api/v1/operations/op_EXISTING
```

RUN、op_EXISTING及文件名须替换为本轮已有编号和真实文件。主管执行Task、Grant、审批、发证、撤证、证据上传；agent执行Plan及消费；两者可读取所属对象，按requestId查询仅限原agent。请求形状见源码README和统一接口契约；不要给页面提供agent令牌或让页面猜证书身份。

工具输出HTTP状态和JSON封套。退出码0=HTTP成功；2=202待查；1=请求、输入或HTTP错误。0本身不保证链上VALID，应查看transaction.status；已确认重放返回replayed及originalTxId。脚本不会打印请求头或原始网络异常。使用自己的受控目标地址，传输令牌的跨机器环境应配置HTTPS或受控网络。

## 非AI采购冒烟与中断恢复

真实health通过后，从采购目录执行一次；参数为本轮全新前缀（仅字母数字、下划线或短横线，最多64字符）：

```powershell
npm.cmd run smoke -- lpq_20261216_a01
```

它会真实创建Task→Grant→Plan→Approval→Permit→Execution/Order→Evidence；固定选C，使用fixtures/smoke-input.example.json中的报价字段。前缀替换所有业务ID，最终快照交给服务已有planDigest计算，不复制摘要算法。冒烟会修改账本及本地数据库，供预跑使用，不自动撤证、撤授权或清理对象。

核对发证重放同permitId、消费重放及按requestId恢复同executionId/orderId、预算仅占190000分、Permit=Consumed、订单PendingSupplier（续跑时也允许已Confirmed），再核对主管和agent下载原件及摘要。所有首次写入须transaction.status=VALID；重放须有replayed和originalTxId。只看HTTP200不能通过。

首个写请求前持久化data/smoke/<prefix>.json，含本轮固定输入、目标origin、公开身份、操作及交易号；每步回包后保存状态。文件不包含会话令牌或私钥。只在接口确认完成后推进；202退出码2，保存原operationId/txId，停止后续步骤，不自动创建新前缀。

```powershell
npm.cmd run call -- supervisor GET /api/v1/operations/op_FROM_JOURNAL
npm.cmd run smoke -- lpq_20261216_a01
```

按journal里的实际操作身份查询：授权/审批/发证/证据用主管，消费用agent。重启或响应丢失后仍使用原前缀、原目录、原origin和身份；脚本重放原输入，服务追查原txId。即使journal尚未记录HTTP回包，固定输入及编号仍可重放。不要同时运行同一前缀，不删除或改写journal来绕过未知结果。409/INVALID会停止，需先核对原失败，不会自动换号重试。已完成的同前缀复跑也会校验既有对象，返回同订单。

成功输出PROCUREMENT_SMOKE_OK并保存最终ID、预算和订单状态。该结果只覆盖采购端：supplierConfirmation和orgAAudit明确为NOT_TESTED。5号还须从OrgS独立确认并证明一次接单，7号须从OrgA查询及核验证据、演示采购停机可读；6号真实AI和8号页面联调另行验证。预跑不能计入9号正式样本。

## 停止、升级、备份与诊断

用Ctrl+C停止采购，待进程退出后再升级或复制数据库。保留数据库、证据BLOB和journal；数据库模式不可mock/real互转。同一数据库只能由一个采购进程占用。停机一致性备份时连同仍存在的-wal/-shm文件保存，或由数据库工具制作一致性备份，不在运行时仅复制主文件。升级不会清空业务对象，启动自动迁移到v6（增加已签名原交易的原子持久化）。

| 现象 | 定位及下一步 |
|---|---|
| check:orgp非零 | 检查受控挂载目录、映射、证书有效期和私钥配对；不关闭核验 |
| real health 503 | 检查配置、peer/TLS、WhoAmI、chainpermit查询及身份；cpnetcheck可读不能代替业务链码 |
| Plan 503 | 检查真实Grant及供应商报价服务；采购real拒绝mock报价 |
| 202/UNKNOWN | 保存原operationId/requestId/txId，只查原操作并原前缀续跑 |
| 409 | 区分输入冲突、状态错误与COMMIT_INVALID，保留验证码；不自动换号购买 |
| 证据404/503 | 核对本地原件、所属订单及链上摘要；摘要不能还原丢失文件 |
| 服务启动拒绝数据库 | 检查旧实例仍在运行、数据库模式或目录权限；不删除业务库解决 |

给对接人提供：Git版本、包SHA-256、Node/npm版本、服务模式、前缀、身份别名、接口及HTTP状态、operationId/requestId/txId、validationCode、开始结束时间和脱敏日志。不要发送.env、令牌、私钥、证书私钥目录或完整个人数据库。当前已验证范围和测试计数见源码README；真实Fabric闭环状态单独记录。
