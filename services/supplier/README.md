# 5号供应商服务

[统一接口契约 A5](../../docs/api-contract.md) 中的八条路由均有实现。默认 `mock` 只提供健康检查和固定报价，不模拟交易成功。订单、操作查询及证据接口须接通 OrgS。已在隔离的三组织 Fabric 开发网络完成真实交易预跑，见[验证记录](test/verification.md#12-月-16-日真实网络预跑)。

面向 9 号验收的[真实模式启动清单](REAL.md)列出 OrgS 配置、启动顺序与故障判断。服务启动后，在本目录另开终端运行 `npm run check:real` 检查默认端口 3102。

## 本地运行

使用 Node.js 22.13 以上的 22.x 版本。在 services/supplier 目录执行以下命令。首次启动前将 .env.example 复制为 .env，分别填写三个不同的非空本地令牌。与采购端联调时使用双方约定的独立 agent 令牌，保持 32 至 256 个字母、数字、下划线或短横线。

```sh
npm ci
npm test
npm start
```

默认监听 127.0.0.1 的 3102 端口。6 号询价可调用下列查询。示例假设终端已设置 AGENT_TOKEN。

```sh
curl -s http://127.0.0.1:3102/health
curl -s -H "Authorization: Bearer $AGENT_TOKEN" http://127.0.0.1:3102/api/v1/products
curl -s -H "Authorization: Bearer $AGENT_TOKEN" 'http://127.0.0.1:3102/api/v1/quotes?productId=keyboard&quantity=10'
curl -s -H "Authorization: Bearer $AGENT_TOKEN" 'http://127.0.0.1:3102/api/v1/quotes/quote_C?version=v1'
```

四份报价来自共享样例，属于同一个 supplier_01。数量不匹配返回空列表，指定版本不存在返回 404。金额单位为分，quote_C v1 对应 190000 分。仅读取共享文件，未修改公共类型或快照。

## 采购端联调

1 号采购服务需要 SUPPLIER_BASE_URL 和 SUPPLIER_AGENT_TOKEN，不能同时启用其 MOCK_READ_MODEL_PATH。下列可选测试在独立目录中读取已构建的采购适配器，临时启动供应商，使用内存库和随机会话。日常启动与 npm test 均不依赖采购代码。

```sh
(cd ../procurement && npm ci && npm run build)
npm run test:procurement
```

核对 A 至 D、缺失版本以及 real 采购端拒绝 mock 报价。创建完整 Plan 仍需要 Grant 查询，报价测试不包含授权或预算变更。

## OrgS 连接和恢复

SERVICE_MODE=real 时仅使用 2 号提供的 OrgS 配置。ORGS_PEER_ENDPOINT 取主机名和端口，ORGS_PEER_ALIAS 取节点别名，ORGS_CANONICAL_IDENTITY 填供应商证书的真实身份映射。TLS、证书、密钥路径均在本机配置。按 2 号的实际部署填写 MSP、通道、链码及可选 TLS 主机名。每套网络和身份使用独立 DATABASE_PATH，同一身份更换 HTTP 令牌后继续使用原库。

连接不完整时 real 健康检查返回 503。连接成功后只从供应商节点查订单、关联执行以及批准快照，校验金额、报价版本、各级 ID 和摘要。供应商按 B2.4 独立重算摘要，并与链上结果核对。每个链码方法收发一个 JSON 字符串。

确认前先获取背书，在广播前用 SQLite 保存操作和交易号。链上确认有效且回读匹配后，本地唯一标记和接单记录在单个事务写入。超时只查原交易，避免重复提交。若进程在记录交易号与广播之间中断且始终查不到凭据，保留待查，交由网络侧核查。

启动时先处理待查记录，再分页读取 Confirmed 订单进行补偿。启动扫描失败后，恢复连接并重启，或查询原操作、重试原订单。证据先保存原始字节，链上只登记摘要和元数据。请保留 SQLite 数据库。链上摘要无法还原遗失的原始文件。

## 在本地开发链验证确认与重放

脚本只接收本机端点和新建的测试订单，**会实际确认指定订单并登记一份测试证据**。请使用独立测试网络。常规 `npm test` 不启动此流程。

1. 准备一笔 `PendingSupplier` 的固定报价测试订单。在 `services/supplier/.env` 设置 `SERVICE_MODE=real`、`ORGS_NETWORK_DIR=../../network`、供应商证书、私钥和 peer TLS 根证书路径。必要时设置 `ORGS_PEER_ENDPOINT=127.0.0.1:9051`。只用 5 号的 OrgS 身份。
2. 在本目录构建后，传入该笔订单的完整编号。下例中 `ORDER_ID` 为新订单号。

```sh
npm ci --ignore-scripts
npm run build
node --env-file=.env scripts/check-live.mjs --confirm-test-order "$ORDER_ID"
```

脚本为 HTTP 使用随机回环端口和临时会话，用独立 SQLite 文件核对该订单的接单数。成功后清理临时数据库，开发链上的记录仍然存在。失败会保留临时库并打印位置。若收到 202，请保留操作编号、交易号与该库，使用相同身份、该数据库和原操作查询结果，不自动重提。第二轮重新打开数据库和 Gateway，并核对原交易号、证据字节和重复确认。进程强制中断的单独验证见测试记录。

## 给 8 号和 9 号的对接说明

以下路径均以 /api/v1 开头，使用 supplier 会话。订单号由 4 号提供。审核证据时，7 号独立从 OrgA 核对摘要。

| 请求 | 前端处理 |
|---|---|
| GET /orders/{orderId} | 展示 data.order 与 data.verification 中的节点别名和核验时间 |
| POST /orders/{orderId}/confirm | 发送空对象，服务端生成确认 ID。重放返回 replayed，避免重复展示新交易 |
| GET /operations/{operationId} | 读取 data.status。PENDING 或 UNKNOWN 继续查原操作，INVALID 展示 validationCode，VALID 后刷新业务对象 |
| POST /orders/{orderId}/evidence | 发送 evidenceId、kind、contentBase64，文件最多 5 MiB。文件类型按 A2 枚举 |
| GET /evidence/{evidenceId}/content | 返回原始文件的 Base64 和 SHA-256，供下载与独立复验 |

当页面在 202 后刷新，可能只发起 `GET /orders/{orderId}`。若核验到 Confirmed 且本身份有该订单的待查确认，服务先从 OrgS 核实链上确认交易有效，再补齐 SQLite 接单记录。同笔交易将原操作更新为 VALID。若另一笔交易先成功，则沿用胜出交易的接单记录，单独查询原操作的状态。无法取得有效证明时返回 503，保留待查记录。查询不会发起链上写入，没有本地待查确认时不补单。[浏览器联调记录](test/browser-recovery.json)

写请求返回 202 时保存 recovery.operationId 并轮询，不能换号重发。409 表示确定无效或内容冲突，先核对错误码。[5 号 HTTP 请求与响应样例](examples/http.json)覆盖 A5 的 8 条业务接口和健康检查。可在本目录执行 `npm test` 核对全部 25 组输入和输出。

| 样例分组 | 建议先看 | 重点 |
|---|---|---|
| mock | `quotes`、`invalid_fields`、`dependency_unavailable` | 商品与数量均必填，指定不存在的版本返回 404，未接链时确认返回 503 |
| valid | `commit_valid`、`operation_valid`、`replay` | 按原操作号查询，重放返回原交易号。证据同 ID 改内容返回 409，仍能取回原文件 |
| invalid | `commit_invalid` | 提交无效返回 409，保留失败交易的验证代码 |
| unknown | `commit_unknown` 到 `operation_recovered` | 202 后保存原操作号。待查时重放不另发交易，结果有效后才接单 |

四组各自使用独立的测试数据库。请求的 role 表示服务端会话角色，none 表示没有令牌。样例中的操作号、交易号和时间已替换，所有样例统一标注 `meta.mode=mock`。交易分支由测试进程注入节点替身，正常启动的 mock 服务不能产生成功的链上写入。实际 Fabric 预跑另见 [5 号测试记录](test/verification.md)和[脱敏交易摘要](test/http-recheck-20261217.json)。

## 读取 2 号的网络模板

有 network 目录后，可将 ORGS_NETWORK_DIR 指向该目录，例如从本服务目录启动时使用 ../../network。服务读取 connections/orgs.json 和 identities/identity-map.json，按别名对照 supplier_01 的角色、MSP 和规范身份。证书与密钥文件位置仍需显式设置。本机端点可覆盖模板，通道、链码、组织和身份有冲突时拒绝接入。未配置该目录时继续使用各项环境变量。

可用 npm run check:profile 单独核对上述两份公开配置。默认路径为 ../../network，也可以执行 node scripts/check-profile.mjs /path/to/network。该检查不签名、不连链。确认节点接通后仍需验证业务链码，网络自检链码 cpnetcheck 不能代替订单链码。
