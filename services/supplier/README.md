# 5号 · 供应商服务（D1–2）

Node 22.24.0、TypeScript 5.9.3、内置 node:sqlite（实验性）。在仓库 services/supplier 目录运行，保留仓库的 shared/fixtures。npm ci 后可直接运行 npm test。启动前将 .env.example 复制为 .env，分别设置三个不同的本地令牌，再运行以下命令。

```sh
npm ci
npm run build
npm start
```

6号使用 AGENT_TOKEN，8号使用当前角色的令牌。以下命令假设当前终端已设置 AGENT_TOKEN。所有报价取自共享样例，金额单位为分。

```sh
curl -s http://127.0.0.1:3102/health
curl -s -H "Authorization: Bearer $AGENT_TOKEN" http://127.0.0.1:3102/api/v1/products
curl -s -H "Authorization: Bearer $AGENT_TOKEN" 'http://127.0.0.1:3102/api/v1/quotes?productId=keyboard&quantity=10'
curl -s -H "Authorization: Bearer $AGENT_TOKEN" 'http://127.0.0.1:3102/api/v1/quotes/quote_C?version=v1'
```

## 复验

在 Node 22.24.0 上运行 npm test，6 项通过。test/supplier.test.ts 通过临时端口请求 HTTP 服务，并用临时 SQLite 文件验证关闭后重新打开时订单仍然唯一。下列响应均带 meta.mode=mock。

| 请求 | 预期 |
|---|---|
| keyboard 数量 10，两次调用 | 200，均返回 A、B、C、D，C 的 amount 为 190000 |
| 数量 9 或数量 0 | 9 返回 200 空列表，0 返回 400 INVALID_ARGUMENT |
| 查询 quote_C 的 v2 | 404 NOT_FOUND |
| 不带令牌查询商品 | 401 UNAUTHENTICATED |
| agent 查询订单 | 403 FORBIDDEN |
| supplier 查询订单 | 503 DEPENDENCY_UNAVAILABLE，当前没有连接 OrgS |

## 待联调

2号提供 OrgS 身份和网络配置后，对接 4 号的订单、执行记录与批准快照查询、ConfirmOrder 和操作恢复。链上写入的三种结果见 [离线示例](./test/operation-examples.json)，服务当前不提交交易。SQLite 仅验证了本地事务、冲突和重放。启动后扫描已确认订单、补偿、证据登记及页面对接尚待实现。数据库位于 data/，未提交。
