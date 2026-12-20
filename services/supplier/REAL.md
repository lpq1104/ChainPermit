# 5 号供应商服务真实模式启动清单

给 9 号同机验收使用。采购、供应商、审计服务的默认端口依次为 3101、3102、3103。用 Node.js 22.13 或更高的 22.x 版本，两个终端都从仓库根目录开始。以下命令在 Windows PowerShell 也可用，若系统限制 npm.ps1，可用 npm.cmd。

## 1　核对网络和身份

请 2 号确认通道、业务链码和 OrgS 节点已经启动，提供本次部署的 [连接配置](../../network/connections/orgs.json)、[身份映射](../../network/identities/identity-map.json) 和受控的供应商身份材料。记录实际部署版本和 sequence。启动本服务无需重置网络，也无需启动 AI 或提供模型密钥。

在终端 A 执行。安装和构建只需在首次检出或代码与依赖变更后进行。

```sh
cd services/supplier
node --version
npm ci --ignore-scripts
npm run check:profile
```

`check:profile` 会先构建，再核对默认的 ../../network 两份公开配置。输出 `5号 public mapping OK` 只证明映射结构匹配。若使用其他部署目录，在本目录运行 `node scripts/check-profile.mjs <网络目录>`，并在下一步使用同一个目录。

## 2　准备本机 .env

保留现有配置。首次使用时从 [.env.example](.env.example) 创建本目录下的 `.env`。与 9 号同机联调时，服务与测试脚本都要读到同一份配置。使用每行一个 `KEY=value`，值后不加行内注释。启动前核查当前终端有没有同名环境变量覆盖文件里的值。

```dotenv
SERVICE_MODE=real
HOST=127.0.0.1
PORT=3102
DATABASE_PATH=./data/supplier-real.sqlite
CORS_ALLOWED_ORIGINS=http://localhost:5173
ORGS_NETWORK_DIR=../../network
ORGS_PEER_ENDPOINT=127.0.0.1:9051
COMMIT_WAIT_MS=10000
```

上面是同机部署示例。请根据当前环境填完下表，不能直接使用空值。

| 变量 | 取值与核对方法 |
|---|---|
| ORGS_CANONICAL_IDENTITY | 从身份映射中找到 `role=supplier` 且 `supplierId=supplier_01` 的记录，原样复制 canonicalIdentity。9 号脚本直接读取这个变量。 |
| ORGS_TLS_CERT_PATH | 服务端 TLS 信任根的本地文件，对应连接配置的 tlsCACertPath。 |
| ORGS_CERT_PATH | 供应商签名证书的本地文件，对应 identities.supplier.certPath。 |
| ORGS_KEY_PATH | 指向 identities.supplier.keyDir 内与证书匹配的单个私钥文件。只挂载本组织所需身份。 |
| SUPERVISOR_TOKEN、AGENT_TOKEN、SUPPLIER_TOKEN | 使用三个互不相同的随机本地令牌。AGENT_TOKEN 为 32–256 位字母、数字、下划线或短横线。采购侧 SUPPLIER_AGENT_TOKEN 要与它一致。9 号确认订单用 SUPPLIER_TOKEN。 |

连接配置中的文件路径从仓库根目录算起，服务从 `services/supplier` 解析相对路径。例如 `network/organizations/…` 在这里写成 `../../network/organizations/…`，也可填写本机绝对路径。私钥只填文件路径。若 peer 不在本机，以 2 号给的地址覆盖示例端点。MSP、节点别名、TLS 主机名、通道和链码名可由公开配置提供，显式填写时须与其一致。

真实库与模拟库分开。同一网络、身份和批次的重启复验使用原库，不能清库。9 号按 DATABASE_PATH 只读统计接单行数，请明确填写。不要将 .env、令牌、私钥、数据库或未脱敏日志放入仓库或群聊。

## 3　启动和检查

终端 A 在 `services/supplier` 运行并保持进程存活。

```sh
npm start
```

终端 B 从仓库根目录执行。

```sh
cd services/supplier
npm run check:real
```

通过时退出码为 0，输出 `SUPPLIER_READ_READY mode=real sqlite=UP orgS=UP port=3102`。命令仅向 127.0.0.1 发一次不带令牌的 GET /health，不加载 .env，不跟随重定向，最多等待 15 秒。单独调试其他端口可用 `npm run check:real -- 13102`。9 号的矩阵和闭环脚本固定使用 3102。

| 观察 | 处理 |
|---|---|
| HTTP 200、ok=true、service=supplier、data.mode 与 meta.mode 均为 real，sqlite 和 orgS 均为 UP | 只读检查通过。SQLite 能读接单表，OrgS 能查询业务链码的 Order 列表。 |
| HTTP 200，mode 为 mock | 检查 SERVICE_MODE、终端变量和 3102 上的旧进程。切换后重启再测。 |
| 503，orgS 为 NOT_CONFIGURED | 检查映射冲突、TLS 根、证书和私钥路径及配对关系。改配置后重启。 |
| 503，orgS 为 DOWN | 核对节点地址、TLS 主机名、通道、链码版本与身份权限。空账本还要核对是否包含 AC-06 修复。 |
| sqlite 为 DOWN，或服务无法启动 | 核对数据目录权限、文件路径、三个令牌是否为空或重复，以及端口占用。保留原库。 |
| 超时、响应异常或退出码非 0 | 暂停本批，排查后重新检查。不要用 mock 成功替代 real 结果。 |

同时查看终端 A 的启动恢复结果。出现 `OrgS recovery incomplete` 或 deferred 大于 0 时，保留原操作号并核对待查记录。依赖恢复后可使用原库重启，再确认 `OrgS recovery deferred: 0`。

## 4　交给联调方

- 1 号将 SUPPLIER_BASE_URL 设为 `http://127.0.0.1:3102`，使用约定的询价令牌。采购和供应商都就绪后，6 号可以按[智能体说明](../agent/README.md)执行其目录下的预检。
- 9 号确认报价 quote_C/v1 为 190000 分。健康检查不验证令牌、背书、排序或提交。节点刚恢复时需等背书服务收敛，再按[验收步骤](../../tests/README.md)使用独立编号实测。
- 恢复场景记录原 operationId、txId、orderId 和接单行数。202 先查原操作，确认后重放和重启仍应只接单一次。正式样本按统一批次归档。历史预跑与本次启动检查见[验证记录](test/verification.md)。
