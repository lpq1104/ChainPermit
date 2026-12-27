# 6 号 xhy · AI 采购智能体

答辩版 v2 的[多供应商补充验收](../../docs/report/6号_xhy.md#多供应商补充验收)使用真实模型和 Fabric。**三笔订单均获供应商确认，其中两笔由脚本以主管身份改选报价。** 四项服务在真实模式下连续三轮通过健康检查。

冻结版 [formal-01](../../docs/report/6号_xhy.md#正式实验结果) 的四组 AI 用例通过 33/33 轮。独立健康检查 `CP-HEALTH-001` 的 3 轮断言失败，项目整体为 [173/176 轮通过](../../artifacts/README.md)。两批结果分开统计。

本服务实现 [接口契约 A7](../../docs/api-contract.md#http) 的 Run 和 Trace API。新版申请使用 `AI_REVIEW` 多供应商询价，主管可以采纳模型推荐或改选其他合格报价。旧版 `FASTEST_DELIVERY` 按固定规则选择，模型解释结果。两种流程都要经过主管审批和单独发证，智能体才能消费凭证。

## 答辩版 v2

按[答辩版运行说明](../../docs/defense-v2.md)准备网络、四个后端、登录网关和前端。以下命令从仓库根目录执行。

1. **首次配置**。先准备四个后端各自的 `.env` 和真实身份。模型地址、模型名和对应密钥放在 `services/agent/.env`。运行 `node services/gateway/prepare-v2.mjs` 生成六份本机配置。已有任一 `.env.v2` 时脚本会拒绝覆盖。
2. **启动或更换密钥**。构建各服务后，在已有配置的环境运行 `node scripts/start-v2.mjs`。智能体使用 `services/agent/.env.v2`，修改原 `.env` 不会同步到这个文件。更换模型密钥时更新智能体的 `.env.v2`，再重启智能体。脚本会复用已运行的服务，切换版本时先停掉旧进程，避免同库双开。密钥和角色令牌都留在后端。
3. **现场查看**。主管打开申请后，页面通过 `GET /gateway/agent/api/v1/tasks/:taskId/inquiry` 读取询价，通过 `GET /gateway/agent/api/v1/tasks/:taskId/run` 按主管别名和任务编号读取最近的运行。结束询价前可能已有推荐但还没有 Run，此时 `data.run=null`。刷新报价或查看进度无需再次评审。

### 多供应商询价与模型调用

按[采购演示](../../README.md#采购演示)操作。以下两个动作会调用配置的真实模型，请勿输入敏感信息。

- **分析需求**使用 `ExtractDemand` 整理原文，主管核对预算、公开规格和内部偏好。草稿不会自动发布询价，也可以跳过分析直接填写。
- **AI 综合评审**先核对任务、授权名单、商品和数量，再按预算、交期、保修筛选。没有合格报价时不调用模型。评审请求包含需求、内部偏好、规格和合格报价，包括供应商自述。服务只接受单次 `SubmitPlan` 工具返回的候选编号、版本和理由，编号与版本须属于同一份合格报价。此处只保存推荐。

供应商更新报价后，旧推荐失效。主管以当前询价版本确认选择，改选须填写理由。结束询价后，Run 按编号和版本回读主管选中的报价，核对快照摘要后提交待审批方案。此步骤复用已保存的评审结果。规格与售后承诺仍需人工核实。

新运行的 `GetQuote` 轨迹在 `output.quotes` 保留结构化字段，省略供应商自由文本。真实模式下，核实订单后，智能体在保存完成状态的同一事务中排队归档报价快照、智能体过程记录和执行日志。报价快照另存询价响应、模型推荐和人工选择。网关异步登记材料摘要，归档待查时不要重新下单。

### 离线复验

在仓库根目录执行 `python -X utf8 docs/report/course/tools/check_evidence.py`，从 [Git 归档](../../docs/report/course/README.md#离线复核)核对服务模式、审批与发证拒绝记录、三笔订单和材料摘要。此命令不调用模型或访问实时账本。

从仓库根目录执行 `npm.cmd --prefix services/agent test`。[评审测试](test/inquiry-review.test.ts)对相同报价分别传入交期和价格偏好，检查候选过滤、编号与版本绑定、越权字段拒绝以及无合格报价时跳过模型。模型响应由测试指定，仅验证请求和校验逻辑。

构建采购、供应商和智能体后，执行 `node tests/rfq.mjs`，检查多家供应商响应、旧推荐失效和主管改选。该脚本使用内存库和模拟授权、模型响应，不写入 Fabric。

## v1 单服务开发与冻结版复验

以下 `npm start`、`npm run check:real` 和 `npm run start:real` 读取旧版 `.env`。v2 网关使用单独生成的会话，不能混用两套启动方式。

在 `services/agent` 目录使用 Node.js 22 和 npm。实测版本为 Node.js 22.24.0、npm 10.9.9、TypeScript 5.9.3 和 Zod 4.6.7。

```powershell
npm.cmd ci
npm.cmd test
npm.cmd start
```

按 [.env.example](.env.example) 补齐本地 `.env`。已有模型配置可以保留，主管令牌与 1 号采购服务一致，两个 agent 令牌分别取采购和供应商配置。多个主管可以用 `SUPERVISOR_SESSIONS_JSON` 配置固定的别名和令牌，令牌轮换时沿用原来的别名。`.env` 和 `data/` 由仓库忽略。

- `SERVICE_MODE=mock` 使用 mock 响应封套，覆盖询价、方案提交和等待审批。`MODEL_MODE=real` 调用 DeepSeek，`MODEL_MODE=mock` 使用固定解释，后者用于本地开发。
- `SERVICE_MODE=real` 要求真实采购和供应商服务及 `MODEL_MODE=real`。搭配 `MODEL_MODE=mock` 时智能体会在启动时拒绝配置。SQLite 文件绑定运行模式，切换模式时使用独立的文件，例如 `DATABASE_PATH=./data/agent-real.sqlite`。真实模式的健康检查要求采购服务的 `fabric` 和供应商服务的 `orgS` 均为 `UP`。`PROCUREMENT_BASE_URL` 和 `SUPPLIER_BASE_URL` 可改为联调地址。
- 默认模型 `deepseek-flash`，非思考模式，`temperature=0`，最多 384 个生成 tokens。`formal-01` 使用下方同济网关参数。[DeepSeek 工具调用说明](https://api-docs.deepseek.com/zh-cn/guides/tool_calls/)

默认地址 `http://127.0.0.1:3104`，开放 `GET /health`。前端用主管会话调用 `POST /api/v1/runs`、`GET /api/v1/runs/:runId` 和 `GET /api/v1/runs/:runId/traces`。跨机器部署设置 `HOST` 和前端的地址；`CORS_ALLOWED_ORIGINS` 接受逗号分隔的 origin。

```powershell
Invoke-RestMethod http://127.0.0.1:3104/health
```

### 9 号同机验收（CP-AI-001 至 004）

先停掉占用 3104 的旧实例。按 [采购交接说明](../procurement/HANDOFF.md) 和 [供应商真实启动清单](../supplier/REAL.md) 启动两个真实服务。两个服务的本地 `.env` 均需设置 `SERVICE_MODE=real`，与运行中的配置一致。以下命令在 `services/agent` 执行。

```sh
npm ci
npm run build
npm run check:real
```

预检只读本机文件，并向采购和供应商各发一次不带令牌的 `GET /health`。它不访问模型、不打开运行库、不发起任务。没有模型密钥也可以先检查服务。

| 检查项 | 通过条件 |
|---|---|
| 采购会话 | 从 `AUTH_SESSIONS_JSON` 取首个主管和 `DEFAULT_AGENT_ALIAS` 指定的 agent，均使用真实 OrgP 身份。9 号脚本取首个 agent，多会话时请确保它就是默认 agent。 |
| 供应商会话 | 采购的 `SUPPLIER_AGENT_TOKEN` 与供应商的 `AGENT_TOKEN` 一致。`SUPPLIER_BASE_URL` 指向本机供应商，例如 `http://127.0.0.1:3102`。 |
| 服务健康 | 两端均报告 `mode=real`，采购 `fabric`、供应商 `orgS` 均为 `UP`。预检不验证业务令牌的实际权限。 |

[正式批次](../../artifacts/formal-01/batch-manifest.json)和 12 月 20 日的预跑采用了下列参数。配置文件为 `services/agent/.env`，模型名字段为 `MODEL_ID`，旧任务单中的 `MODEL_NAME` 不生效。获准调用后，将该网关签发的密钥填入本机 `DEEPSEEK_API_KEY`。切换地址时同时更换对应密钥，检查终端是否继承了旧环境变量。密钥只留在后端。无需为查阅既有结果重新发起任务。

```dotenv
DEEPSEEK_BASE_URL=https://agi.tongji.edu.cn/v1
MODEL_ID=DeepSeek-V4.1-Flash
MODEL_TEMPERATURE=0
MODEL_MAX_TOKENS=4096
MODEL_TIMEOUT_MS=60000
```

此前 384 个生成 token 的上限曾导致回复截断，20 秒超时也曾导致任务失败。网关返回 `stop` 或 `tool_calls` 时，智能体仍须收到一次完整的 `SubmitPlan`，并核对报价编号、版本和参数。`length`、纯文本或多次工具调用均会被拒绝。

```sh
npm run start:real
# 另一终端
curl http://127.0.0.1:3104/health
```

此入口会重做预检，固定服务和模型均为 `real`，仅监听 `127.0.0.1:3104`。会话只在内存中组装，使用本机两服务的 `PORT`（默认 3101、3102），覆盖智能体原来的模式、服务地址、会话与数据库配置。启动时会恢复 `data/agent-real.sqlite` 中未结束的 Run，可能继续调用模型或消费已批准的凭证。仅检查环境时请用 `check:real`。

3104 的健康检查会查询模型列表。确认 HTTP 200、`data.mode=real` 且五项依赖均为 `UP` 后再用新编号跑验收。健康通过不证明已生成方案或订单。CP-AI-001 还须由主管审批并发证，再查原 Execution 和 Order。跨机部署使用上面的手动配置和 `npm start`。

### 查阅已完成的运行

[12 月 20 日页面预跑](../../docs/closeout-20261220.md)的 `runId` 为 `closeout_20261220_03_run`。在保留原运行库的环境中，主管可用原会话只读查询以下路径。

- `GET /api/v1/runs/closeout_20261220_03_run` 查看 `Completed` 状态和执行编号。
- `GET /api/v1/runs/closeout_20261220_03_run/traces` 查看 `SubmitPlan` 的模型名、耗时与 token 用量。预跑配置见组长复验记录，正式参数见批次清单。

新环境不会自动恢复这笔运行。可直接查看[续验记录](../../artifacts/ai-ui-closeout/closeout_20261220_03-resume-1797780609182/result.json)，无需模型密钥。该轮为 `formal=false`，不计入上方 33 轮。

### 与 8 号前端联调（v1）

前端设置 `VITE_USE_MOCK=false` 后通过 HTTP 访问服务。按[前端操作单](../../web/README.md)选择测试范围。

- 操作单 A 只查询已有订单和审计记录时，无需启动 Run，也无需调用模型。若同时检查 3104 的健康状态，智能体仍须使用上面的有效配置。
- 操作单 B 调试主管页到等待审批时，可让采购、供应商和智能体均使用 `SERVICE_MODE=mock`，智能体设 `MODEL_MODE=mock`。验证真实审批、发证和消费时，服务和模型都用 `real`，模型密钥仅放在智能体后端。
- 主管用已创建的 `taskId` 和本轮新 `runId` 启动 Run。智能体接受的两个编号均为 1–96 个英文字母、数字、下划线或短横线。刷新或重试时沿用原编号。进入 `WaitingApproval` 后，从 Run 的 `data.planId` 读取智能体生成的方案编号，前端无需预填。

### 本地模型联调

联调脚本在临时端口和数据库中启动组内采购与供应商的 mock 入口，自动创建测试会话，使用本机模型 Key 调用一次真实 DeepSeek，验证正常报价和无解。先在 `services/procurement` 和 `services/supplier` 分别执行 `npm.cmd ci`、`npm.cmd run build`，再回到 `services/agent` 运行以下命令。

```powershell
npm.cmd run build
npm.cmd run smoke:mock
```

## 单独复验询价（AC-07）

按[接口契约 A5](../../docs/api-contract.md)，列表查询同时传商品和数量，例如 `GET /api/v1/quotes?productId=keyboard&quantity=10`。选中后按版本回读，例如 `GET /api/v1/quotes/quote_C?version=v1`。只传商品会收到 400。

在 `services/agent` 和 `services/supplier` 分别安装依赖后，回到 `services/agent` 执行 `npm.cmd run test:quotes`。该命令编译两个模块，用智能体的 HTTP 客户端访问本机临时端口上的供应商 mock 服务。测试使用内存数据库和临时会话，无需配置模型、采购服务或 Fabric。见[复验记录](evidence/local-smoke.md)。

## Run 持久化与恢复

SQLite 主键约束 `runId`，部分唯一索引限制每个 `taskId` 最多一个 `Running` 或 `WaitingApproval`。创建在事务中检查主管归属、同编号重试和任务冲突。内部记录保存 Task 快照、唯一 Plan 输入、审批和消费编号。Run 更新与轨迹写入同一数据库事务。工作循环通过 SQLite 租约取得待处理 Run，硬退出后留存的租约会到期，正常退出会先等待当前处理释放租约。

1. `AI_REVIEW` 读取已关闭询价的选择结果。旧版 `FASTEST_DELIVERY` 使用 `SearchProducts` 和 `GetQuote` 查询目录，筛选后按到货时间、总价、报价 ID 和版本排序，固定样例选择 C。旧流程在调用模型解释时会剥离报价 `description`。
2. `SubmitPlan` 前先保存完整方案及摘要。启动后如需重放，也使用相同 Plan ID 和不可变请求体。`GET /plans` 读取主管审批结果，`GetPermit` 只读已签发凭证。默认每 2 秒轮询，30 分钟暂停并保留 `WaitingApproval`。同 `runId`、同 `taskId` 再次 `POST` 可恢复轮询。
3. `ConsumePermitAndCreateOrder` 发出之前先写入消费请求和恢复状态。`UNKNOWN` 保持 `Running` 和 `EXECUTION_PENDING`，有 `operationId` 时查询原操作，同时用 `QueryExecution` 查询原 `requestId`。业务记录与已持久化方案、凭证、请求编号和订单都吻合时才进入 `Completed`。已知 `INVALID` 会先查询原执行，再记录失败。网关明确返回未提交的 `DEPENDENCY_UNAVAILABLE` 时可以沿用原编号重试。
4. Trace 记录脱敏工具输入、结果摘要、起止时间和业务编号。`AI_REVIEW` 的模型评审发生在 Run 之前，`SubmitPlan` 轨迹保留模型模式和编号，无法据此计算评审耗时或 token 用量。旧版解释流程会记录模型耗时和响应中可用的用量字段。

## 样例与当前验收

- [HTTP 请求响应样例](examples/http.json)覆盖成功、字段错误、无令牌、越权、重放、冲突和依赖故障。
- [六个工具及交易结果样例](examples/tools.json)包括 `VALID`、`INVALID`、`UNKNOWN` 解析示例，都是静态 mock 样例。
- [本地实测记录](evidence/local-smoke.md)涵盖开发阶段的模块测试和真实 DeepSeek 配合模拟业务服务的结果。
- 要离线核对[组长预跑的原始记录](../../artifacts/ai-ui-closeout/)，在 `services/agent` 安装依赖并执行 `npm run build`，再执行 `node --test test/closeout.evidence.mjs`。三项检查覆盖首次待审批方案、消费摘要与原请求、OrgA 订单及预算历史。命令只读归档，不调用模型或访问 Fabric。

异常退出点如果落在持久化恢复状态与实际 HTTP 发送之间，服务会继续查询原请求。需由采购方确认这个请求是否提交，才能判定真实结果。

## 共享摘要与结果核对

`npm.cmd run build` 从仓库的 [共享源码](../../shared/chainpermit.ts) 更新本地 `src/generated/chainpermit.ts` 并一起编译。生成文件由 Git 忽略。更新共享代码后请重新构建，启动入口仍为 `dist/src/main.js`。

提交和回读方案时使用共享的 `planHash`。消费返回或回查执行记录时，用已持久化的请求重算 `payloadHash`，并单独核对 `requestId`。采购端返回 `replayed=true` 和 `originalTxId` 时，保存原交易号并按原请求查询。摘要或已知交易号不一致时保持 `EXECUTION_PENDING`，不再发送消费请求。
