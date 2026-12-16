# 采购服务：Task与Plan开发阶段

负责人：1号lpq。代码路径：`services/procurement/`。接口依据：[统一接口契约](../../docs/api-contract.md)。当前已完成第一批基础设施和第二批Task/Plan输入流程，尚未接入真实Fabric及完整采购业务闭环。

2026-12-16已完成采购端接口缺口核查和测试基线复验：[逐项实现清单](IMPLEMENTATION-CHECKLIST.md)、[Node 22复验命令与19项测试结果](BASELINE.md)。本目录`.node-version`记录本次验证版本22.13.1，未更改全局Node。

## 1. 已实现与边界

| 能力 | 当前状态 |
|---|---|
| TypeScript严格检查、Fastify HTTP服务、统一错误 | 已实现 |
| 配置校验、独立主管/agent会话、拒绝自报身份 | 已实现 |
| CORS预检、请求大小限制、mock标记 | 已实现 |
| SQLite迁移、外键、唯一索引、WAL及持久化 | 已实现 |
| Operation创建、参数冲突、归属查询、txId绑定、重启待查 | 内部仓储已实现；HTTP只提供归属查询 |
| `/health`、`GET /api/v1/operations/:operationId` | 已实现 |
| POST/GET Task、POST/GET Plan | 已实现；新Plan须通过Grant及报价查询校验 |
| 审批唯一关联 | 内部事务仓储已实现；HTTP审批仍503，不生成Approval |
| 其余链上采购业务接口 | 路由及角色限制已预留，合法角色调用返回503，未执行交易 |
| mock/real账本边界 | 已分开入口；两者均不执行或伪造账本交易 |
| 真实证书签名、Gateway提交/状态追查 | 第三批接入，目前real健康返回503 |

mock健康200只表示本地基础设施可用，`fabric.status=NOT_CONFIGURED`仍明确显示；不代表链上闭环可用。real模式没有真实Gateway时，健康及链上业务写入返回503；链下Task仍可创建和查询，新Plan因无法查询Grant而503。不得用当前mock做正式实验。

SQLite不保存可供执行的Grant/Permit/Order权威副本，不在本地扣链上预算。未来的`recordCommit`只能由真实Gateway观察结果驱动；测试中的合成交易状态不是运行证据。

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
| COMMIT_WAIT_MS | 10000；100—120000；本批只校验并预留，尚无提交操作 |
| AUTH_SESSIONS_JSON | 必填；严格数组，最少含主管及默认agent |
| MOCK_READ_MODEL_PATH | 可选，只允许mock；只读Grant/Quote样例文件；与HTTP供应商配置互斥 |
| SUPPLIER_BASE_URL | 可选，例如http://localhost:3102；仅origin，不能带路径、用户名或密码 |
| SUPPLIER_AGENT_TOKEN | 与SUPPLIER_BASE_URL同时设置；供应商服务认可的agent令牌，不自动转发调用者令牌 |
| SUPPLIER_TIMEOUT_MS | 5000；100—30000；覆盖响应头与响应体读取 |

每条会话包含`token/role/organization/identityAlias/canonicalIdentity`，只允许OrgP，role仅supervisor/agent，token为32—256位ASCII字母数字、_、-。令牌、alias和canonicalIdentity不可重复；主管和agent不能映射到同一真实身份。mock身份使用`mock:`前缀，real拒绝该前缀。令牌轮换时保留canonicalIdentity，原Operation归属不变。

canonicalIdentity来自证书登记映射，不能由HTTP body或Header覆盖。当前只完成应用会话隔离及类型明确的签名适配入口；真实证书与签名器的匹配将在接Gateway时检查。

## 4. 当前可调用接口

```powershell
Invoke-RestMethod http://127.0.0.1:3101/health
```

除health和OPTIONS预检，均须Bearer会话。使用从本地配置读取的令牌，不把它粘贴到命令历史、截图或群消息。`GET /api/v1/operations/<operationId>`仅允许原真实发起身份查询；不存在或他人记录均404，不返回内部身份、参数摘要。

| 路径 | 会话与行为 |
|---|---|
| POST /api/v1/tasks | 主管；严格TaskInput，绑定主管和默认agent，链下创建 |
| GET /api/v1/tasks/:taskId | 所属主管/绑定agent；Grant未创建也可查询 |
| POST /api/v1/plans | agent；校验任务、Grant、所有引用报价及摘要后保存PendingApproval |
| GET /api/v1/plans/:planId | 所属主管/绑定agent；不把本地预留当作已审批 |

同ID同不可变输入返回replayed=true，不同输入409，跨任务查询404。quoteRefs顺序不影响幂等；改变rationale也须使用新planId。已存Plan重试直接返回原结果，不因依赖离线而创建第二份方案；这不意味着当前Grant仍有效，执行仍须链上重新检查。

没有公开Operation创建接口；HTTP审批仍不可用，不能通过当前路由创建批准结果。不要为了页面演示添加能自报VALID或txId的入口。

其余链上采购路由已按契约预留：错误角色403，正确角色503/DEPENDENCY_UNAVAILABLE；它们不是已完成的链上业务实现。未知路由404、无效会话401、非法ID/JSON/query400、超过请求上限413。响应统一封套，mock附`meta.mode=mock`。

### 本地只读mock联调

在setup:dev生成的本地.env中显式添加：

```dotenv
MOCK_READ_MODEL_PATH=./fixtures/plan-read-model.example.json
```

重启后，使用共享fixture的demo01_task/demo01_grant和接口契约C1/C3请求。样例身份必须与setup:dev默认mock身份一致。先用主管创建Task，再用agent提交Plan，预期PendingApproval及meta.mode=mock；重复请求返回原对象。样例Grant只是只读开发输入，不会写入账本，也不产生有效授权、预算变化或订单。样例只覆盖demo01编号；换编号时须同步修改自己的本地只读样例和摘要，不改共享fixture来覆盖既有业务。

默认不启用mock读模型，新Plan在没有真实Grant查询入口时返回503。真实模式禁止该配置。HTTP供应商适配器已可按版本查询报价，但真实端到端Plan提交仍等待第三批Grant查询入口；配置HTTP供应商不会自动绕过Grant检查。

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
  domain/         Task/Plan/Quote/Grant严格类型及摘要兼容入口
  repositories/   不可变输入、审批唯一预留
  services/       方案校验与保存编排
  integrations/   只读mock及供应商HTTP适配
  routes/         Task/Plan HTTP处理器
scripts/
  setup-dev.mjs   本地随机mock凭据初始化
test/            配置、接口、仓储、真实进程重启测试
```

SQLite迁移v2新增mock/real模式绑定和不可变输入触发器；迁移v1保持原样，不删除第一批数据。已有未分类记录不能自动划入real；切换模式须使用独立数据库路径，不清空现有数据。每个数据库仍只运行一个服务进程。

审批仓储reserve将Operation及planId→approvalId关联放在同一SQLite事务中；冲突全部回滚。它只用于后续提交前的预留，不会把Plan改成Approved，也不会暴露未确认approvalId。operationId仅在待查时返回。

3/4号链码及共享摘要实现现已交付。目前domain/inputs.ts的planDigest仍是契约兼容入口，并用共享fixture验证一致；第三批接共享函数时只替换该入口，不改算法或共享目录。

## 6. Operation恢复规则

1. 后续业务处理器先验证输入，再调用`begin`落盘，之后才允许发送交易；`fingerprint`仅是已校验操作输入的摘要，不能代替3号维护的planHash/payloadHash。
2. 同身份、动作、业务键及参数返回同Operation；参数改变409。数组语义的规范化由对应业务处理器负责，仓储不会擅自排序数组。
3. 拿到txId立即`attachTransaction`，已有txId不能换成另一个交易。真实提交观察结果必须与该txId一致，才能记VALID/INVALID；最终状态不可回退。
4. 启动时把遗留PENDING转成UNKNOWN，保留txId及原编号；没有txId也不能证明未发送。不会自动发送、自动报失败或生成新请求。
5. 本批保留UNKNOWN供查询，不会后台追查Fabric。INVALID也保留记录并阻止仓储直接重试；第三批实现重读链上业务与恢复协调后，再接允许重试的策略。

本批按每个SQLite文件一个服务进程部署，尚不支持多实例恢复协调。SQLite同步API适用于课程原型本地小规模负载，不能据此声称生产级吞吐。

## 7. 验证

```powershell
npm.cmd ci
npm.cmd run check
npm.cmd test
```

测试使用临时文件数据库，不读取本地`.env`，不清空业务数据。19项测试覆盖第一批基础能力，以及Task/Plan身份与幂等、参数和报价篡改、Grant状态/预算预检查、原子审批预留回滚、数据库升级与模式隔离、供应商HTTP版本校验/超时/重定向/无效响应。自动合成提交结果只用于仓储状态机测试。

上述19项测试已在Node 22.13.1和26.5.0通过。本批仍没有真实Fabric验收证据。
