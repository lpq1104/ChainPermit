# 项目启动指南

以下命令在 Windows PowerShell 执行，日常使用已准备好的本机配置。

## 日常启动

1. 打开 Docker Desktop，等待引擎运行。
2. 打开项目根目录终端，恢复已有 Fabric 网络，再启动应用。

```powershell
Set-Location 'D:\OneDrive\桌面\大三上\区块链导论\期末项目\ChainPermit'
$projectRoot = (Get-Location).Path
wsl -d Ubuntu --cd $projectRoot bash network/scripts/98-repair.sh
node scripts/start-v2.mjs
```

应用按供应商、采购、审计、智能体、登录网关、前端顺序启动。脚本复用已有服务，终端出现 ready 表示对应服务就绪。脚本启动了服务时保持终端打开，结束时按 Ctrl+C。SQLite 随服务自动打开，无需单独启动数据库。

打开 [登录入口](http://localhost:5173)，登录后自动进入本角色工作台。三角色演示使用三个独立浏览器配置文件。

## 首次配置或更新代码后

使用 Node.js 22.16 或后续 22.x 版本。新环境先按 [网络说明](../network/README.md)准备网络、证书及服务本机连接配置，再执行以下命令。已有本机配置无需重复生成。

```powershell
npm.cmd --prefix services/procurement ci
npm.cmd --prefix services/supplier ci
npm.cmd --prefix services/audit ci
npm.cmd --prefix services/agent ci
npm.cmd --prefix web ci
npm.cmd --prefix services/procurement run build
npm.cmd --prefix services/supplier run build
npm.cmd --prefix services/audit run build
npm.cmd --prefix services/agent run build
npm.cmd --prefix web run build -- --mode v2
```

首次切换到答辩版时执行一次 `node services/gateway/prepare-v2.mjs`，准备各服务的 `.env.v2`。更新代码后，先关闭受影响的旧服务进程，再按日常方式启动，脚本会复用仍在监听的旧进程。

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

## 注册与常见问题

已有账号直接登录。需要新账号时，在项目根目录按所需角色生成一次性邀请码，再通过登录页注册。

```powershell
node --env-file=services/gateway/.env.v2 services/gateway/main.mjs invite supervisor
node --env-file=services/gateway/.env.v2 services/gateway/main.mjs invite supplier
node --env-file=services/gateway/.env.v2 services/gateway/main.mjs invite auditor
```

用户名为 3—48 位英文字母、数字、下划线或连字符，密码至少 12 位。邀请码仅在命令执行时显示。

- 显示 unhealthy 时检查相应组织节点、证书路径和服务配置，智能体还需检查模型配置。
- 端口占用时先核对旧进程，关闭对应服务后重启。
- 保留 Docker 账本卷、network/organizations、各服务 data 及本机环境文件。已有网络通过修复脚本恢复。
- 业务流程、材料原件路径与阶段复验记录见[答辩改造记录](defense-v2.md)。

## 当前采购操作

开发账本已于 2026-12-23 重置，旧测试采购不再出现在工作台。原有三个登录账号保留，旧会话已清除，需重新登录。

1. 供应商登录后进入「商品报价」，填写物品名称、适用采购数量、单价、交付周期和保修期，点击「发布报价」。
2. 主管新建采购，可自由输入物品名称，也可选择已报价的物品。物品名称和数量需与供应商报价匹配。
3. 主管保存需求、授权并开始比价，再分别批准方案和签发凭证。
4. 智能体完成下单后，供应商核对接单，审计员查看同一订单的追溯记录。

同一物品可发布多份报价。已发布报价保留原版本，价格或条件调整时发布新报价。没有匹配报价时会显示无可行方案。当前仍绑定一家供应商，商品数量不再限制为键盘或十件。

重置前账本卷、组织身份及各服务数据备份位于本机 `artifacts/private/development-reset-20261223_01/`。日常启动使用上述修复及启动步骤，无需再次重置。
