# ChainPermit 链证

许可链上的智能体一次性采购授权与执行验证课程项目。

## 当前完成情况

当前代码已具备真实 AI → 主管审批 → 显式发证 → 链上消费 → OrgS 供应商确认 → OrgA 独立审计的完整运行路径，可启动进行人工测试。AC-06 隔离空账本、AC-08 真链复验及真实 AI 页面闭环已有通过记录。

正式矩阵 formal-01 已执行176轮：173条通过，3条 HEALTH 测试断言失败；这3条同时缺少失败路径的 commit.json，汇总归为 invalid，不是额外3个样本。尚不能宣称全部验收通过，详见 [实验结果与归档](artifacts/README.md)。

2026-12-21 本次文档核查时：采购3101、供应商3102不可访问，AI3104返回503，审计3103和前端5173返回200；这表示当时尚未全部启动。以下教程用于恢复完整运行，端口状态需以你执行时的检查为准。

## 1. 运行环境与数据保护

以下以本机 Windows PowerShell + Ubuntu WSL2 + Docker Desktop 为例。后端和前端在 Windows 运行，Fabric 网络命令在 WSL 运行。所有 PowerShell 命令中的 npm 使用 `npm.cmd`，避免执行策略阻止 npm.ps1。

- 使用 **Node.js 22.13 或更高的22.x版本**。AI和供应商明确要求小于23，不能直接沿用本机默认的Node26。将Node22所在目录放到当前终端PATH前面；每个新终端都应重新确认版本。
- Docker Desktop 使用 Linux 容器，启用 Ubuntu 的 WSL 集成。Docker 无法在 Windows 命令行找到时，也可在 WSL 内检查引擎；安装和检测细节见 [网络说明](network/README.md#61-一键部署推荐新机器)。
- 保留 `network/organizations/`、Docker账本卷、四个服务的 `data/`、各模块 `.env` 和 `web/.env.local`。这些本机配置和数据不随Git克隆交付。
- 恢复已有网络不使用 `-Reset`、`--reset`、`docker compose down -v` 或清库命令。隔离测试网络 `chainpermit-ac06` 不替代主网络。

先在项目根目录执行：

```powershell
node --version
npm.cmd --version
wsl --list --verbose
```

`node --version` 必须显示 `v22.x`。如果Ubuntu发行版名称不同，后文 `-d Ubuntu` 改为上面列出的实际名称。

本机已经有Node22时，在每个准备启动服务的PowerShell中，从项目根目录执行：

```powershell
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
. .\scripts\use-node22.ps1
```

脚本检测本机Node22并将其目录放到当前终端PATH最前面，不更改系统PATH或卸载Node26。本机已验证版本为v22.13.1。当前缓存位置不存在时，可使用 `. .\scripts\use-node22.ps1 -NodeDirectory '你的Node22目录'` 指定已安装目录。

## 2. 检查本机配置

已有 `.env` 直接沿用，**不要用模板覆盖**。新机器才在缺少文件时复制各模块 `.env.example`，填写真实配置；模板默认多为mock，复制完成不代表真链可用。

| 配置文件 | 运行要求 |
|---|---|
| `services/procurement/.env` | `SERVICE_MODE=real`，现用真实数据库路径，OrgP连接配置与真实身份会话 |
| `services/supplier/.env` | `SERVICE_MODE=real`，现用真实数据库路径，OrgS连接、证书与会话配置 |
| `services/audit/.env` | `SERVICE_MODE=real`，OrgA连接配置，`AUDITOR_TOKEN` |
| `services/agent/.env` | 模型密钥、学校网关及下述模型参数；使用 `start:real` 启动 |
| `web/.env.local` | `VITE_USE_MOCK=false`，四个后端URL、三角色令牌和真实agent身份 |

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

`start:real` 会从同机采购和供应商的 `.env` 读取真实角色会话，并强制真实服务/模型模式及 `./data/agent-real.sqlite`。所以即使agent `.env` 中旧的 `SERVICE_MODE=mock` 尚在，也必须用本教程的 `start:real`，不要改用普通 `start`。

前后端配置必须对应：

| 前端或调用方 | 必须对应的后端值 |
|---|---|
| `VITE_SUPERVISOR_TOKEN` | 采购 `AUTH_SESSIONS_JSON` 中主管会话的 token；供应商若使用同一主管会话，其 `SUPERVISOR_TOKEN` 也应一致 |
| `VITE_SUPPLIER_TOKEN` | 供应商 `SUPPLIER_TOKEN` |
| `VITE_AUDITOR_TOKEN` | 审计 `AUDITOR_TOKEN` |
| `VITE_AGENT_IDENTITY` | `network/identities/identity-map.json` 中 `orgp-agent-01` 的真实 canonicalIdentity |
| 采购 `SUPPLIER_AGENT_TOKEN` | 供应商 `AGENT_TOKEN` |

前端四个 `VITE_*_BASE_URL` 分别指向 `http://127.0.0.1:3101`、3102、3103、3104。四个服务的 `CORS_ALLOWED_ORIGINS` 应包含实际浏览器来源 `http://127.0.0.1:5173`；使用localhost打开页面时也要允许 `http://localhost:5173`。更改前端环境变量后重启Vite。

新机器没有证书、账本和本地配置，不能直接查询下文的历史订单。首次网络部署使用 `powershell -ExecutionPolicy Bypass -File network\setup.ps1`，再按 [采购](services/procurement/README.md)、[供应商](services/supplier/README.md)、[审计](services/audit/README.md)、[AI](services/agent/README.md) 的真实模式说明配置；它会创建新实例，不会恢复旧账本。

## 3. 恢复已有主网络

启动Docker Desktop，在**项目根目录**的PowerShell执行：

```powershell
$projectRoot = (Get-Location).Path
wsl -d Ubuntu --cd $projectRoot bash network/scripts/00-doctor.sh
wsl -d Ubuntu --cd $projectRoot bash network/scripts/98-repair.sh
wsl -d Ubuntu --cd $projectRoot bash -lc 'cd network && docker compose --env-file .env -f compose/docker-compose.yaml ps'
```

环境检查失败先解决Docker/WSL问题。修复脚本启动现有容器并预热自检链码，必要时重启peer，不清账本。确认orderer、三个peer、代理等容器正常运行，再启动业务服务。

## 4. 安装依赖与构建

首次安装或拉取更新后，在项目根目录、Node22终端执行。已有服务运行时先在其终端Ctrl+C停止，再更新依赖和构建；不要同时执行故障矩阵。

```powershell
$modules = @('chaincode', 'services/procurement', 'services/supplier', 'services/audit', 'services/agent', 'web')
foreach ($module in $modules) {
    npm.cmd --prefix $module ci
    if ($LASTEXITCODE -ne 0) { throw "依赖安装失败：$module" }
    npm.cmd --prefix $module run build
    if ($LASTEXITCODE -ne 0) { throw "构建失败：$module" }
}
```

根目录没有统一npm启动脚本，不要在根目录执行 `npm start`。链码构建只生成本地文件，不会自动升级链上链码；如果更新涉及业务实现，应重新核对冻结版本和实际部署，不能仅重启HTTP服务就当作链码已更新。

## 5. 分五个终端启动

各终端从项目根目录开始，先确认 `node --version`。已监听的服务不再启动第二实例，避免端口冲突及同库双进程。

终端1，采购：

```powershell
Set-Location services/procurement
npm.cmd start
```

终端2，供应商：

```powershell
Set-Location services/supplier
npm.cmd start
```

终端3，审计：

```powershell
Set-Location services/audit
npm.cmd run serve
```

先检查这三个服务健康，再启动终端4，AI：

```powershell
Set-Location services/agent
npm.cmd run check:real
npm.cmd run start:real
```

`check:real` 不调用模型，仅检查本地配置、密钥是否存在及采购/供应商健康，不证明模型额度或令牌权限有效。若当前PowerShell继承了旧的 `DEEPSEEK_API_KEY`，它会优先于 `.env`；确认要使用文件中的密钥时，在AI终端启动前执行 `Remove-Item Env:DEEPSEEK_API_KEY -ErrorAction SilentlyContinue`。

终端5，前端：

```powershell
Set-Location web
npm.cmd run dev -- --host 127.0.0.1 --port 5173 --strictPort
```

`--strictPort` 防止端口占用时静默换到5174。打开：

- [采购主管](http://127.0.0.1:5173/supervisor)
- [供应商](http://127.0.0.1:5173/supplier)
- [审计](http://127.0.0.1:5173/audit)

## 6. 确认完整运行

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

## 7. 从页面检查完整结果

先查已有记录，不调用模型、不重复写入：

1. 主管页查询/恢复 `taskId=closeout_20261220_03_task`、`runId=closeout_20261220_03_run`，应看到Completed、报价C、金额190000分（1900元），计划Approved、凭证Consumed。
2. 供应商和审计页查询订单 `o_35714a32032edb5513a7b078a01a5c9e9963b7bae82b21bbabfc6ed8ff9b05b6`。供应商应显示Confirmed及确认交易；审计从OrgA读取Grant/Approval/Permit/Execution/Order五类历史。
3. 按 [人工检查指南](docs/manual-check.md#材料核验) 上传仓库中的三份材料原件核验：原件MATCH，修改副本MISMATCH，不提供文件MISSING。

以上编号属于保留账本的本机实例，换机器或新建网络后不存在是正常情况。

需要从头人工跑一轮时，使用全新前缀（例如 `manual_20261221_02`），按页面顺序操作：

```text
创建Task → 创建Grant → 启动Run → 等待AI方案
→ 人工审批 → 显式发证 → 等待消费完成
→ 供应商确认 → OrgA查询与材料核验
```

新建Run会消耗学校模型额度，后续动作会真实写入开发链。等待方案时不要反复启动新Run。遇到202、UNKNOWN或请求中断，保存原operationId/requestId/txId并按原编号恢复；不要换号重买。人工测试与formal样本分开。

## 8. 常见问题与停机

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
| 页面仍显示mock或旧配置 | 确认 `.env.local` 中 `VITE_USE_MOCK=false`，重启Vite；AI用 `start:real` |
| 历史订单找不到 | 确认主通道、数据库路径和原账本实例，勿为找回数据重新部署 |

停机时先在前端、AI、采购/供应商/审计的终端依次Ctrl+C，等待服务退出。需要停止Fabric时，在项目根目录执行：

```powershell
$projectRoot = (Get-Location).Path
wsl -d Ubuntu --cd $projectRoot bash -lc 'cd network && docker compose --env-file .env -f compose/docker-compose.yaml stop'
```

下次从第3节恢复，不删除数据目录或账本卷。不要在仍有待定交易时直接强杀进程或清库。

## 开发入口

1. [统一接口契约](docs/api-contract.md)：四个HTTP服务、请求响应JSON、公共类型、链码、身份、幂等与恢复；全团队唯一接口基线。
2. [开发对接与验收](docs/development-handoff.md)：已确定技术选择、配置交付、开发顺序、联调和通过条件。
3. [成员工作要求](docs/成员工作要求/成员工作要求索引.md)：1—9号各自目录、节点交付、对接人与完成标准。
4. [共享采购样例](shared/fixtures/procurement-v1.json)：固定Task与A—D报价；真实每轮替换关联ID并重算摘要。

接口遵循2026-12-13定稿的v1.0设计基线，当前验收状态以上文及最新冻结/实验记录为准。原[项目策划书](链证_ChainPermit_项目策划书.md)与[12天分工](链证_12天简要分工与任务清单.md)保留作背景，开发遵循上方最终规范。

## 持续集成

[GitHub Actions](.github/workflows/ci.yml) 在 PR 更新、推送到 `main` 或手动触发时，使用 Node.js 22 分模块检查。链码和四个服务执行 `npm test`，审计服务另做类型检查，前端和网络自检链码执行构建。链码任务还会运行 `tests` 目录下的仓库自检。

CI 无需私钥、令牌或运行中的 Fabric 网络。空账本、并发提交和网关重启需要在隔离网络单独[真链复验](chaincode/README.md#真链复验)。

## 目录与责任

```text
docs/
  api-contract.md                 唯一接口契约
  development-handoff.md          开发、联调与验收
  成员工作要求/                   个人工作清单与索引
shared/fixtures/                  公共输入样例
```

模块责任如下；实际实现与验收状态见各模块README：

| 目录 | 负责人 |
|---|---|
| network/ | 2号网络与身份 |
| chaincode/ | 3/4号同一TypeScript链码包 |
| services/procurement/ | 1号采购后端与恢复 |
| services/supplier/ | 5号报价与OrgS确认 |
| services/agent/ | 6号真实AI与工具 |
| services/audit/ | 7号OrgA审计 |
| web/ | 8号三角色前端 |
| tests/、artifacts/ | 9号跨模块验收与脱敏结果 |


