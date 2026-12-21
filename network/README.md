# 2号 · ChainPermit Fabric 网络与身份（network/）

本机部署入口修订（2026-12-17）：setup.ps1支持用户目录Docker Desktop，通过wslpath转换中文/空格路径，不修改全局PATH。默认部署在发现旧身份、通道产物、数据、ChainPermit容器或卷时停止；只有显式`-Reset`（Shell入口`--reset`）才允许重建并清空旧网络。不要把部署入口当成已有网络的启动命令。身份和账本有价值时先做一致性备份。

1号本机实际验收（2026-12-17）：Windows + Ubuntu WSL2、Docker 29.7.2；部署Fabric 2.5.14/CA 1.5.22，cpnetcheck 1.0/sequence 1及chainpermit 1.1/sequence 1均有效提交。四业务身份从Windows Gateway查询、自检agent写入、五组空账本链上查询、授权及Node22消费/供应商核验/并发预算/撤销冒烟通过。授权轮auth_11597efac63d，消费通过轮consume_c53a2739f36d。重复执行默认入口实际拒绝已有网络，账本卷列表未变；代理HostConfig.PortBindings为空。

本次先完成bootstrap，再从72业务部署步骤续跑，没有清空重来。第一次消费验收缺少供应商编译产物，保留已提交记录后补构建，以独立新编号复验通过；失败记录保留。部署及验收记录位于本机evidence/deploy-info.json、local-acceptance-20261217.json和相应日志，均不入Git。以上为本机真实开发链预跑、formal=false，采购/供应/审计HTTP服务联合启动、AI/页面和正式实验尚未验收。

已有网络正常启动：在WSL的network目录运行`docker compose --env-file .env -f compose/docker-compose.yaml up -d`；保留organizations和账本卷。不要为正常启动调用-Reset。Docker Desktop配置在本机已有备份，本次仅启用Ubuntu集成；不要求开放Docker TCP端点。

Docker API代理仅在Compose内部网络开放，WSL配置使用`DOCKER_ENDPOINT=tcp://docker-api-proxy:2375`，不发布2376宿主端口；旧配置 host.docker.internal:2376 已由此替代。已有.env须手动核对该项，脚本不覆盖用户配置。重置保护测试：`bash network/tests/state-guard.test.sh`，使用模拟Docker和临时目录，不访问真实账本。

版本 v1.0，2026-12-13。本目录是 2 号负责的 Fabric 网络与身份模块：三组织许可链网络、Fabric CA 身份与证书属性、通道与背书/治理策略、链码部署脚本、组织连接配置。**文中数值均来自本机实测**，未跑过的能力在“已知限制/待联调”中列出。

## 1. 现状与范围

已完成并在本机实测：

- 三业务组织（OrgP / OrgS / OrgA）+ 1 个排序组织（OrdererOrg），单通道 `chainpermit`，每组织 1 个 peer，LevelDB，单排序节点。
- Fabric CA 签发 4 个业务身份，证书内嵌 `cp.role` / `cp.supplierId` 属性；输出 alias → MSP / 属性 / canonicalIdentity 映射。
- 业务背书策略 `AND(OrgPMSP.peer, OrgSMSP.peer)`；链码生命周期与通道应用级规则变更要求 OrgP、OrgS 共同满足。
- 网络自检链码 `cpnetcheck`（非业务链码）已部署，用于验证真实身份、证书属性与 AND 背书。
- 三份组织连接配置与 Fabric Gateway 冒烟客户端，四个业务身份均已实测连接、查询；agent 身份实测双组织背书写入成功。
- 自检链码已改为 **TypeScript 版**并按升级流程部署（sequence 递增、双组织批准），等于提前验证了 3/4 号业务链码的 TS 打包路径。
- 已实测：单组织升级不生效、双组织升级生效；排序/peer 离线时写不可用但读可用；OrgA 审计身份在采购 peer 停机时仍可独立查询。
- **业务链码 `chainpermit` 已部署并跑通非 AI 闭环**：3/4 号的授权/审批/发证/撤销与消费/预算/订单/确认/证据，在真实三组织网络上全部 `VALID`（双组织背书），详见 §8.9。
- **一键部署**：Windows 用 `network/setup.ps1`，WSL/Linux 用 `scripts/00-setup.sh`，自动检查环境、拉镜像、首次创建网络、部署两条链码、生成连接配置并验证端点；不需要手工修改 Docker Desktop 的 TCP 或 `min-api-version` 设置（代理改为走挂载的 `/var/run/docker.sock`，见 §7）。

**本线收口状态（2026-12-18）**：网络与身份模块功能完整、脚本可一键复现，除“等待其他成员在自己的机器上部署/正式实验/彩排”外没有未完成项。1 号 `check:orgp` 与本机 real `/health`、7 号 `check:orga`/`check:ledger`、5 号 `check-profile` 已在本机实例上验证通过；3/4 号真链 smoke 通过。剩余事项见 §10。

## 2. 版本与镜像（实测）

| 组件 | 版本 | 镜像 ID | 拉取 digest（镜像源） |
|---|---|---|---|
| Fabric peer / orderer / tools | 2.5.14 | `1bbe0505b2aa` / `f9a481302657` / `7c1c48a10be3` | peer `sha256:da930b83…620c1a`、orderer `sha256:d29673a2…52a16`、tools `sha256:c84e3db1…f517031` |
| Fabric CA | 1.5.22 | `4a0531d298a7` | `sha256:a70b6ba6…7178b72` |
| fabric-nodeenv（链码容器运行时） | 2.5 | `9450edc1d320` | `sha256:17e2d447…159bf1` |
| 链码容器内 Node | v22.12.0（实测） | — | — |
| Fabric Gateway SDK（冒烟客户端） | @hyperledger/fabric-gateway 1.13.0 | — | — |
| 宿主 | Windows 11 + Docker Desktop 29.9.3（linux/amd64）+ WSL2 Ubuntu 24.04 | — | — |

Docker Hub 在本机不可直连，`scripts/00-pull-images.sh` 经 `IMAGE_MIRROR`（默认 `docker.m.daocloud.io`）拉取后重打标准标签；仓库中的 compose 只写标准镜像名。

已提交的链码定义（2026-12-18 干净重建后的当前实例）：业务链码 `chainpermit` **version 1.1 / sequence 1**（3/4 号共用包，TS 构建），网络自检链码 `cpnetcheck` **version 1.0 / sequence 1**。升级路径已实测到 `chainpermit 1.2 / sequence 2` 与 `cpnetcheck 1.2 / sequence 2`（见 §8）。

## 3. 拓扑

| 逻辑组织 | MSP ID | 域名 | CA（宿主端口） | peer（宿主端口 / ops / chaincode） | 业务角色 |
|---|---|---|---|---|---|
| OrgP 采购 | `OrgPMSP` | `orgp.example.com` | `ca.orgp.example.com:7054` | `peer0.orgp.example.com` 7051 / 9444 / 7052 | supervisor、agent |
| OrgS 供应 | `OrgSMSP` | `orgs.example.com` | `ca.orgs.example.com:8054` | `peer0.orgs.example.com` 9051 / 9445 / 9052 | supplier |
| OrgA 审计 | `OrgAMSP` | `orga.example.com` | `ca.orga.example.com:10054` | `peer0.orga.example.com` 11051 / 9446 / 11052 | auditor |
| OrdererOrg 排序 | `OrdererMSP` | `orderer.example.com` | `ca.orderer.example.com:11054` | `orderer.example.com` 7050 / ops 9443 / admin 7055→7053 | 仅排序 |

- 通道：`chainpermit`；业务链码：`chainpermit`（待 3/4 号交付）；网络自检链码：`cpnetcheck`。
- 排序服务为**单节点 etcdraft**（Fabric 2.5 已不使用 Solo）；单节点不能演示排序高可用，报告须如实说明。
- 宿主地址由 `.env` 的 `NET_HOST` 决定（开发实例 `localhost`），会写入 TLS SAN 与 `connections/*.json`；换主机需改 `NET_HOST` 并重新登记。

## 4. 身份与证书属性（实测）

连接配置与身份映射是实例生成记录。本次合并保留1号2026-12-17本机实例的记录，四个证书指纹均与本机证书匹配；2号2026-12-18实例的验收记录仍保留在本文中。其他机器须按自身证书生成映射（从仓库根目录运行 node network/scripts/85-identity-map.mjs），不要手工替换指纹或为同步代码重建账本。

| alias | MSP | OU | 证书属性 | 用途 |
|---|---|---|---|---|
| `orgp-supervisor` | OrgPMSP | client | `cp.role=supervisor` | 主管：授权/审批/发证/撤销 |
| `orgp-agent-01` | OrgPMSP | client | `cp.role=agent` | 绑定 agent：消费/查询（`DEFAULT_AGENT_ALIAS`） |
| `orgs-supplier-01` | OrgSMSP | client | `cp.role=supplier`、`cp.supplierId=supplier_01` | 供应商确认 |
| `orga-auditor` | OrgAMSP | client | `cp.role=auditor` | 审计只读 |
| `orgp-admin` / `orgs-admin` / `orga-admin` / `orderer-admin` | 各自 MSP | admin | — | 通道/生命周期治理（仅网络侧使用） |

canonicalIdentity 取链码侧 `ClientIdentity.getID()` 的实测输出（见 `identities/identity-map.md`），格式为 `x509::<subject>::<issuer>`，带前导斜杠：

```text
orgp-supervisor   x509::/O=OrgP/OU=client/CN=orgp-supervisor::/C=US/ST=North Carolina/O=Hyperledger/OU=Fabric/CN=ca.orgp.example.com
orgp-agent-01     x509::/O=OrgP/OU=client/CN=orgp-agent-01::/C=US/ST=North Carolina/O=Hyperledger/OU=Fabric/CN=ca.orgp.example.com
orgs-supplier-01  x509::/O=OrgS/OU=client/CN=orgs-supplier-01::/C=US/ST=North Carolina/O=Hyperledger/OU=Fabric/CN=ca.orgs.example.com
orga-auditor      x509::/O=OrgA/OU=client/CN=orga-auditor::/C=US/ST=North Carolina/O=Hyperledger/OU=Fabric/CN=ca.orga.example.com
```

- **3/4 号的 `Grant.agentIdentity` 必须使用上述字符串**（不是 alias）。DN 固定，重新生成证书后 canonicalIdentity 不变。
- 证书与私钥在 `network/organizations/`（`.gitignore` 排除，不入库）；CA 引导管理员口令 `admin:adminpw`、各身份登记密钥在 `organizations/.enroll-secrets`，均只用于本机开发。
- NodeOUs 已启用（admin/client/peer/orderer），因此只有 `*-admin` 身份具备组织管理员权限。
- `identities/identity-map.json` 中的 `certificateSha256` 是**本机登记实例**的证书指纹，重新执行 `20-enroll.sh`/`05-bootstrap.sh` 后会变化；跨机器或重登记后请重跑 `node scripts/85-identity-map.mjs`（`05-bootstrap.sh` 已自动包含该步）。跨机器一致性以 `canonicalIdentity` 为准（由 DN 决定，不随重新登记变化）。

## 5. 背书与治理策略

| 策略 | 规则 | 作用 |
|---|---|---|
| `Channel/Application/Endorsement` | `AND('OrgPMSP.peer','OrgSMSP.peer')` | 业务写交易默认背书 |
| `Channel/Application/LifecycleEndorsement` | `AND('OrgPMSP.member','OrgSMSP.member')` | 链码定义须两组织都批准，单组织无法升级/降级 |
| `Channel/Application/Admins` | `AND('OrgPMSP.admin','OrgSMSP.admin')` | 改背书/生命周期等关键规则须两组织管理员共同签名 |

OrgA 不在上述门槛内，只作审计身份；OrdererOrg 只承担排序，业务规则改不动。链码定义由 OrgP/OrgS/OrgA 各自批准（Fabric 要求本组织批准后该组织 peer 才能执行链码），提交门槛仍由 `LifecycleEndorsement` 决定。

## 6. 启动与验证

### 6.1 一键部署（推荐，新机器）

Windows（Docker Desktop + WSL2），在仓库根目录：

```powershell
powershell -ExecutionPolicy Bypass -File network\setup.ps1
```

WSL/Linux：

```bash
cd ChainPermit/network && bash scripts/00-setup.sh
```

`00-setup.sh` 依次执行：环境检查 → 拉镜像 → 首次创建网络（CA、身份、通道、cpnetcheck、身份映射、连接配置）→ 部署业务链码 `chainpermit` → 记录部署信息 → 端点检查。首次运行会自动从 `.env.example` 生成 `.env`（WSL 下自动使用代理端点），**不需要手工修改 Docker Desktop 设置**。完成后看 `evidence/deploy-info.json`（Git 版本、链码 version/sequence、端点）与 `connections/*.json`。

前提：Docker Desktop 已安装并运行，WSL2 Ubuntu 已启用 Docker Desktop 的 WSL 集成（见 §7）。`setup.ps1` 会检查并启动 Docker Desktop；未安装时给出 `winget install -e --id Docker.DockerDesktop`，也可用 `-InstallDocker` 让其尝试安装。

### 6.2 分步命令

分步入口：

```bash
bash scripts/00-setup.sh             # 一键部署（上面）
bash scripts/00-doctor.sh            # 仅环境检查
bash scripts/05-bootstrap.sh         # 首次部署（已有网络会拒绝；仅 --reset 才清空重建）：CA → 身份 → 创世块 → 节点 → 通道 → 业务身份 → cpnetcheck → 身份验证 → 身份映射 → 连接配置
bash scripts/10-up-ca.sh             # 4 个 CA + cli（+ docker-api-proxy）
bash scripts/20-enroll.sh            # 管理员/节点/排序身份与 TLS，组装 MSP
bash scripts/30-artifacts.sh         # configtxgen 生成通道创世块
bash scripts/40-up-network.sh        # 启动 orderer 与三个 peer
bash scripts/50-create-channel.sh    # osnadmin 建通道 + 三 peer 加入
bash scripts/60-identities.sh        # 四个业务身份（含证书属性）
bash scripts/70-deploy-selfcheck.sh  # 部署 cpnetcheck（三组织安装、双组织提交）
bash scripts/72-deploy-business.sh   # 部署业务链码 chainpermit（容器内 npm ci + stage + 71；CC_VERSION/CC_SEQUENCE 可覆盖）
bash scripts/71-deploy-chaincode.sh  # 通用链码部署（参数化，支持 TS 构建与升级；70 内部调用它）
bash scripts/80-verify-identity.sh   # WhoAmI：真实身份与属性
bash scripts/81-verify-endorsement.sh# AND 背书：停 OrgS peer → 写入失败 → 恢复
bash scripts/82-verify-governance.sh # 单组织提交/降级均被拒绝
bash scripts/83-verify-offline.sh    # 排序/peer 停机时写入不可用，恢复后成功
bash scripts/84-verify-read-independence.sh  # 采购停机/排序停机时审计仍可读；重启后高度收敛
bash scripts/86-verify-upgrade.sh    # 单组织升级不生效、双组织升级生效
bash scripts/87-observe-sync.sh      # peer 同步观察（高度与区块哈希，可加 --watch 秒数）
bash scripts/88-verify-business-offline.sh # 业务链码缺 OrgP 背书时写入失败，恢复后 VALID
bash scripts/89-governance-window.sh # 治理窗口：82+86 并记录前后 version/sequence 与是否回滚
bash scripts/85-identity-map.mjs     # 生成 identities/identity-map.json 与 .md（05-bootstrap 在 nodeenv 容器里运行它）
bash scripts/90-gen-connections.sh   # 生成 connections/*.json
bash scripts/91-record-env.sh        # 写 evidence/deploy-info.json（Git/镜像/链码版本/sequence/端点）
bash scripts/95-export-credentials.sh # 导出各组织凭据包（含私钥，仅线下交付）
bash scripts/96-check-endpoints.sh   # 宿主端口 + 四身份 WhoAmI 检查
bash scripts/98-repair.sh            # Docker Desktop 重启后确保容器运行、预热链码，必要时重启代理/peer
bash scripts/99-down.sh              # 停止容器（保留证书与账本卷）
bash scripts/00-reset.sh             # 彻底重置（容器卷 + 证书 + 通道产物）
```

Gateway 冒烟（可在 Windows 侧直接运行，服务同款 SDK）：

```bash
cd network/verify && npm ci
node gateway-smoke.mjs orgp supervisor           # 查询
node gateway-smoke.mjs orgp agent --invoke       # 双组织背书写入
node gateway-smoke.mjs orgs supplier
node gateway-smoke.mjs orga auditor
```

`connections/*.json` 中的 `certPath`/`keyDir`/`tlsCACertPath` 均以**仓库根目录**为基准（字段 `pathBase: "repo-root"`）；服务读取后按自己的进程目录拼接即可，不要按 JSON 文件所在目录拼接。

### 6.3 治理窗口（CP-GOV-001）

运行 `bash scripts/89-governance-window.sh`：内部依次执行 `82-verify-governance.sh`（单组织批准/背书不生效、单组织降级规则被拒）与 `86-verify-upgrade.sh`（双组织批准后升级生效），并记录起止时间、`cpnetcheck` 与 `chainpermit` 的前后 version/sequence、脚本退出码与是否回滚（`evidence/governance-window-*.json`）。

- **只递增自检链码 `cpnetcheck` 的 sequence**（Fabric 生命周期只能递增，不能回滚）；业务链码 `chainpermit` 保持 1.1/sequence 1，脚本会断言其未变化。
- 正式用例不依赖 `cpnetcheck` 的 sequence；升级后 86 会为 OrgA 补批准，审计与身份查询继续可用。
- 2026-12-21 至 2026-12-25 23:59（Asia/Shanghai）为治理窗口：授权 9 号在窗口内执行上述脚本（含对 `cpnetcheck` 的 approve/commit 与一次通道配置降级尝试）；执行人为 9 号，2 号为责任人，异常时联系。正式故障注入（停 peer/orderer 的矩阵轮次）仍按 1 号故障窗口执行。
- 执行前确认 `.env` 的 `DOCKER_ENDPOINT=tcp://docker-api-proxy:2375`（旧值 `host.docker.internal:2376` 在代理改为仅 Compose 内部网络后不可用）；如仍为旧值，改后执行 `docker compose -f compose/docker-compose.yaml up -d --force-recreate peer0.orgp.example.com peer0.orgs.example.com peer0.orga.example.com`。脚本开头的预检（98 修复 + 80 身份检查）会拦截这一情况。

## 7. 环境前提（Docker Desktop 开发机）

- **Windows**：Docker Desktop（WSL2 后端）+ WSL2 Ubuntu（Docker Desktop 设置里启用该发行版的 WSL 集成）。`setup.ps1` 会检查并启动 Docker Desktop，未安装时给出安装命令。
- **不需要**开放 Docker TCP 端点（2375），也**不需要**设置 `min-api-version`：`compose` 里的 `docker-api-proxy` 挂载 `/var/run/docker.sock`，把 Fabric 2.5 peer 固定的 API v1.25 改写为 v1.41 后经 unix socket 转发给 daemon；peer 通过 `docker-api-proxy:2375` 访问代理（`.env` 默认 `DOCKER_ENDPOINT=tcp://docker-api-proxy:2375`）。代理端口仅用于开发机，请勿暴露到外网。
- **Linux 主机**：`DOCKER_ENDPOINT=unix:///host/var/run/docker.sock`，peer 直连 daemon，不需要代理。
- **镜像**：Docker Hub 不通时走 `IMAGE_MIRROR`（默认 `docker.m.daocloud.io`），`00-pull-images.sh` 自动拉取并重打标准标签。
- **npm registry**：链码构建容器（nodeenv）需要访问 npm 源；离线环境需预置依赖。
- **宿主 Node**：网络部署不需要（身份映射在 nodeenv 容器内运行）；只有 Windows 侧运行 `verify/gateway-smoke.mjs` 或构建服务时才需要 Node。

`.env` 关键项：`NET_HOST`、`IMAGE_MIRROR`、`DOCKER_ENDPOINT`、`FABRIC_VERSION`、`FABRIC_CA_VERSION`、`NODEENV_VERSION`。

## 8. 本机验证结果（真实输出，2026-12-13 ～ 12-18）

> 下列结果来自同一实例上连续多轮测试；升级验证会推进 `cpnetcheck` 的 sequence（实测最终到 sequence 4 / version 1.4）。干净重建（`05-bootstrap.sh`）后从 version 1.0 / sequence 1 开始。

1. 干净重建：`05-bootstrap.sh` 一次通过；通道高度从 1 增长到 3（建通道、三次批准、一次提交）。
2. 链码定义：`Version: 1.0, Sequence: 1, Approvals: [OrgAMSP: true, OrgPMSP: true, OrgSMSP: true]`，commit 交易在 OrgP、OrgS 均 `committed with status (VALID)`。
3. 身份（`80-verify-identity.sh`，链码 `WhoAmI`）：四个身份返回的 `mspId`、`cp.role`、`cp.supplierId` 与 §4 一致；`id` 即 §4 的 canonicalIdentity。
4. AND 背书（`81-verify-endorsement.sh`）：双组织齐备时写入 `VALID`（如 txId `c90824d6…2738`）；停止 OrgS peer 后写入失败；恢复后写入 `VALID`（txId `102ef9b0…39aa`）。
5. 治理（`82-verify-governance.sh`）：
   - 仅 OrgP 批准并背书提交 sequence 2 → `ENDORSEMENT_POLICY_FAILURE`，链上定义仍为 `Sequence: 1`；
   - 仅 OrgP 管理员签名把 `Endorsement` 降为单组织 → 排序节点拒绝：`policy for [Policy] /Channel/Application/Endorsement not satisfied: signature set did not satisfy policy`，规则保持 `n_out_of n=2`。
6. Gateway 冒烟：四个身份 `WhoAmI` 全部成功；agent 身份 `submitTransaction(Put, …)` 双组织背书写入成功。
7. TypeScript 链码与升级（`71`/`86`）：`cpnetcheck` 由 JS 版升级为 TS 版（`npm ci && npm run build` → 打包 → 三组织安装/批准 → 双组织提交），提交后身份查询正常；仅 OrgP 批准并背书提交下一 sequence → `ENDORSEMENT_POLICY_FAILURE`，定义保持原 sequence；OrgP+OrgS 双批准双背书 → `VALID` 生效。
8. 离线与读独立（`83`/`84`）：停排序节点 → 写交易不能提交，恢复后写入 `VALID`；停 OrgP peer、只用 OrgS 背书 → `ENDORSEMENT_POLICY_FAILURE`，恢复后 `VALID`；停 OrgP peer 或停排序节点时，OrgA 审计身份仍可查询；停/启 OrgS peer 后三个 peer 高度一致（连续测试中实测 31/31/31，干净重建后复验 14/14/14）。
9. 业务链码闭环（`72` + 3/4 号脚本，2026-12-16）：
   - `chainpermit` 由 `72-deploy-business.sh` 在 nodeenv 容器内 `npm ci && npm run stage` 后部署：干净网络首次为 version 1.1 / sequence 1，并实测升级到 version 1.2 / sequence 2；两次均为三组织批准、OrgP+OrgS 双背书提交 `VALID`；
   - 授权侧 `node chaincode/scripts/smoke.cjs` 通过：CreateGrant→ApprovePlan→并发 IssuePermit（仅产生一张凭证）→RevokePermit→RevokeGrant，撤销后新审批被 `GRANT_REVOKED` 拒绝、重放仍为 Revoked；agent 调 IssuePermit 被 `CP_ERROR:FORBIDDEN` 拒绝；
   - 消费侧 `node chaincode/scripts/consume-smoke.cjs --supplier` 通过：同 requestId 幂等、预算争用只产生一个订单（budgetUsed=190000）、供应商用 OrgS 身份确认（`ConfirmationId` 固定派生）、撤销凭证后消费被 `PERMIT_REVOKED` 拒绝且无预算/订单残留、OrgA 可查执行与订单；
   - 以上均为真实三组织网络上的 `VALID` 提交，不是 mock；干净重建后已用新的编译产物复跑授权与消费 smoke，均通过。
10. 跨模块连接验证（2026-12-16）：
   - 7 号审计服务：`npm run check:orga` → `IDENTITY_OK cpnetcheck.WhoAmI OrgAMSP auditor`；`npm run check:ledger` → `LEDGER_OK ListRecords(Order) 可读`（用 OrgA 身份经本机 peer 读业务链码）；
   - 5 号供应商服务：`node scripts/check-profile.mjs ../../network` → `5号 public mapping OK OrgSMSP chainpermit chainpermit peer0.orgs.example.com`；
   - 期间发现并修复：身份映射的 `certificateSha256` 在 12-14 重建后过期，导致 7 号 `CERT_DIGEST_MISMATCH`；重跑 `85-identity-map.mjs` 后通过，且 `05-bootstrap.sh` 已自动包含该步。
11. 收口回归（2026-12-18，main `3c8cde3`）：`00-setup.sh` 从零重建通过（`cpnetcheck` 1.0/seq1、`chainpermit` 1.1/seq1）；`80/81/82/86/83/84/88/87` 全部通过（三 peer 高度一致 26/26/26）；3/4 号 `smoke.cjs`、`consume-smoke.cjs --supplier` 通过；1 号 `npm run check:orgp` 返回 `ORGP_SIGNERS_OK`（`peerEndpoint=localhost:7051`），其采购服务以 real 模式启动后 `GET /health` 返回 200、`fabric=UP`；7 号 `check:orga`/`check:ledger` 通过；5 号 `check-profile` 通过。Docker Desktop 重启后由 `98-repair.sh`（自动预热并重启代理/peer）恢复。

原始日志在 `network/evidence/`（本机生成，含登记过程输出，**不入库**）；可复现命令即 §6。

## 9. 排错

| 现象 | 原因与处理 |
|---|---|
| `client version 1.25 is too old` | 未经 `docker-api-proxy` 直连 Docker 29；确认 `.env` 中 `DOCKER_ENDPOINT=tcp://docker-api-proxy:2375` 且代理容器在运行，无需设置 `min-api-version` |
| 链码安装 `unexpected EOF` / `broken pipe` | 同上；代理把 peer 的 API v1.25 改写为 v1.41 后经 `/var/run/docker.sock` 转发 |
| 链码安装 `timeout expired while executing transaction` | 构建耗时超过 peer 默认 30s；compose 已设 `CORE_CHAINCODE_EXECUTETIMEOUT=300s` |
| 链码容器 `chaincode registration failed: container exited with 1` | 查看 `docker logs dev-peer0.*`；常见为 package.json 的 start 脚本与链码入口不匹配（本仓库自检链码用 `node dist/index.js`，需先 `npm run build`） |
| `chaincode definition ... has not yet been approved by this org` | 该组织尚未批准定义（OrgA 查询前必须自己批准） |
| 排序节点重启后写入报 `no Raft leader` | 单节点 Raft 重新选举需要数秒；脚本已用 `retry_until` 等待，手工操作时重试即可 |
| 查询/调用连不上 peer | peer 容器未就绪或已停止（停止后容器 DNS 别名消失），先 `docker compose ps` 再重试 |
| 端口占用 | 修改 `compose/docker-compose.yaml` 的宿主端口映射，并同步 `connections/*.json` |
| CA 无法启动 | 检查 `organizations/fabric-ca/<org>/` 是否被半途写入；`00-reset.sh` 后重来 |
| Docker Desktop 重启后 peer 调链码报 `cannot connect to Docker endpoint` | 运行 `bash scripts/98-repair.sh`：确保容器在运行并预热链码，必要时自动重启 `docker-api-proxy` 与三个 peer。compose 已为所有容器设 `restart: unless-stopped` |

## 9.1 给 3/4 号的 TypeScript 链码打包约定（已实测）

`scripts/71-deploy-chaincode.sh` 支持 `DEPLOY_BUILD=1`：先用 `fabric-nodeenv:2.5`（Node v22.12.0）在容器里执行 `npm ci && npm run build`，再打包。链码仓库需满足：

- `package.json`：`"main": "dist/index.js"`，`"scripts": {"build": "tsc -p tsconfig.json", "start": "node dist/index.js"}`，`fabric-shim`/`fabric-contract-api` 放 `dependencies`，`typescript` 放 `devDependencies`。
- 提交 `package-lock.json`（容器内用 `npm ci`；缺失时脚本会先生成）。
- `node_modules` 不必入库：构建脚本会删除它，nodeenv 构建镜像时再 `npm install --omit=dev`。
- 部署示例：`DEPLOY_NAME=chainpermit DEPLOY_VERSION=1.0 DEPLOY_SEQUENCE=1 DEPLOY_PATH=/work/chaincode/授权侧目录 DEPLOY_HOST_PATH=$PWD/../chaincode/<目录> DEPLOY_BUILD=1 bash scripts/71-deploy-chaincode.sh`。
- 业务链码已封装为 `scripts/72-deploy-business.sh`：容器内 `npm ci && npm run stage` → 自动定位 `network/artifacts/chainpermit-*` → 调 71 部署；升级用 `CC_VERSION=1.2 CC_SEQUENCE=2 bash scripts/72-deploy-business.sh`（已实测）。
- 72 在容器内执行 `npm ci` 后会删除 `chaincode/node_modules`（避免 Linux 布局污染宿主机构建）；在 Windows 上跑 `chaincode` 的 `npm run build` 或 3/4 号 smoke 前，先自行 `npm ci`。

## 10. 已知限制与待联调

限制：

- 单排序节点，无高可用；排序节点停机时写交易不可用（不能声称排序容错）。
- 组织名/域名使用 `example.com` 占位；`NET_HOST` 变更需重新登记以更新 TLS SAN。
- `cpnetcheck` 是网络自检链码，不属于业务链码，不参与业务验收。
- Docker Desktop 上的版本改写代理（挂载 `/var/run/docker.sock`）仅为开发机适配，不用于生产；Linux 主机应直接用 unix socket。
- 链码构建依赖 npm registry；离线主机需预置依赖。
- 原始证据日志不入库（含登记过程输出）；仓库保留身份映射与可复现命令。
- OrgA 需要在每个新 sequence 上补批准，OrgA peer 才能执行该版本（不影响 OrgP+OrgS 的提交门槛）；已实测“提交后补批准”可用。

本线已收口，以下均不再需要本模块改动：

- 1 号在其电脑运行 `setup.ps1` 即可自举网络（生成的证书、连接配置、身份映射都在该机，无需本模块交付凭据）；其采购服务用 `ORGP_CONNECTION_PROFILE=../../network/connections/orgp.json` 与本机身份映射配置即可，`check:orgp` 与 real `/health` 已在本机验证。
- 5/7 号按 `ORGS_*`/`ORGA_CONNECTION_PROFILE` 接各自连接配置（已在 12-16/18 验证通过）；6/8 号接入不涉及网络模块改动。
- 9 号正式实验直接用 `00-setup.sh`（或 `setup.ps1`）+ `81/82/83/84/86/87/88`；每个场景独立编号，不清理既有链上对象。
- 若决定把网络迁到独立“网络主机”：改 `.env` 的 `NET_HOST` 后重跑 `00-setup.sh`，再用 `95-export-credentials.sh` 线下交付各组织凭据（当前没有该决定；本机自举同样可用）。

## 11. 目录说明

```text
network/
  README.md                 本文（对外主文档）
  .env.example              参数模板（NET_HOST/镜像源/Docker 端点/版本）
  configtx.yaml             通道 profile 与三条策略
  compose/docker-compose.yaml  4 CA + orderer + 3 peer + cli + docker-api-proxy
  scripts/                  00–99 分阶段脚本、lib.sh、身份映射与连接配置生成
  setup.ps1                 Windows 一键部署入口（检查/启动 Docker Desktop、WSL 后在 WSL 中执行 00-setup.sh）
  selfcheck/                cpnetcheck 链码（非业务，仅自检）
  tools/                    Docker API 版本改写代理、治理验证辅助脚本
  verify/                   Fabric Gateway 冒烟客户端（含 package-lock.json）
  connections/              组织连接配置（由 90-gen-connections.sh 生成）
  identities/               身份映射表（真实值，可入库；无密钥）
  artifacts/                业务链码 stage 产物（构建用，不入库）
  organizations/            生成的证书与私钥（不入库）
  evidence/                 本机原始验证日志（不入库）
  export/                   组织凭据包（含私钥，仅线下交付，不入库）
```
