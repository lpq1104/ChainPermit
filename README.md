# ChainPermit 链证

ChainPermit 是基于 Hyperledger Fabric 的智能体采购授权与审计课程项目。采购主管限定预算和供应商范围，受邀供应商按实际需求响应询价。程序检查数量、预算、交期和保修，大模型根据采购偏好推荐合格方案，主管可采纳或改选。主管批准具体方案并签发一次性凭证后，链码核对授权、消耗凭证并创建订单。中选供应商以自己的证书接单，审计组织通过独立节点核查交易历史。

[日常启动](#日常启动) · [首次配置](#首次配置) · [邀请注册](#邀请注册) · [采购演示](#采购演示) · [运行检查](#运行检查) · [常见问题](#常见问题) · [答辩讲稿](docs/答辩讲稿.md)

[期末项目报告与实验证据](docs/report/course/)包含可编辑的 Word 报告、逐项复算工作簿、插图和离线核对脚本。

## 日常启动

1. 在项目根目录打开 PowerShell，启动 Docker Desktop，等待引擎运行。
2. 确认已完成首次配置后，恢复已有 Fabric 网络，再启动应用。

```powershell
$projectRoot = (Get-Location).Path
wsl -d Ubuntu --cd $projectRoot bash network/scripts/98-repair.sh
if ($LASTEXITCODE -ne 0) { throw "Fabric 网络恢复失败" }
node scripts/start-v2.mjs
```

应用按供应商、采购、审计、智能体、登录网关、前端顺序启动。脚本复用已有服务，终端出现 ready 表示对应服务就绪。脚本启动了服务时保持终端打开，结束时按 Ctrl+C。SQLite 随服务自动打开，无需单独启动数据库。

打开 [登录入口](http://localhost:5173)，登录后自动进入本角色工作台。三角色演示使用三个独立浏览器配置文件。

## 运行环境与数据保护

以下以本机 Windows PowerShell + Ubuntu WSL2 + Docker Desktop 为例。后端和前端在 Windows 运行，Fabric 网络命令在 WSL 运行。所有 PowerShell 命令中的 npm 使用 `npm.cmd`，避免执行策略阻止 npm.ps1。

- 使用 **Node.js 22.16 或后续 22.x 版本**。AI和供应商明确要求小于23，不能直接沿用本机默认的Node26。将Node22所在目录放到当前终端PATH前面；每个新终端都应重新确认版本。
- Docker Desktop 使用 Linux 容器，启用 Ubuntu 的 WSL 集成。Docker 无法在 Windows 命令行找到时，也可在 WSL 内检查引擎；安装和检测细节见 [网络说明](network/README.md#61-一键部署推荐新机器)。
- 保留 `network/organizations/`、Docker账本卷、各服务的 `data/`、各模块的 `.env`、`.env.v2` 和 `web/.env.local`。这些本机配置和数据不随Git克隆交付。
- 恢复已有网络不使用 `-Reset`、`--reset`、`docker compose down -v` 或清库命令。隔离测试网络 `chainpermit-ac06` 不替代主网络。

先在项目根目录执行：

```powershell
node --version
npm.cmd --version
wsl --list --verbose
```

`node --version` 应显示 `v22.16.0` 或更新的 22.x 版本。如果Ubuntu发行版名称不同，后文 `-d Ubuntu` 改为上面列出的实际名称。

本机已经有Node22时，在每个准备启动服务的PowerShell中，从项目根目录执行：

```powershell
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
. .\scripts\use-node22.ps1
```

脚本检测本机Node22并将其目录放到当前终端PATH最前面，不更改系统PATH或卸载Node26。当前缓存位置不存在时，可使用 `. .\scripts\use-node22.ps1 -NodeDirectory '你的Node22目录'` 指定已安装目录。

## 首次配置

新机器先按[网络说明](network/README.md)部署 Fabric，准备组织证书、身份映射和业务链码。Windows 入口为 `powershell -ExecutionPolicy Bypass -File network\setup.ps1`。新部署会创建独立实例。已有网络请按[日常启动](#日常启动)恢复。

### 服务配置

按[采购](services/procurement/README.md)、[供应商](services/supplier/README.md)、[审计](services/audit/README.md)和[智能体](services/agent/README.md)的说明准备各服务的 `.env`。仅在文件缺失时参考 `.env.example`，保留现有配置。模板中的模拟模式不能用于真链演示。

| 服务 | 配置要点 |
|---|---|
| 采购 | OrgP 连接、主管和智能体会话、采购数据库路径 |
| 供应商 | OrgS 连接、三个供应商的证书与私钥、报价数据库路径 |
| 审计 | OrgA 连接与审计员身份 |
| 智能体 | 模型服务地址、模型名称、后端密钥及超时设置 |

本机学校模型参数如下；密钥只写入后端 `.env`，不写进前端或Git：

```dotenv
DEEPSEEK_API_KEY=填写你自己的有效密钥
DEEPSEEK_BASE_URL=https://agi.tongji.edu.cn/v1
MODEL_ID=DeepSeek-V4.1-Flash
MODEL_MODE=real
MODEL_TEMPERATURE=0
MODEL_MAX_TOKENS=4096
MODEL_TIMEOUT_MS=60000
```

首次切换到答辩版时，在项目根目录执行一次。脚本读取以上四份配置，生成四个业务服务、登录网关和前端的六份 `.env.v2`。已有配置时跳过此步。前端通过网关访问业务接口，业务令牌和模型密钥只保存在后端。

```powershell
node services/gateway/prepare-v2.mjs
```

核对 `web/.env.v2` 中的 `VITE_USE_MOCK=false`，以及 `VITE_AGENT_IDENTITY` 与[身份映射](network/identities/identity-map.json)中 `orgp-agent-01` 的 canonicalIdentity 是否一致。供应商 01、02、03 共用 OrgS 组织，各自使用独立证书。旧的单供应商网络还需登记新身份、更新映射并升级链码。

### 安装依赖与更新代码

首次安装或拉取更新后，在项目根目录、Node22终端执行。已有服务运行时先在其终端Ctrl+C停止，再更新依赖和构建；不要同时执行故障矩阵。

```powershell
$modules = @('chaincode', 'services/procurement', 'services/supplier', 'services/audit', 'services/agent', 'web')
foreach ($module in $modules) {
    npm.cmd --prefix $module ci
    if ($LASTEXITCODE -ne 0) { throw "依赖安装失败：$module" }
    if ($module -eq "web") { npm.cmd --prefix web run build -- --mode v2 }
    else { npm.cmd --prefix $module run build }
    if ($LASTEXITCODE -ne 0) { throw "构建失败：$module" }
}
```

根目录没有统一npm启动脚本，不要在根目录执行 `npm start`。链码构建只生成本地文件，不会自动升级链上链码；如果更新涉及业务实现，应重新核对冻结版本和实际部署，不能仅重启HTTP服务就当作链码已更新。

构建完成后按[日常启动](#日常启动)运行。启动脚本会复用已经监听端口的进程，更新代码后请先停止受影响的旧服务。

## 分终端手动启动

先恢复网络，再按下表逐行启动，每行使用独立终端。目录均相对项目根目录。

| 顺序 | 工作目录 | 命令 |
|---|---|---|
| 1 | services/supplier | `node --env-file=.env.v2 dist/src/main.js` |
| 2 | services/procurement | `node --env-file=.env.v2 dist/src/server.js` |
| 3 | services/audit | `node --env-file=.env.v2 --import tsx src/serve.ts` |
| 4 | services/agent | 先运行 `$env:DEEPSEEK_API_KEY = $null`，再运行 `node --env-file=.env.v2 dist/src/main.js` |
| 5 | 项目根目录 | `node --env-file=services/gateway/.env.v2 services/gateway/main.mjs` |
| 6 | 项目根目录 | `npm.cmd --prefix web run dev -- --mode v2` |

采购、供应、审计、智能体端口分别为 3101、3102、3103、3104，登录网关为 3100，前端为 5173。

## 邀请注册

已有账号直接登录。需要新账号时，在项目根目录按所需角色生成一次性邀请码，再通过登录页注册。

```powershell
node --env-file=services/gateway/.env.v2 services/gateway/main.mjs invite supervisor
node --env-file=services/gateway/.env.v2 services/gateway/main.mjs invite supplier
node --env-file=services/gateway/.env.v2 services/gateway/main.mjs invite auditor
```

用户名为 3—48 位英文字母、数字、下划线或连字符，密码至少 12 位。邀请码仅在命令执行时显示。每个码只能使用一次，默认有效期 24 小时。

供应商有 01、02、03 三个独立证书席位。重复运行供应商命令会依次分配未启用且未预留的身份。指定席位补发可用 `node --env-file=services/gateway/.env.v2 services/gateway/main.mjs invite supplier 24 orgs-supplier-02`，该席位旧码立即失效。已启用的身份无法重复注册。

## 采购演示

新申请采用先询价、再评审的流程。既有已授权申请沿用原有比价流程，历史订单可以继续查询。更新后需重启采购、供应商、智能体和网关并刷新前端，无需重置账本。

1. **主管发起需求。** 在「采购申请 → 新建采购」自由填写商品名、数量、预算、最长交期和最低保修。即使商品目录为空也可以发起。公开规格写给供应商，内部偏好供模型评审。保存后、授权前可修改或删除。也可先展开「用 AI 整理采购需求」，输入自然语言后点「分析需求」。
2. **确认邀请范围。** 默认勾选三家供应商，可取消部分勾选。点击「确认授权并发布询价」会写入链上 Grant 并发布询价，还不会下单。若授权已成功但未发布，可在「智能比价」补点「发布询价」。
3. **供应商响应。** 用受邀账号打开「询价大厅 → 刷新询价 → 立即报价」。填写最低起订量、最大供货量、含税到货单价、交期、保修、型号与售后承诺。总价按实际需求件数计算。开放期间可修改，其他供应商看不到本方报价。预算和内部偏好不会随询价发布。
4. **主管组织评审。** 进入申请详情的「智能比价」，点击「刷新报价」。可等多家响应后再点「AI 综合评审」。无合格报价时可继续收集，单一合格报价不具备横向可比性。程序排除超预算、交期或保修不合格的报价，模型比较剩余候选。规格与服务承诺需要人工核实。
5. **主管确认选择。** 可以采纳 AI 首选，也可以点选其他合格报价并填写改选理由。报价变更会清除旧推荐，需要重新评审。点击「结束询价并提交所选方案」锁定选择。提交中断时先刷新，按原记录继续。再分别审核批准和签发一次性凭证。
6. **下单和接单。** 智能体消费凭证创建订单。中选供应商核对后接单，审计员从独立节点查询授权、审批、签发、执行和接单历史。智能体核对下单成功后，系统开始归档。供应商仍需单独确认接单。
7. **审计员核验材料。** 在「材料核验」查询订单，选中已登记的材料，点「下载归档原件」。选择刚下载的 JSON，点击「核验材料」。可另存一份修改一个字再核验，查看摘要不一致的结果。仅查询到登记不能证明手上的文件一致。

### AI 整理需求

例如输入「夜间机房采购 37 把有线键盘，总预算 4000 元，7 天内到货，保修至少一年，最好静音并提供上门换新」。核对数量 37、总预算 4000 元、交期 7 天、保修 12 个月。检查有线等强制要求是否出现在公开规格，静音等优先项是否归入内部偏好。若只写了单价或要求某日送达，请确认总预算和从下单起算的天数。

「分析需求」会把原文发送给配置的 DeepSeek 服务并消耗额度。请勿输入敏感信息。原文可以补充后重新分析。点击「替换表单内容并继续编辑」才会覆盖表单，空项需要补填，交期填零表示必须当天交付，保修填零表示无最低保修要求。请逐项核对，特别是公开规格中是否混入预算或内部信息。手动保存后才生成需求，分析不会发布询价或授权。模型异常时可直接手填。

### 归档范围与恢复

网关以采购主管身份通过采购服务逐份登记 SHA-256 摘要。原件保存在采购服务数据库，智能体库保存归档队列及原始字节。请一并备份并限制访问。审计员可读取对应订单已登记的自动归档文件，其中包含预算、内部偏好和各家回应，勿转发给供应商。

| 材料 | 核对重点 |
|---|---|
| 报价快照 | 批准的报价版本、件数、单价和金额。新询价流程另含关闭时的各家响应、模型推荐与人工选择 |
| 智能体过程记录 | 保存的需求、模型标识、方案理由、运行步骤与时间。未保存分析前的自由输入或模型内部推理 |
| 下单执行日志 | 执行编号、凭证、订单、方案摘要与消费交易。接单另查交易时间线，不能据此认定已收货或付款 |

只处理更新后进入完成状态的真实模式运行，历史订单不会自动补登，手工登记样例见[答辩改造记录](docs/defense-v2.md)。启动时网关开始检查队列，空闲时每 10 秒检查一次。登记失败约 60 秒后重试同一材料，页面点「重新读取」。COMMIT_PENDING 请等待交易确认，NETWORK_ERROR 请检查网关、智能体和采购服务，HASH_MISMATCH 请核查原件及备份。归档异常无需重下单。审计节点同步前可能暂时查不到登记。

### 供货范围与评审示例

供应商可在「商品报价」维护目录，或直接在询价大厅报价。目录只用于预填，需主动提交才能参与评审。同名商品供货范围为 5 至 100 件时可响应 37 件的需求，单价 90 元对应总价 3330 元。旧版固定数量目录条目保留原适用数量，可通过行末菜单修改范围。当前仅支持单一供应商全量供货，费用统一计入含税到货单价。

点击 AI 评审会将需求、偏好、预算及合格报价发送至配置的模型服务并消耗额度。请勿输入密钥或敏感信息。模型不可用或返回无效报价时，保留询价供重试。模型推荐不会授予下单权限。等待方案时不要反复启动新Run。遇到202、UNKNOWN或请求中断，保存原operationId/requestId/txId并按原编号恢复；不要换号重买。人工测试与formal样本分开。

## 运行检查

另开一个PowerShell，检查四个后端：

```powershell
foreach ($port in 3101,3102,3103,3104) {
    Write-Host "检查端口 $port"
    try {
        Invoke-RestMethod "http://127.0.0.1:$port/health" -TimeoutSec 10 | ConvertTo-Json -Depth 6
    } catch {
        Write-Warning "端口 $port 不健康：$($_.Exception.Message)"
    }
}
```

四项都应HTTP200、真实模式，相关依赖应UP。页面可打开并不等于后端或Fabric健康；不要仅凭前端显示成功判断真链已运行。采购/供应商未启动时，先恢复3101/3102，再检查AI，避免直接反复调用模型。

执行 `npm --prefix services/agent test` 和 `node --test services/gateway/archive.test.mjs services/gateway/server.test.mjs` 验证需求整理、订单恢复、归档重试与原件校验。

三个业务模块（采购、供应商、智能体）构建后，可执行 `node tests/rfq.mjs` 验证询价与改选，测试使用临时内存库、模拟授权和模拟模型响应，不写账本。

供应商服务构建完成且链上身份可用时，可运行 `node tests/multi-supplier.mjs`。该测试用临时内存数据库注册账号、发布报价并检查跨账号操作权限，只读查询真实订单。

### 网络诊断

启动Docker Desktop，在**项目根目录**的PowerShell执行：

```powershell
$projectRoot = (Get-Location).Path
wsl -d Ubuntu --cd $projectRoot bash network/scripts/00-doctor.sh
wsl -d Ubuntu --cd $projectRoot bash network/scripts/98-repair.sh
wsl -d Ubuntu --cd $projectRoot bash -lc 'cd network && docker compose --env-file .env -f compose/docker-compose.yaml ps'
```

环境检查失败先解决Docker/WSL问题。修复脚本启动现有容器并预热自检链码，必要时重启peer，不清账本。确认orderer、三个peer、代理等容器正常运行，再启动业务服务。

## 常见问题

| 现象 | 处理 |
|---|---|
| npm.ps1被执行策略拦截 | 使用本教程的 `npm.cmd` |
| Node26或Node版本不符 | 切到Node22，重新确认每个终端的PATH，再安装/构建 |
| ECONNREFUSED、AI健康503 | 先查3101/3102，再查Docker、peer和四服务health |
| EADDRINUSE | 已有服务占用端口，检查原终端，不启动重复实例 |
| `npm ci` 报 `EPERM unlink esbuild.exe` | 在对应模块的运行终端按 Ctrl+C（审计 `serve` 或前端 `dev`），然后从失败模块重新执行 `npm ci` 和构建 |
| 浏览器CORS错误 | 统一127.0.0.1/localhost来源，核对四服务允许来源后重启相关服务 |
| 401/403 | 核对角色令牌与真实身份对应关系，不用agent令牌做主管审批 |
| 模型401、额度不足或超时 | 在学校平台核对密钥、额度、模型名；本机超时60000ms，先查原Run再决定是否新建 |
| 页面仍显示模拟数据或旧配置 | 核对六份 `.env.v2`，确认前端以 `--mode v2` 启动并重启相关进程 |
| 历史订单找不到 | 确认主通道、数据库路径和原账本实例，勿为找回数据重新部署 |

### 停机

使用启动脚本时按 Ctrl+C 停止该脚本启动的服务。复用的进程需回到原终端停止。停机时先在前端、AI、采购/供应商/审计的终端依次Ctrl+C，等待服务退出。需要停止Fabric时，在项目根目录执行：

```powershell
$projectRoot = (Get-Location).Path
wsl -d Ubuntu --cd $projectRoot bash -lc 'cd network && docker compose --env-file .env -f compose/docker-compose.yaml stop'
```

下次按[日常启动](#日常启动)恢复，不删除数据目录或账本卷。不要在仍有待定交易时直接强杀进程或清库。

## 实验记录与数据备份

AC-06 隔离空账本、AC-08 真链复验及真实 AI 页面闭环已有通过记录。正式矩阵 formal-01 共执行 176 轮，173 条通过，3 条 HEALTH 断言失败且缺少失败路径的 `commit.json`，归为 invalid。详见[实验结果与归档](artifacts/README.md)。

开发账本已于 2026-12-23 重置，旧测试采购不再出现在工作台。原有三个登录账号保留，旧会话已清除，需重新登录。

重置前账本卷、组织身份及各服务数据备份位于本机 `artifacts/private/development-reset-20261223_01/`。日常启动使用上述修复及启动步骤，无需再次重置。

历史样例 `closeout_20261220_03_task` 和 `closeout_20261220_03_run` 属于重置前的实例。当前演示请使用工作台实际显示的订单编号。

## 开发入口

- [答辩讲稿](docs/答辩讲稿.md)包含演示样例和常见问答。
- [答辩版改造计划](docs/defense-v2.md#original-plan)记录单人实施顺序及验收要求。
- [答辩版 v2 基线、接口与运行](docs/defense-v2.md)记录基线、注册登录、权限与各阶段实施结果。
- [v1 接口契约](docs/api-contract.md)定义四个服务的业务接口、链码、幂等与恢复规则。
- [共享采购样例](shared/fixtures/procurement-v1.json)提供固定需求和报价。

## 持续集成

[GitHub Actions](.github/workflows/ci.yml) 在 PR 更新、推送到 `main` 或手动触发时，使用 Node.js 22 分模块检查。链码和四个服务执行 `npm test`，审计服务另做类型检查，前端和网络自检链码执行构建。链码任务还会运行 `tests` 目录下的仓库自检。

CI 无需私钥、令牌或运行中的 Fabric 网络。空账本、并发提交和网关重启需要在隔离网络单独[真链复验](chaincode/README.md#真链复验)。

## 目录

```text
docs/
  api-contract.md                 v1 业务接口
  defense-v2.md                    v2 接口、基线和启动
shared/fixtures/                  公共输入样例
```

答辩版由一人实施。各模块的运行方法和验收记录见各自的 README。

| 目录 | 模块 |
|---|---|
| network/ | 网络与身份 |
| chaincode/ | TypeScript 链码 |
| services/gateway/ | 应用登录、会话与权限网关 |
| services/procurement/ | 采购与交易恢复 |
| services/supplier/ | 报价与供应商确认 |
| services/agent/ | 真实 AI 与工具 |
| services/audit/ | 独立审计 |
| web/ | 前端 |
| tests/、artifacts/ | 跨模块验收与脱敏结果 |


