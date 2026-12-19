# ChainPermit · 7 号审计模块

审计服务提供只读订单追溯、五类历史、证据清单、原始字节核验和快照对比。默认使用 `mock`，通过 `SERVICE_MODE=real` 选择 OrgA Gateway。两种模式走同一套关联与核验逻辑。2026-12-17 已在单机隔离 Fabric 上完成三轮真实订单、文件核验和采购停服复查。[脱敏记录](results/fabric-2026-12-17.json)标记为 `formal=false`，团队正式实验单独归档。

**首次验收从[严格验收与联调手册](ACCEPTANCE.md)开始。** 单模块 56 项，含链码、归档及停服预演的本地全套共 105 项。浏览器联调单独执行。接口样例和双终端复核见下文，机制说明与证据索引见[7 号报告素材](../../docs/report/7号_wzm.md)。

| 命令 | 用途 |
|---|---|
| `npm run setup:dev`、`npm run serve` | 首次生成本机令牌，随后启动 3103 HTTP 服务。已有 .env 会保留 |
| `npm run check:all` | 完整本地验收。依赖安装与四组通过标准见[第 7 节](ACCEPTANCE.md#7-主分支链码与跨服务本地验收) |
| `npm run check:profile` | 读取两份公开 JSON，不访问证书或节点 |
| `npm run check:orga` | 加载本机审计身份，用自检链码核对 OrgA、身份和角色 |
| `npm run check:ledger` | 在身份核对通过后只读探测业务链码 |
| `npm run check:grant -- <grantId>` | 在真实网络核对 3 号已有授权及其历史，无须先有订单 |
| `npm run check:order -- <orderId>` | 只读实查 OrgA 上已确认订单，核对五类历史、关键交易号和当前值 |
| `npm run check:archive -- <轮次目录> [...]` | 离线复核 9 号 CP-LOOP-001 真实预跑归档，交叉核对响应、交易、重试和历史 |
| `npm run check:commits -- <orderId> [...]` | 通过 OrgA 只读查询 QSCC，核对五笔业务写入和每笔材料登记的验证码、背书组织与关键输入 |
| `npm run check:evidence -- <orderId> <evidenceId> <file>` | 通过本机审计 HTTP 服务核对原件与内存中改动的副本，检查缺件、未登记、错误输入和重试 |
| `npm run check:web -- --sample` | 在临时浏览器里用团队页面直连本机 HTTP 服务，使用模拟账本。实链参数和严格判定见[手册第 9 节](ACCEPTANCE.md#9-审计页面联调) |
| `npm run check:chaincode` | 编译并测试 3、4 号链码，运行内存账本联调及脱敏记录回放 |
| `npm run check:offline` | 临时启停采购应用，复核停服期间的审计查询、原件比对与供应商核验 |
| `npm run snapshot -- <orderId>` | 按当前模式独立查询并生成新快照，输出文件路径 |
| `npm run compare -- <before> <after>` | 对比同一订单两次独立采集的五类对象、历史、证据与核验结果 |
| `npm run compare -- <before> <after> --offline` | 要求两次 real 采集时间递增、已确认、历史与交易一致、指定原件均为 MATCH，仍需独立停机记录 |
| `npm run compare -- <snapshot> <purchase.json> --purchase` | 将外部采购响应与审计订单离线比对 |
| `npm run check:examples` | 在临时端口重放 16 组 HTTP 样例 |
| `npm start -- EX001`、`npm run export -- EX001` | 仅演示本地样例，运行后退出。真实模式下拒绝运行 |

<a id="第二天手动严格验收"></a>
## 本地 Mock 手动严格验收

以下命令在 PowerShell 里执行，两个终端都从仓库的 `services/audit` 目录开始。新检出先运行 `npm.cmd ci --ignore-scripts --no-fund --no-audit`。已安装过依赖可直接从第 1 步开始。

### 1. 运行审计模块测试和导出

```powershell
npm.cmd test
npm.cmd run export -- EX001
```

通过标准为严格类型检查成功，`pass 56`、`fail 0`、`skipped 0`。第二条命令会更新本地 `output/` 下的三份清单，可单独运行。清单的 `data` 保留五类记录、历史和查询来源，`evidence` 包含登记人、材料编号、版本、登记交易、算法与核验结果。

| 验收 | 输入与文件 | 实测结果 |
|---|---|---|
| T01 | 原件 · `EX001-original.json` | MATCH，参考值与实算值相同 |
| T02 | 1,999 元的修改件 · `EX001-changed.json` | MISMATCH，实算值变化，订单仍为 1,900 元 |
| T03 | 缺文件 · `EX001-missing.json` | MISSING，原因 CONTENT_NOT_PROVIDED，保留登记值并省略 actualHash |
| T04 | HTTP 查询 `EX999` | 404，错误码 NOT_FOUND。响应见[实测样例](test/day2-examples.json)的 T04 |

### 2. 独立复算与交叉检查

```powershell
$reports = Get-ChildItem '.\output\EX001-*.json' | ForEach-Object {
    Get-Content -Raw -Encoding UTF8 -LiteralPath $_.FullName | ConvertFrom-Json
}
$reports | ForEach-Object {
    [pscustomobject]@{
        Scenario = $_.scenario
        Result = $_.evidence.result
        Amount = $_.data.order.amount
        HasActualHash = $null -ne $_.evidence.actualHash
    }
} | Format-Table
@($reports.evidence.expectedHash | Sort-Object -Unique).Count
@($reports.data.order.orderId | Sort-Object -Unique).Count
$raw = (Get-FileHash -LiteralPath '.\fixtures\original\quote.json' -Algorithm SHA256).Hash.ToLowerInvariant()
$tampered = (Get-FileHash -LiteralPath '.\fixtures\changed\quote.json' -Algorithm SHA256).Hash.ToLowerInvariant()
$raw -ceq $reports[0].evidence.expectedHash
$tampered -ceq ($reports | Where-Object scenario -eq 'changed').evidence.actualHash
$tampered -cne $raw
```

表中应有 3 行，金额均为 `190000` 分，仅 missing 行的 HasActualHash 为 False。表后依次为 **1、1、True、True、True**，即三份清单共享一个参考摘要和一个订单号，PowerShell 复算值与导出相符，修改件和原件的摘要不同。

### 3. 终端 A 启动 HTTP 服务

```powershell
npm.cmd run setup:dev
npm.cmd run serve
```

首次初始化会为本机生成独立的模拟会话，重复运行会沿用已有 `.env`。看到 `ChainPermit audit mock http://127.0.0.1:3103` 后保持终端 A 打开。端口、会话和跨域来源来自本地配置。终端 B 的命令按默认端口和初始化生成的配置编写。

### 4. 终端 B 检查服务、关联和登记

```powershell
$ErrorActionPreference = 'Stop'
$base = 'http://127.0.0.1:3103'
$tokenLine = Get-Content -LiteralPath '.\.env' | Where-Object { $_.StartsWith('AUDITOR_TOKEN=') }
$headers = @{ Authorization = 'Bearer ' + $tokenLine.Substring(14) }
$ledger = Get-Content -Raw -Encoding UTF8 -LiteralPath '.\fixtures\ledger.json' | ConvertFrom-Json
$orderId = $ledger.order.orderId
$evidenceId = $ledger.evidence.evidenceId
$orderUrl = "$base/api/v1/audit/orders/$orderId"
$verifyUrl = "$base/api/v1/audit/verify-evidence"
$health = Invoke-RestMethod "$base/health"
$receipt = Invoke-RestMethod $orderUrl -Headers $headers
$items = Invoke-RestMethod "$orderUrl/evidence" -Headers $headers
$health.data.mode
$health.data.dependencies.fabric.status
$receipt.data.order.amount
$receipt.data.history.type
$items.data.items | Format-Table kind, result
```

预期看到 `mock`、`NOT_CONFIGURED`、金额 `190000` 和五类历史。QUOTE_SNAPSHOT 为 REGISTERED，另两类为 MISSING。REGISTERED 表示已有参考摘要，文件的实际比对结果见下一步。

### 5. 终端 B 上传原始字节并验证三态

保持上一步的 PowerShell 变量，在同一窗口运行。

```powershell
foreach ($scenario in 'original','changed','missing') {
    $body = @{ orderId = $orderId; evidenceId = $evidenceId }
    $file = ".\fixtures\$scenario\quote.json"
    if (Test-Path -LiteralPath $file) {
        $bytes = [IO.File]::ReadAllBytes((Resolve-Path -LiteralPath $file).Path)
        $body.contentBase64 = [Convert]::ToBase64String($bytes)
    }
    $reply = Invoke-RestMethod -Method Post -Uri $verifyUrl -Headers $headers -ContentType 'application/json' -Body ($body | ConvertTo-Json)
    $reply.data | Format-List evidenceId,result,reason,expectedHash,actualHash
}
```

三个结果必须依次为 MATCH、MISMATCH、MISSING，且参考摘要始终相同。重复执行一遍，比较两轮的 `result` 和摘要。若提供的是空文件，传空字符串即可计算零字节摘要。缺件时省略 `contentBase64`。

### 6. 错误输入、权限与重启

```powershell
try { Invoke-RestMethod -Uri "$base/api/v1/audit/orders/EX999" -Headers $headers } catch { [int]$_.Exception.Response.StatusCode }
try { Invoke-RestMethod -Uri $orderUrl } catch { [int]$_.Exception.Response.StatusCode }
$wrongRole = @{ Authorization = $headers.Authorization; 'X-Role' = 'auditor' }
try { Invoke-RestMethod -Uri $orderUrl -Headers $wrongRole } catch { [int]$_.Exception.Response.StatusCode }
```

三行依次为 **404、401、403**。分别检验无此订单、缺少令牌、客户端试图声明身份。到终端 A 按 Ctrl+C 停止服务，重新运行 `npm.cmd run serve`，回终端 B 重复第 4、5 步。检查订单号、金额和结论一致，`$receipt.data.source.checkedAt` 随新查询更新。验收完成后在终端 A 按 Ctrl+C 退出。

## 给 8 号和 9 号的交接

[16 组脱敏 HTTP 请求与响应](test/day2-examples.json)中的 `cases` 按 caseId 定位。每项记录服务器场景、会话角色、请求、HTTP 状态与响应。请求头中的令牌已移除。使用本机生成的 `AUDITOR_TOKEN`，随业务请求发送 `Authorization: Bearer <token>`。默认允许的前端来源为 `http://localhost:5173`。前端输入使用 `order` 样例的 `response.data.order.orderId` 完整值，`EX001` 仅作命令行快捷输入。

| 方法和路径 | 8 号显示重点 | 9 号对应 caseId |
|---|---|---|
| GET /health | mode 和 dependencies，单独显示 Fabric 状态 | health |
| GET /api/v1/audit/orders/:orderId | 五类对象、历史、source 和 missing，缺少关联时仍显示已有内容 | order、partial、T04 |
| GET /api/v1/audit/orders/:orderId/evidence | 每条登记与未登记的材料类别 | registered |
| POST /api/v1/audit/verify-evidence | JSON 请求仅含 orderId、evidenceId、可选 contentBase64。呈现 result、reason 和两份摘要 | T01–T03、repeat、no-registration、different-order |

9 号还可按 `bad-base64`、`client-hash`、`no-token`、`wrong-role`、`down` 分别核对 400、400、401、403、503。修改本机 `.env` 的 `MOCK_SCENARIO` 后重启可复现 `missing-approval` 或 `unavailable`，完成后恢复 `normal`。审计接口只读。登记冲突、提交结果及断链恢复实测见[验收手册](ACCEPTANCE.md#8-额外复核与-9-号交接)。

**第二天实测**　2026-12-14，Node.js 22.24.0 和 26.4.0 在彩色和普通输出下均为 24/24 通过，包含 9 项第一天回归测试、15 项 HTTP 测试。Node.js 22 干净安装复测通过。实测 5 MiB 文件可核验，超限文件和超限请求返回 413。独立启动本地服务，经 PowerShell 查询后重启，在 Node.js 22 复验同一订单。逐项核对三份导出与接口实测响应的订单、历史、登记值和文件结论，均相符。

## 第一天命令行样例

第一天交付一个可从命令行重复运行的本地样例。输入 `EX001` 可查看一笔采购的授权、审批、凭证、执行、订单和五类历史。所有响应带 `meta.mode = "mock"`，交易标识沿用契约中的 `example_*`，`mock-orga` 是模拟来源。程序输出结果后退出。

## 运行

在 `services/audit` 下使用 Node.js 22 和 npm。首次在新检出中安装依赖后再运行，已安装过可从第二行开始。

```powershell
npm.cmd ci --ignore-scripts --no-fund --no-audit
npm.cmd test
npm.cmd --silent start -- EX001
```

测试会先运行 TypeScript 严格类型检查。正常样例应显示 `supplier_01`、`quote_C v1`、`190000 分 (1900.00 元)`、预算占用 `190000 / 200000`、凭证 `Consumed` 和订单 `Confirmed`。以 `e_`、`o_` 开头的完整执行号或订单号也能查同一条记录。

## 手动严格验收

在 PowerShell 中按顺序执行。任意一项与预期不同就记录对应命令和实际输出，先定位差异。

### 1. 核对团队样例和五类关联

```powershell
$sample = npm.cmd --silent start -- EX001 --json | ConvertFrom-Json
$data = $sample.data
$shared = Get-Content -Raw -Encoding UTF8 -LiteralPath '..\..\shared\fixtures\procurement-v1.json' | ConvertFrom-Json
$sample.ok
$sample.meta.mode
$data.source.peerAlias
$data.history.type
$data.missing.Count
$data.order.planHash -ceq $shared.expected.planHash
$data.order.amount -eq $shared.expected.budgetUsedAfterConsume
$data.order.executionId -ceq $data.execution.executionId
$data.execution.permitId -ceq $data.permit.permitId
$data.permit.approvalId -ceq $data.approval.approvalId
$data.approval.grantId -ceq $data.grant.grantId
```

应依次看到 `True`、`mock`、`mock-orga`，以及 Grant、Approval、Permit、Execution、Order 五类历史。缺项数为 `0`，最后六个比较都为 `True`。在 `$data.history[-1].items.value.status` 中应依次看到 `PendingSupplier`、`Confirmed`。

### 2. 用 PowerShell 独立核对文件

```powershell
$ledger = Get-Content -Raw -Encoding UTF8 -LiteralPath '.\fixtures\ledger.json' | ConvertFrom-Json
$original = (Get-FileHash -LiteralPath '.\fixtures\original\quote.json' -Algorithm SHA256).Hash.ToLowerInvariant()
$changed = (Get-FileHash -LiteralPath '.\fixtures\changed\quote.json' -Algorithm SHA256).Hash.ToLowerInvariant()
$original -ceq $ledger.evidence.sha256
$changed -cne $ledger.evidence.sha256
Test-Path -LiteralPath '.\fixtures\missing\quote.json'
$original -cne $ledger.approval.planHash
```

预期依次是 **True、True、False、True**。第三项检查指定文件是否存在，Git 新检出时空目录也可能缺失。用编辑器对比两个报价文件，应只有金额从 `190000` 变成 `199900`，登记摘要和订单金额始终取原件对应的值。

| 核对项 | 本次样例的 SHA-256 |
|---|---|
| 原件原始字节 | `b1a6c370021ba1753d53f4a93532c787e2ae27d74e397d3234ccb615e4bf747a` |
| 修改件原始字节 | `d1c6a165d9b680145d80be96e5f882b01339f66137b2ffdfe3a57131ac3db02a` |
| 获批方案有序数组 | `da255bf5b3ca52b3057360febbfd52724a24184406b11a434c65837e5f478c46` |

原件来自共享采购样例中的 C 报价，按紧凑 JSON 保存为 UTF-8，无 BOM 和末尾换行。文件核对使用原始字节，方案摘要采用契约 B2.4 的数组顺序。模拟登记存放在 `fixtures/ledger.json` 的 `evidence.sha256`。联调时从 OrgA 的 `QueryEvidence` 取登记值，上传方提供待验文件。[共享样例](../../shared/fixtures/procurement-v1.json) · [契约 B2.4、B6](../../docs/api-contract.md#chaincode)

### 3. 验证缺少审批和查无记录

```powershell
$partial = npm.cmd --silent start -- EX001 --json --missing-approval | ConvertFrom-Json
$null -eq $partial.data.approval
$partial.data.missing
$partial.data.history.Count
$partial.data.order.status
npm.cmd --silent start -- EX999
$LASTEXITCODE
```

第一组应看到 `True`、`Approval`、`history:Approval`、`4`、`Confirmed`。第二组应提示 `NOT_FOUND` 且退出码为 `1`。这里主动输入错误编号，出现这条错误符合预期。

### 4. 关闭终端再查

重新打开 PowerShell，回到 `services/audit`，再执行下列命令。

```powershell
$ledger = Get-Content -Raw -Encoding UTF8 -LiteralPath '.\fixtures\ledger.json' | ConvertFrom-Json
$again = npm.cmd --silent start -- $ledger.order.orderId --json | ConvertFrom-Json
$again.data.order.orderId -ceq $ledger.order.orderId
$again.data.approval.approvalId -ceq $ledger.approval.approvalId
$again.data.history.Count
npm.cmd test
```

预期为 `True`、`True`、`5`，全套测试统计 `pass 56`、`fail 0`、`skipped 0`。重查时 `checkedAt` 随本次查询更新。

## 第一天实测记录

2026-12-14，基于主分支 `6e6b1d3`，使用 TypeScript 5.9.3、tsx 4.23.16、npm 11.17.0。Node.js 22.24.0 和 26.4.0 均通过类型检查和 9 项测试。隔离副本通过锁文件重装后，在 Node.js 22.24.0 上复验通过。对副本逐项注入以下改动，每轮恢复原始内容后再进行下一轮。

| 操作 | 实测 |
|---|---|
| 在原件末尾加一个换行 | 测试 4、5 失败 |
| 用修改件替换原件 | 测试 4 失败 |
| 把订单凭证号改为 `p_wrong` | 测试 2 失败 |
| 恢复全部文件 | 9 项通过，0 项失败，0 项跳过 |

## 7 号与 8 号页面对接

12 月 19 日在 `45fb1f5` 的[审计页面](../../web/src/views/AuditView.vue)上实测了三笔真实订单。浏览器使用独立审计令牌，经过本机 HTTP 服务由 OrgA 查询。采购应用停服时仍能复查，OrgA 停机时页面显示依赖故障。见[联调记录](results/web-2026-12-19.json)与[复验步骤](ACCEPTANCE.md#9-审计页面联调)。

手动运行时，设置 `VITE_USE_MOCK=false`、`VITE_AUDIT_BASE_URL=http://127.0.0.1:3103` 和仅用于本地演示的 `VITE_AUDITOR_TOKEN`。审计服务的 CORS 来源要与页面地址完全相同。令牌会进入前端构建产物，勿将构建目录或 .env 分享给他人。浏览器无需证书或私钥。

8 号待处理三处显示问题，涉及同类多登记的计数、[健康检查](../../web/src/api/health.ts)的依赖名称和输入变化后的旧结论。演示时每次编辑后都要重新点击“核验文件”，核对返回的 evidenceId 和 actualHash。勾选“不提供文件”才会省略内容，未勾选且文本为空会提交零字节文件。

## 后续联调

下一步在团队环境验证 OrgA 只读查询与材料比对。登记由主管或供应商执行。[统一接口契约 A6](../../docs/api-contract.md) · [7 号工作要求](../../docs/成员工作要求/7号_wzm_工作要求.md)

| 需要对接 | 已确定的输入 | 实际联调时要验证的事 |
|---|---|---|
| 1、8 号 | 审计服务默认端口 3103，角色 auditor | 复查页面计数、依赖名称和结论刷新，使用 `--strict-ui` 验收 |
| 2 号 | [配置模板](.env.example) 的 OrgAMSP、orga-auditor、通道和链码名与 [OrgA 连接文件](../../network/connections/orga.json) 一致 | 节点可访问且审计身份就绪后，按[网络说明](../../network/README.md)运行 `node gateway-smoke.mjs orga auditor` 核对身份。业务查询还需部署 chainpermit 链码 |
| 3、4 号 | QueryOrder → QueryExecutionById → QueryPermit、QueryApproval、QueryGrant，历史用 QueryHistory | 核对真实关联和各对象历史。QueryExecutionById 返回 execution 和 order 两项 |
| 3、5 号 | QUOTE_SNAPSHOT 由登记方保留原件，链上登记 sha256 | 用同一 orderId、evidenceId 和原始文件对照，区分已登记、实际匹配和缺件 |

审计端使用 OrgA 查询身份。MSP 负责识别组织信任的身份，Gateway 把请求交给 peer 上的链码读取账本副本。采购应用停机时，只要 OrgA 已同步相应记录且本地查询服务可用，审计端就有独立的查询路径。Fabric 默认优先选同组织 peer，在其不可用时可转向其他组织。联调时应将查询限定到 OrgA，核实节点来源后再记录独立查询结果。[Fabric 2.5 身份与 MSP](https://hyperledger-fabric.readthedocs.io/en/release-2.5/membership/membership.html) · [Peer 与账本](https://hyperledger-fabric.readthedocs.io/en/release-2.5/peers/peers.html) · [Gateway 查询选点](https://hyperledger-fabric.readthedocs.io/en/release-2.5/gateway.html)
