# 7 号审计服务 · 严格验收与联调

在 `services/audit` 打开 PowerShell。建议使用团队的 Node.js 22.24.0。本机已安装依赖时，直接执行 `npm.cmd run check:all`，按第 7 节逐项核对。第 1 至 4 节可单独验证审计服务。第 5、6 节用于团队网络联调。所有临时令牌、证书和导出文件都保存在本地，禁止提交。

## 1. 从可重复的安装开始

若已安装本分支依赖，可以跳过第一行。使用独立终端并保持 `SERVICE_MODE=mock` 和 `MOCK_SCENARIO=normal`。如已配置真实环境，用单独的临时终端设置这两个进程环境变量，保留现有文件。

```powershell
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd run setup:dev
npm.cmd run check:profile
npm.cmd test
npm.cmd run check:examples
```

- 检查到 `PROFILE_OK OrgAMSP orga-auditor peer0.orga.example.com chainpermit chainpermit`，只证明公开配置匹配。该命令不会接触私钥。
- 全套检查先执行 TypeScript 严格检查，再运行 56 项测试。要求 pass 56、fail 0、skipped 0、cancelled 0。
- 最后一条只重放 16 组 HTTP 样例，预期 1 项汇总测试通过。每一组都要核对 HTTP 状态、模式、响应内容或错误码。时间戳验证格式，错误消息验证非空。
- 测试内的 TLS 端点绑定临时的 127.0.0.1 端口，使用一次性证书并校验提案签名和 OrgAMSP 目标组织。它返回测试数据，不能记为团队 Fabric 的正式轮次。

## 2. 手工比对订单与文件

先在同一终端执行下列代码。两份原件、修改件和缺件会各生成一份独立快照。文件必须按字节读取，手动保存文本可能改变编码或换行。

```powershell
$ErrorActionPreference = 'Stop'
$fixture = Get-Content -Raw -Encoding UTF8 -LiteralPath '.\fixtures\ledger.json' | ConvertFrom-Json
$orderId = $fixture.order.orderId
$evidenceId = $fixture.evidence.evidenceId
$first = npm.cmd --silent run snapshot -- $orderId --evidence $evidenceId --file .\fixtures\original\quote.json
if ($LASTEXITCODE -ne 0) { throw 'snapshot failed' }
$second = npm.cmd --silent run snapshot -- $orderId --evidence $evidenceId --file .\fixtures\original\quote.json
$changed = npm.cmd --silent run snapshot -- $orderId --evidence $evidenceId --file .\fixtures\changed\quote.json
$missing = npm.cmd --silent run snapshot -- $orderId --evidence $evidenceId
foreach ($path in $first,$second,$changed,$missing) {
    $report = Get-Content -Raw -Encoding UTF8 -LiteralPath $path | ConvertFrom-Json
    $report.verification.result
}
npm.cmd --silent run compare -- $first $second
if ($LASTEXITCODE -ne 0) { throw 'identical order check failed' }
npm.cmd --silent run compare -- $first $changed
if ($LASTEXITCODE -ne 1) { throw 'failed to detect tamper' }
```

**通过标准**

1. 依次得到 MATCH、MATCH、MISMATCH、MISSING。最后一个输入省略文件，传入空文件则会计算零字节摘要。
2. 两份原件的采集编号不同，比较结果有 `same=true`、`incomplete=false`、`changed=[]`，退出码为 0。
3. 比较修改件会输出 `changed=["verification"]`、`same=false` 并返回退出码 1。这里需要观察到失败才能通过反向测试。相同文件重复输入、不同模式、不同节点、不同订单均不能作为两次独立采集。
4. 运行以下命令，预期看到 190000 分、五类历史、模拟来源、两项 True 和缺件原因。原始内容或令牌不应写进快照。

```powershell
$a = Get-Content -Raw -Encoding UTF8 -LiteralPath $first | ConvertFrom-Json
$b = Get-Content -Raw -Encoding UTF8 -LiteralPath $missing | ConvertFrom-Json
$a.data.order.amount
$a.data.history.type
$a.data.source.peerAlias
$sha = (Get-FileHash -Algorithm SHA256 -LiteralPath '.\fixtures\original\quote.json').Hash.ToLowerInvariant()
$sha -eq $a.verification.expectedHash
$sha -eq $a.verification.actualHash
$b.verification.reason
```

预期来源为 `mock-orga`，缺件原因为 `CONTENT_NOT_PROVIDED`。导出读取本地审计配置，通过同一个只读查询模块直接取数，不需要另开 HTTP 服务。用 `npm.cmd run export -- EX001` 可另行复验旧版三份文件。

## 3. 采购记录差异识别

沿用第 2 节终端。用内存副本模拟采购端 A4 订单查询的成功响应，只改副本金额 1 分，不动原始样例、数据库或审计快照。

```powershell
$purchase = @{ ok = $true; meta = @{ mode = 'mock' }; data = $fixture.order }
$file = Join-Path '.\output' ('purchase-' + [guid]::NewGuid() + '.json')
$purchase | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $file -Encoding utf8
npm.cmd --silent run compare -- $first $file --purchase
if ($LASTEXITCODE -ne 0) { throw 'matching purchase failed' }
$purchase.data.amount += 1
$purchase | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $file -Encoding utf8
npm.cmd --silent run compare -- $first $file --purchase
if ($LASTEXITCODE -ne 1) { throw 'failed to detect amount change' }
```

第一次要求一致。第二次要求只列出 `amount` 并非零退出。结果只说明两个输入的字段是否一致，差异原因需结合订单状态、采集时间与版本判断。保留外部响应时须脱敏，勿把请求头写入文件。

## 4. 从 HTTP 服务复核及验证缺少凭据时的行为

按 [README 的双终端步骤](README.md#3-终端-a-启动-http-服务)验证正常、缺件、权限和重启。启动 HTTP 服务使用 `npm.cmd run serve`。`npm start` 只运行本地命令行样例，运行后退出。8 号可使用 [16 组请求响应](test/day2-examples.json)，9 号可复验以下场景。

| 验收项 | 本地预期 | 团队实测要求 |
|---|---|---|
| CP-HEALTH-001 | mock 为 200 且 Fabric 为 NOT_CONFIGURED。real 无凭据为 503 | 身份及业务查询成功后才可返回 200 |
| CP-EVID-001 | 原件、修改件、缺件三种判定 | 用实际登记的原始文件和 OrgA 查询摘要重复 |
| CP-EVID-002 | 坏 Base64 为 400，超过 5 MiB 或请求体超过 8 MiB 为 413 | 登记侧同 ID 冲突 409 由 1、5 号验证。7 号只读核验不登记 |
| CP-EVID-003 | 缺件与未登记分别显示 CONTENT_NOT_PROVIDED、EVIDENCE_NOT_REGISTERED | 本机三轮实测见第 8 节，正式实验保留对应登记交易号 |
| CP-OFFLINE-001 | 两次快照和外部响应对照工具均可使用 | 需要第三方记录真实停服及恢复，见第 6 节 |

在无团队身份的机器上执行以下两条检查。每条都应在公开配置通过后返回 `CHECK_FAILED CREDENTIALS_MISSING` 和非零退出码。若意外成功，核对本机是否已经安装有效身份。

```powershell
npm.cmd run check:orga
npm.cmd run check:ledger
```

独立终端检查拒绝回退。启动前先停止本机占用 3103 的个人测试服务。

```powershell
$env:SERVICE_MODE = 'real'
npm.cmd run serve
```

另一个终端运行 `curl.exe -i http://127.0.0.1:3103/health`。无凭据时应为 503，包含 `DEPENDENCY_UNAVAILABLE`、`meta.mode=real` 和 `fabric.status=NOT_CONFIGURED`。已配置但连接失败显示 DOWN。不得出现模拟订单。用 Ctrl+C 停止服务并关闭临时终端。

## 5. 接入真实 OrgA

1. 向 1、2 号确认网络主机与可达的 OrgA peer。仓库样例中的 localhost 指本机。向 2 号取得与目标环境匹配的公开连接配置、身份映射和受控的 auditor 身份挂载方式，只加载 OrgA 审计身份。不要把私钥发到群里。
2. 连接文件在 `network/connections/orga.json`，身份映射在相邻的 `network/identities/identity-map.json`。也可将 `ORGA_CONNECTION_PROFILE` 指向独立目录内相同层级的连接文件。连接文件的证书路径以仓库根为基准，映射路径以 network 为基准。身份映射里的证书 SHA-256 是原始 PEM 字节摘要。重新签发时需要同步映射文件。
3. 按顺序执行 `npm.cmd run check:profile`、`npm.cmd run check:orga`、`npm.cmd run check:ledger`。后两条显式访问网络，与当前 SERVICE_MODE 无关。IDENTITY_OK 只证明 cpnetcheck.WhoAmI 的 MSP、证书身份和角色匹配。LEDGER_OK 还要求业务链码的 ListRecords(Order) 可读。默认每次查询超时 5000 毫秒，ORGA_TIMEOUT_MS 可设 1 至 60000。
4. 已有授权时，执行 `npm.cmd run check:grant -- 实际授权编号`。预期 GRANT_OK，核对状态、历史数量、节点和时间。拿到已确认的订单后，执行 `npm.cmd run check:order -- 实际订单编号`。必须看到 ORDER_TRACE、Confirmed、五类历史数量、空 missing 和 ORDER_OK。命令会核对交易号与历史中的当前版本。待确认或缺少必要历史时会以非零码退出，普通查询仍可显示已有内容。若节点只部署了旧授权链码，单查方法不可用时返回 503。
5. 请 3、4 号与 2 号确认业务链码 chainpermit 已部署、OrgA 已批准当前版本且可以读取五类历史和证据。再请 1、5 号提供同一笔已确认订单的 orderId、evidenceId 和登记原件。使用真实终端设置 `$env:SERVICE_MODE = 'real'`，启动审计 HTTP 服务，要求健康检查返回 200、real、UP。将 README 终端 B 的样例编号替换为实际编号，用真实材料重复三态核验。
6. 若返回 CERT_DIGEST_MISMATCH，核对证书版本和原始字节。KEY_MISMATCH 或 KEY_COUNT_INVALID 需核对审计员的密钥与目录。WHOAMI_MISMATCH 需核对绑定身份。QUERY_TIMEOUT 或 PEER_UNAVAILABLE 需核对目标主机、TLS 和节点状态。不要以改回 mock 作为通过依据。

## 6. 真实停机复查

由 1、5、7、9 号协作，选择已确认、期间无新业务变更的订单。采购应用停止前，另开 PowerShell，使用团队提供的实际值。此过程不会自行停止其他服务。

```powershell
$env:SERVICE_MODE = 'real'
$orderId = Read-Host '已确认订单号'
$evidenceId = Read-Host '属于该订单的证据编号'
$original = Read-Host '原始文件的本机路径'
npm.cmd run check:commits -- $orderId
if ($LASTEXITCODE -ne 0) { throw '请检查交易和 OrgA 的 QSCC 读权限' }
npm.cmd run check:evidence -- $orderId $evidenceId $original
if ($LASTEXITCODE -ne 0) { throw '材料核对未通过' }
npm.cmd run check:order -- $orderId
if ($LASTEXITCODE -ne 0) { throw '订单或历史未就绪' }
$before = npm.cmd --silent run snapshot -- $orderId --evidence $evidenceId --file $original
if ($LASTEXITCODE -ne 0) { throw '停止实验，采集失败' }
$report = Get-Content -Raw -Encoding UTF8 -LiteralPath $before | ConvertFrom-Json
if ($report.meta.mode -ne 'real' -or $report.verification.result -ne 'MATCH') { throw '停止实验，核对环境和原件' }
```

由采购端负责人停止采购应用，保留 OrgA、审计服务和必要网络。9 号记录采购端不可达的证据。重新从审计 HTTP 接口查询同一订单，再用同一终端采集第二次结果。

```powershell
$after = npm.cmd --silent run snapshot -- $orderId --evidence $evidenceId --file $original
if ($LASTEXITCODE -ne 0) { throw '停止实验，复查失败' }
npm.cmd --silent run compare -- $before $after --offline
if ($LASTEXITCODE -ne 0) { throw '复查不通过，保留两份快照并核对交易变化' }
```

核对两份文件的 mode 为 real、peerAlias 为实际 OrgA 节点、checkedAt 对应两次查询、五类历史齐全、missing 为空、供应商确认一致、原件均为 MATCH。要求 same=true、incomplete=false、offlineReady=true。严格选项还会检查采集时间递增、登记摘要与实算值一致、创建与状态变更交易出现在同一对象的历史中。相同的两份缺件结果不会通过。若有差异先查期间是否发生合法交易。恢复采购应用，按 9 号的[用例表](../../tests/cases/case-index.md)重复并保留成功与失败轮次。比较命令只核对采集内容，不能单独证明采购停服、区块最终性或文件来源真实性。

## 7. 主分支链码与跨服务本地验收

以下步骤只操作自建的测试实例和临时数据库，无需安装团队身份。先在仓库根目录检查依赖。首次检出或锁文件变化时执行安装循环，已有依赖时可直接运行最后两行。

```powershell
foreach ($module in 'services/audit','chaincode','services/procurement','services/supplier') {
    npm.cmd --prefix $module ci --ignore-scripts --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw "安装失败 $module" }
}
npm.cmd --prefix services/audit run check:all
if ($LASTEXITCODE -ne 0) { throw '本地验收失败' }
```

按顺序检查四组统计，每组的 fail、cancelled、skipped、todo 均应为 0。通过标准共 105 项。需要定位失败时可在 `services/audit` 单独运行下表命令。

| 入口 | 预期 | 重点检查 |
|---|---|---|
| `npm.cmd test` | 56/56 | 类型检查、16 组 HTTP 样例、权限、5 MiB 边界、断连和快照反例 |
| `npm.cmd run check:chaincode` | 39/39 | 先从当前仓库重新生成并编译业务链码，再运行 3、4 号测试 |
| 上一命令的第二组，已编译后可用 `npm.cmd run check:authorization` | 9/9 | 5 项内存账本联调、1 项历史日志回放和 3 项闭环归档测试 |
| `npm.cmd run check:offline` | 1/1 | 重新编译链码、采购和供应商服务。仅启动临时采购实例和审计服务，调用供应商的 verifyOrder 函数 |

**逐项判断**

1. `CHAINCODE_MEMORY_OK` 的 methods 应有九项，包括 QueryOrder、QueryExecutionById。确认后取回五类历史，missing 为空。基础样例按授权、审批、凭证、执行、订单依次为 2、2、2、1、2 条。发证和消费写入关联交易号，授权后续撤销时另增一条，仍保留原订单与已用预算。
2. `FABRIC_LOG_REPLAY_OK` 应显示 190000 分、MATCH 和三项缺失历史。来源是 [4 号脱敏记录](../../chaincode/results/04-consumption.txt)。该笔订单只有执行与订单的历史，测试应保留缺失提示。此处按 4 号脚本对 requestId 字节复算执行日志样例摘要。
3. `OFFLINE_REHEARSAL_OK` 应显示 `[200,"ECONNREFUSED",200]`、same=true、verification=MATCH。测试只关闭自己在随机端口启动的采购应用，确认停止期间审计 HTTP 仍会重新查询五类历史、供应商能独立核验。采购端使用 mock 模式，订单由内存账本直接执行链码产生。
4. 对应的三项输出均标明 formal=false。TLS 回环使用一次性测试身份，调用真实 Gateway SDK 时 HTTP 会显示 real，测试来源为 peer.test.invalid。请勿把该地址、模拟交易号或回放编号当成团队网络的验收数据。严格比较仅验证两次采集内容，仍须由 9 号保存停服时段及真实提交验证证据。

[12 月 16 日的本地记录](results/local-2026-12-16.txt) · [链码联调测试](test/authorization.integration.ts) · [回放测试](test/fabric-log.integration.ts) · [停服预演](test/offline.integration.ts) · [归档复核](test/fabric-archive.integration.ts)

## 8. 额外复核与 9 号交接

2026-12-16 在独立副本逐项注入故障，改动仅限临时文件。移除编译产物中的 QueryExecutionById 后，第一项跨模块测试以 DEPENDENCY_UNAVAILABLE 失败。单独把 4 号日志内登记的 sha256 改为 64 个零后，回放得到 MISMATCH 并失败。两项均符合反向验收预期。另用 PowerShell 独立计算原件摘要，原件两次、改件、缺件依次为 MATCH、MATCH、MISMATCH、MISSING。普通比较只报告 verification 变化，严格比较拒绝两份 mock 快照。

### 只读复核归档

在 `services/audit` 运行，无需网络、证书或会话。目录应含 9 号闭环脚本生成的 `response.json`、`result.json`、`checks.json`。仅适用于单笔 190000 分、单次消费的 CP-LOOP-001 标准场景。

```powershell
$dir = '../../artifacts'
npm.cmd run check:archive -- "$dir/prerun-06/CP-LOOP-001/p6-loop-01" "$dir/prerun-09/CP-LOOP-001/p9-loop-01"
if ($LASTEXITCODE -ne 0) { throw '成功归档复查失败' }
foreach ($n in 10,11,12) {
    npm.cmd run check:archive -- "$dir/prerun-$n/CP-LOOP-001/p$n-loop-01"
    if ($LASTEXITCODE -ne 1) { throw "未拒收失败轮次 $n" }
}
```

成功轮各输出 `ok=true`、`source=archive`、30 项断言、5 笔交易和 9 条历史。第 10 轮缺少审计健康响应，第 11、12 轮审计返回 401。三轮都应显示 `FAILED_RUN`。混用轮次、修改历史金额或重试预算、把 VALID 改为 UNKNOWN 均应失败。归档复核只检查记录间的一致性，不证明文件来源。Windows 在仓库根目录执行 `node.exe tests/scripts/selfcheck.js` 已通过 61/61。

### 在线复核

- `check:commits` 和 `check:order` 使用本机 OrgA 身份直接访问真实 peer，不受 mock 开关控制。前者还需要系统链码 `qscc.GetTransactionByID` 读权限。审计 HTTP 服务没有增加系统链码入口。每笔交易的通道、交易号、链码、方法和关键输入必须一致，验证结果为 VALID，背书中同时出现 OrgPMSP 和 OrgSMSP。权限不足或结果无法解析时以非零码退出。脚本读取节点保存的结果，不独立重验背书签名。
- `check:evidence` 使用当前环境的 `PORT`（默认 3103）和 `AUDITOR_TOKEN` 访问 127.0.0.1 上已启动的审计服务，核对模式和登记摘要后才发送文件。它在内存中翻转首字节的一位，空文件则添加一个字节。原件、改件、缺文件、未登记、原件重试依次要求 MATCH、MISMATCH、MISSING、MISSING、MATCH。坏 Base64、自带 expectedHash、5 MiB 加 1 字节依次应为 400、400、413。前后清单必须一致。文件错误或模式不符报 `EVIDENCE_FAILED`。
- 采购或供应商上传相同编号的不同内容应由登记端返回 409。对审计接口发送修改件，预期 HTTP 200 和 MISMATCH。第 6 节的 `--offline` 只复核原件及历史，还需独立确认采购端口无法连接并记录恢复时间。

### 2026-12-17 本机实测

以 `55e3ff8` 为基线，使用独立目录和本机回环端口。按 2 号脚本生成测试身份和通道，使用 Fabric 2.5.14 内置的 CCaaS，每个组织分别运行自检和业务链码。业务定义为 chainpermit 1.1，sequence 1。与团队默认部署的差异在于链码启动方式、端口绑定和独立身份。隔离副本执行 `node tests/scripts/run-loop.js --batch prerun-71 --rounds 3`，批次名只属于该副本。复跑要换用未占用的批次。

| 项目 | 本机实测结果 |
|---|---|
| 订单及提交 | 3 笔已确认订单，各 30 项断言、9 条历史。每笔订单含 5 笔业务写入、2 笔登记，合计 21 笔 VALID，均有双组织背书 |
| CP-EVID-001、003 | 采购及供应商各登记 3 次。独立重算摘要一致，改动一字节可检出。省略文件和未登记分别为 CONTENT_NOT_PROVIDED、EVIDENCE_NOT_REGISTERED |
| CP-EVID-002 | 两登记端分别拒绝坏编码、超限和编号冲突，返回 400、413、409。重读与下载原件不变。审计端对恰好 5 MiB 的不同文件给出 MISMATCH，对超限请求返回 413 |
| CP-OFFLINE-001 | 三次独立停止并恢复隔离采购应用。每次停服期间两次连接被拒绝，OrgS 重查同一确认订单，OrgA 历史一致且 MATCH。外部采购响应副本修改 1 分，仅检出 amount |
| 权限 | 无令牌 401，错角色和伪造身份头 403，跨订单 404。审计员只读模拟登记，3 次均为 FORBIDDEN |
| CP-HEALTH-001 的审计端 | 先短停一次 OrgA peer，三笔订单均拒绝查询。再独立启停三轮，每轮健康、订单、清单、核验均为 503，恢复后同一审计服务重查为 200、MATCH。mock 的 Fabric 标记保持 NOT_CONFIGURED |

[本机脱敏记录](results/fabric-2026-12-17.json)含业务编号、交易号、停服与恢复时间、快照文件 SHA-256。时间使用 UTC。快照与凭据保留在本地。上述结果为单机真实预跑，`formal=false`。正式实验由 9 号按统一批次留存团队原始证据。

## 9. 审计页面联调

浏览器检查独立于第 7 节。需要 Node.js 22.13 或更高版本、web 与 audit 两个模块的依赖，以及 Edge 或 Chrome。找不到浏览器时把 `EDGE_PATH` 设为可执行文件的绝对路径。请从仓库根目录运行。首次安装 web 依赖时执行第一行。

```powershell
npm.cmd --prefix web ci --ignore-scripts --no-audit --no-fund
npm.cmd --prefix services/audit run check:web -- --sample
npm.cmd --prefix services/audit run check:web -- --sample --strict-ui
```

[测试入口](test/check-web.mjs)调用[浏览器测试工具](test/web-session.mjs)，从仓库的 web 源码临时构建页面，启动回环地址、随机端口、独立会话的审计服务。页面始终直连该 HTTP 服务。只有 `--sample` 使用模拟账本，输出应为 `mode=mock`、`peer=mock-orga`、`health=NOT_CONFIGURED`。页面顶部的 real 仅说明前端直连 HTTP。验证账本来源还需看响应模式、查询来源和健康状态。

**连接真实账本**。完成第 5 节后，在当前 PowerShell 设置 `ORGA_CONNECTION_PROFILE` 指向与身份匹配的真实连接文件。工具只读取进程环境，不读取两个模块的 .env。下面命令的三个参数分别为已确认订单号、本单已登记的证据编号及原件绝对路径。使用团队环境的实际值。节点不可达、订单历史不完整、登记与原件不符均会失败。

```powershell
npm.cmd --prefix services/audit run check:web -- $orderId $evidenceId $originalPath --capture --strict-ui
```

`--capture` 可省略。启用后，原件、修改件、缺件三张图保存在审计模块的 `output/web-<随机编号>/`。页面含业务编号和文件 Base64，仅对可公开的测试文件截图。不要上传截图目录、身份文件、.env 或构建产物。测试在临时目录中生成单字节修改件和超限文件，不改动原件。原件为空时修改件为新增一字节。

**验收判定**

1. `WEB_AUDIT_CORE_OK` 要求订单金额、供应商、五类关联与历史均可逐项核对，证据登记编号、摘要前缀和缺失原因均出现在清单中。核对跨域预检、业务授权、已确认状态、刷新不重复提交。
2. 原件为 MATCH，修改件为 MISMATCH。缺件为 CONTENT_NOT_PROVIDED，未登记为 EVIDENCE_NOT_REGISTERED。空串按零字节复算。坏 Base64 和 5 MiB 加一字节的文件均不得产生请求。刷新页面后不保留原核验结论，重新选择原件仍应匹配。
3. `WEB_UI_OK` 要求同类证据计数准确，依赖标签为 fabric，编辑文件、勾选缺件、修改登记号或文本后立即清除旧结果。`WEB_UI_ISSUES` 会列出未通过项，带 `--strict-ui` 时退出码为 1。严格验收同时要求核心检查通过、页面检查通过、退出码为 0。`WEB_AUDIT_FAILED` 表示核心流程未完成，按报错位置排查依赖、参数和节点状态。
4. 页面工具只读查询，无法单独证明采购停服或交易有效性。停机由各服务负责人控制，仅对授权的独立测试实例执行。按第 6 节记录停服区间并刷新页面，核对查询时间位于区间内、订单及五类历史不变、供应商仍能查到、原件匹配。单独停用 OrgA peer 后，健康、核验、刷新清单、查询关联均应返回 503，不能留下成功结论。恢复节点后重新查询并核验原件。

**12 月 19 日交给 1、8、9 号的实测结果**

基线 `45fb1f5`，在 12 月 17 日的单机隔离网络上重查三笔订单。三轮核心检查、跨订单 404、采购停服、OrgA 故障及恢复均通过，时间见[脱敏记录](results/web-2026-12-19.json)。`procurement.page` 是页面显示的查询时间，`before` 和 `after` 是独立探测采购端口的结果。每笔订单各有两条报价登记，AGENT_TRACE 和 EXECUTION_LOG 各为一项未登记。正式实验需由 9 号按团队批次另行采集。

| 主分支未通过项 | 复现与验收要求 |
|---|---|
| EVIDENCE_KIND_COUNT | 查询有两份同类报价的订单。四个清单项共三种类型。两条报价都应显示，列表项应使用可区分同类登记的键。单份报价样例不会触发这项 |
| FABRIC_LABEL | 点击“检查服务健康”。使用 dependencies 对象的键 fabric，当前显示 fabric1 |
| STALE_AFTER_FILE、STALE_AFTER_OMIT、STALE_AFTER_ID、STALE_AFTER_TEXT | 每次得到核验结果后，分别换文件、改变缺件选项、改 evidenceId 或 Base64。尚未重新提交时，当前页面仍显示旧结果。修复后应立即清除，晚到的旧响应也不能恢复该结论 |

当前样例严格检查会报五项，三笔实链订单各报六项。页面修复合入后，两种严格检查都应显示 `WEB_UI_OK`。
