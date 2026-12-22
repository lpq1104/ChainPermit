# 答辩版 v2 基线、接口与运行

## 阶段 0 基线

- 本轮起点为 Git `44ab8178c429c4f443ccef4951611c9fc4775273`。正式冻结的业务代码版本为 `933dc9e0bdc58e201c88cbce329cb614ac3a1074`。回归使用[冻结说明](freeze-final-20261221.md)、[冻结清单](../artifacts/freeze-20261221/freeze-manifest.json)和[正式批次摘要](../artifacts/formal-01/summary.json)。旧批次 173/176 属于旧版本。
- 四个应用服务继续使用现有接口和数据库，保留独立组织节点读取。v1 接口定义见[原契约](api-contract.md)，应用当前使用的身份见[证书映射](../network/identities/identity-map.md)。
- 采购申请列表的数据源是采购数据库及其业务关联。供应商和审计索引在阶段 4 接入，候选来源是各自组织已经提交的有效订单交易。索引的枚举、历史回填和覆盖范围需在接入时验证。详情继续走组织本身的单笔查询路径。
- 旧订单候选为 `o_35714a32032edb5513a7b078a01a5c9e9963b7bae82b21bbabfc6ed8ff9b05b6`，来源为[真实 AI 闭环记录](../artifacts/ai-ui-closeout/final-status.json)，复验仍需确认当前账本包含该订单。
- 本轮启动前本机 3101 和 3102 无响应，3103 返回 200，3104 返回 503。

## 阶段 1 接口与权限

| 方法与路径 | 规则 |
|---|---|
| `POST /auth/register` | JSON 传入 `invitation`、`username`、`password`，成功返回 201。邀请码确定组织、角色和业务身份。兑换和账号创建同事务完成。 |
| `POST /auth/login` | JSON 传入用户名和密码。成功返回 HttpOnly Cookie，SameSite=Strict，HTTPS 使用 Secure。有效期 8 小时。 |
| `GET /auth/me` | 返回账号编号、用户名、组织、角色和用于绑定当前页面的 `browserId`。 |
| `POST /auth/logout` | 撤销当前会话并清除 Cookie。 |
| `GET /auth/context`、`PUT /auth/context` | 按应用账号读写恢复上下文，包括旧页面待查编号。业务接口仍会独立校验这些编号的归属。 |
| `/gateway/{service}/api/v1/…` | 仅转发网关允许的路径和方法，保留 v1 业务响应与 202 待查语义。 |

非 GET 请求必须来自配置的 `WEB_ORIGIN`。除注册、登录和查询本人外，页面同时发送本次登录的 `X-ChainPermit-Session`。切换账号后，即使旧标签页尚未重载，旧页面的绑定值也不会被新会话接受。无有效会话返回 401，角色或操作越权返回 403。对象级拒绝沿用上游的 403 或 404 隐藏规则。

| 应用角色 | 持有证书的服务身份 | 允许通过网关的业务操作 |
|---|---|---|
| 采购主管 | `orgp-supervisor` | 需求、授权和撤销，审批和签发，执行和订单查询，启动及查询本人比价 |
| 供应商 | `orgs-supplier-01`，供应商编号 `supplier_01` | 本供应商订单和操作查询，确认接单 |
| 审计员 | `orga-auditor` | 订单追溯、登记材料查询和文件核验 |
| 智能体 | `orgp-agent-01` | 走服务间接口提交方案和消费凭证 |

每个真实业务身份只绑定一个启用账号。现有采购服务校验需求等对象的签名身份，智能体校验比价任务归属，供应商从自己的业务身份核验订单和确认操作。审计查询依赖审计组织自身的读取权限。注册应用账号不会生成 Fabric 证书。

## 本机运行

Docker Desktop 与主网络运行后，在仓库根目录执行 `node scripts/start-v2.mjs`。
脚本按供应商、采购、审计、智能体、登录网关、前端的顺序启动缺失的服务，复用已运行的服务。SQLite 随应用自动打开。使用 [采购主管入口](http://localhost:5173/supervisor)。脚本启动了新进程时请保持终端打开。

电脑重启后，先打开 Docker Desktop。若主网络容器已停止，在仓库根目录的 PowerShell 恢复已有网络。

```powershell
$projectRoot = (Get-Location).Path
wsl -d Ubuntu --cd $projectRoot bash network/scripts/98-repair.sh
node scripts/start-v2.mjs
```

### 手动启动和首次配置

使用 Node.js 22.16 或更新版本。先按各服务 README 构建并确认原有真实连接配置。以下命令从仓库根运行。本机已有六份被 Git 忽略的 `.env.v2`，只需在新环境首次准备时执行生成命令。旧服务的 `.env` 作为本机回退配置保留。

```powershell
node services/gateway/prepare-v2.mjs
node --test services/gateway/server.test.mjs
```

切换时先停旧版应用进程，确认四个端口都由 v2 进程接管。各服务在自己的工作目录执行，SQLite 相对路径按原目录解析。

| 目录 | 命令 |
|---|---|
| `services/procurement` | `node --env-file=.env.v2 dist/src/server.js` |
| `services/supplier` | `node --env-file=.env.v2 dist/src/main.js` |
| `services/audit` | `node --env-file=.env.v2 --import tsx src/serve.ts` |
| `services/agent` | 先在当前 PowerShell 执行 `$env:DEEPSEEK_API_KEY = $null`，再执行 `node --env-file=.env.v2 dist/src/main.js` |

在仓库根启动网关，并按需签发三个邀请码。邀请码命令会在本机终端输出一次明文。

```powershell
node --env-file=services/gateway/.env.v2 services/gateway/main.mjs
node --env-file=services/gateway/.env.v2 services/gateway/main.mjs invite supervisor
node --env-file=services/gateway/.env.v2 services/gateway/main.mjs invite supplier
node --env-file=services/gateway/.env.v2 services/gateway/main.mjs invite auditor
npm.cmd --prefix web run dev -- --mode v2
```

打开 `http://localhost:5173`。登录后按角色进入原业务页。注册用户名使用 3–48 位英文字母、数字、下划线或连字符，密码至少 12 位。禁用某账号运行 `node --env-file=services/gateway/.env.v2 services/gateway/main.mjs disable <用户名>`。

真实模式前端通过 Vite 代理使用同源路径。部署静态产物时，反向代理应将 `/auth/` 和 `/gateway/` 转至环回地址上的网关，并将 `WEB_ORIGIN` 配置为实际 HTTPS 源。四个上游服务限定可信内部访问。本机配置使用环回地址。回退时停止 v2 网关与进程，使用原配置从冻结版本启动。

## 阶段 1 本机复验

| 检查 | 结果 |
|---|---|
| 网关自动化 | 并发邀请码只兑换一次，过期邀请和自报角色被拒绝。无会话为 401，越权为 403。退出、禁用和过期会话失效，恢复上下文按账号隔离。202 待查响应及原操作编号保持。 |
| 真实上游切换 | 四个服务均拒绝切换前的会话令牌。网关使用临时内存账号验证主管读取历史需求和比价、供应商与审计读取同一历史订单，均返回 200。供应商审批请求返回 403。 |
| 前端 | v2 类型检查和生产构建通过。Vite 公开变量仅保留 mock 开关和智能体业务身份。 |
| 健康与待验收 | 清除智能体进程继承的旧模型密钥后，四个服务均返回 200。Edge 已验证主管登录。新比价与下单需在业务流程验收时复验。 |

临时复验账号使用内存数据库。正式使用前按需签发邀请码。旧版正式实验材料保留供版本对照。

## 阶段 2 工作台

前端使用 `npm.cmd --prefix web ci` 安装锁定依赖。首次升级旧环境时先运行 `npm.cmd --prefix services/procurement run build`，重启采购服务、网关和前端，使最近申请接口生效。

- 采购主管进入工作台后，`GET /gateway/procurement/api/v1/tasks` 按主管签名身份过滤，按创建时间倒序返回最近 8 笔申请和每笔最新方案编号。页面逐笔查询方案、凭证和下单结果。预算按人民币元显示，提交时转换为分。列表时间为申请时间。
- 待审批和待签发仅统计上述申请。执行异常依据账号已保存的比价记录核对，跨任务的完整执行异常列表待接入。核验失败时显示提示，计数显示为横线。
- 供应商和审计员可按订单号核验，详情分别查询各自组织。当前列表展示本账号最近一次核验的订单，组织索引和历史回填留在阶段 4。
- Edge 已验证主管工作台、详情、新建入口和退出，检查了 1366×768 与 390×844 布局。供应商与审计使用独立内存账号，通过真实上游读取同一历史订单。旧版页面选择器和直连令牌的自动化脚本仅适用于冻结版本。
