# 7 号审计服务 · 严格验收与联调

在 `services/audit` 打开 PowerShell。建议使用团队的 Node.js 22.24.0。本地复验使用第 1 至 4 节，无需真实证书。第 5、6 节用于团队网络联调。所有临时令牌、证书和导出文件都保存在本地，禁止提交。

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
- 全套检查先执行 TypeScript 严格检查，再运行 50 项测试。要求 pass 50、fail 0、skipped 0、cancelled 0。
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
| CP-EVID-003 | 缺件与未登记分别显示 CONTENT_NOT_PROVIDED、EVIDENCE_NOT_REGISTERED | 9 号已有缺件预跑记录。真实登记待联调 |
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

## 5. 接入真实 OrgA（待团队联调）

1. 向 1、2 号确认网络主机与可达的 OrgA peer。仓库样例中的 localhost 指本机。向 2 号取得与目标环境匹配的公开连接配置、身份映射和受控的 auditor 身份挂载方式，只加载 OrgA 审计身份。不要把私钥发到群里。
2. 连接文件在 `network/connections/orga.json`，身份映射在相邻的 `network/identities/identity-map.json`。也可将 `ORGA_CONNECTION_PROFILE` 指向独立目录内相同层级的连接文件。连接文件的证书路径以仓库根为基准，映射路径以 network 为基准。身份映射里的证书 SHA-256 是原始 PEM 字节摘要。重新签发时需要同步映射文件。
3. 按顺序执行 `npm.cmd run check:profile`、`npm.cmd run check:orga`、`npm.cmd run check:ledger`。后两条显式访问网络，与当前 SERVICE_MODE 无关。IDENTITY_OK 只证明 cpnetcheck.WhoAmI 的 MSP、证书身份和角色匹配。LEDGER_OK 还要求业务链码的 ListRecords(Order) 可读。默认每次查询超时 5000 毫秒，ORGA_TIMEOUT_MS 可设 1 至 60000。
4. 若只部署了 3 号的授权链码，先取得同一环境中已提交的 grantId，执行 `npm.cmd run check:grant -- 实际授权编号`。预期 GRANT_OK，核对状态、历史数量、节点和时间。没有授权编号时跳过这一项。即使 ListRecords 可以读取，仍需确认 4 号的 QueryOrder 与 QueryExecutionById 已注册。未注册的入口返回 503，不能用健康探测代替订单联调。
5. 请 3、4 号与 2 号确认业务链码 chainpermit 已部署、OrgA 已批准当前版本且可以读取五类历史和证据。再请 1、5 号提供同一笔已确认订单的 orderId、evidenceId 和登记原件。使用真实终端设置 `$env:SERVICE_MODE = 'real'`，启动审计 HTTP 服务，要求健康检查返回 200、real、UP。将 README 终端 B 的样例编号替换为实际编号，用真实材料重复三态核验。
6. 若返回 CERT_DIGEST_MISMATCH，核对证书版本和原始字节。KEY_MISMATCH 或 KEY_COUNT_INVALID 需核对审计员的密钥与目录。WHOAMI_MISMATCH 需核对绑定身份。QUERY_TIMEOUT 或 PEER_UNAVAILABLE 需核对目标主机、TLS 和节点状态。不要以改回 mock 作为通过依据。

## 6. 真实停机复查（待联调）

由 1、5、7、9 号协作，选择已确认、期间无新业务变更的订单。采购应用停止前，另开 PowerShell，使用团队提供的实际值。此过程不会自行停止其他服务。

```powershell
$env:SERVICE_MODE = 'real'
$orderId = Read-Host '已确认订单号'
$evidenceId = Read-Host '属于该订单的证据编号'
$original = Read-Host '原始文件的本机路径'
$before = npm.cmd --silent run snapshot -- $orderId --evidence $evidenceId --file $original
if ($LASTEXITCODE -ne 0) { throw '停止实验，采集失败' }
```

由采购端负责人停止采购应用，保留 OrgA、审计服务和必要网络。9 号记录采购端不可达的证据。重新从审计 HTTP 接口查询同一订单，再用同一终端采集第二次结果。

```powershell
$after = npm.cmd --silent run snapshot -- $orderId --evidence $evidenceId --file $original
if ($LASTEXITCODE -ne 0) { throw '停止实验，复查失败' }
npm.cmd --silent run compare -- $before $after
```

核对两份文件的 mode 为 real、peerAlias 为实际 OrgA 节点、checkedAt 对应两次查询、五类历史齐全、missing 为空、供应商确认一致、原件均为 MATCH。比较返回 same=true、incomplete=false。若有差异先查期间是否发生合法交易。恢复采购应用，按 9 号的[用例表](../../tests/cases/case-index.md)重复并保留成功与失败轮次。比较命令只核对采集内容，不能单独证明采购停服、区块最终性或文件来源真实性。

## 7. 可选的授权侧跨模块复验（内存账本）

在已取得的、可信的 [3 号分支固定版本 2ba150c](https://github.com/lpq1104/ChainPermit/tree/2ba150c7e70b884829022c4671e36003b4b8cf85) 独立副本中执行。使用其 chaincode、shared、network/identities、tests 目录，保留各自相对路径。此项独立于默认测试，不要求把该分支合入 7 号分支。

```powershell
$auth = Read-Host '3 号独立副本的仓库根目录'
Push-Location -LiteralPath (Join-Path $auth 'chaincode')
try {
    npm.cmd ci --ignore-scripts --no-audit --no-fund
    node.exe scripts/prepare.cjs
    node.exe node_modules/typescript/bin/tsc -p tsconfig.json
    node.exe --test test/authorization.test.cjs
} finally {
    Pop-Location
}
npm.cmd run check:authorization -- $auth
```

在该版本已验证 3 号测试 14 项通过。最后一条要求 `AUTHORIZATION_MEMORY_OK`、7 个读方法、`formal=false`。内存账本只为执行和订单填入当前值，故缺少这两类历史。测试通过 ListRecords 组装两个待交付单查的响应。生产代码不使用这个替代路径。不要在正式数据或真实网络上运行种子脚本。
