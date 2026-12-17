# 2 号 zsh：Fabric 网络与身份

三业务组织（OrgP 采购、OrgS 供应、OrgA 审计）加一个仅承担排序的 OrdererOrg，单通道 `chainpermit`，每组织一个 peer，LevelDB，单节点 etcdraft，Fabric 2.5.14 + Fabric CA 1.5.22。业务背书策略为 `AND(OrgPMSP.peer, OrgSMSP.peer)`；链码生命周期批准为 `AND(OrgPMSP.member, OrgSMSP.member)`；通道应用级规则（含上述两条策略）的修改要求 `AND(OrgPMSP.admin, OrgSMSP.admin)`。OrgA 只作审计身份，不在上述门槛内。

## 身份与证书属性

CA 为每个组织签发独立身份，NodeOUs 区分 admin / client / peer / orderer。四个业务身份在证书内写入 `cp.role`（supervisor、agent、supplier、auditor），供应商另有 `cp.supplierId=supplier_01`。链码从证书读取身份与属性，不接受 HTTP 自报。`canonicalIdentity` 取链码侧 `ClientIdentity.getID()` 的输出（`x509::<subject>::<issuer>`），由证书 DN 决定，重新登记后不变；`network/identities/identity-map.json` 保存真实值与证书路径，`certificateSha256` 只对应当前登记实例。

## 部署与升级

链码统一为 TypeScript 包，在 `fabric-nodeenv:2.5`（Node v22.12.0）容器内 `npm ci && npm run build` 后打包。`scripts/71-deploy-chaincode.sh` 完成打包、三组织安装与批准、OrgP+OrgS 双背书提交；`scripts/72-deploy-business.sh` 把 3/4 号的 `stage` 产物接进来部署业务链码 `chainpermit`。升级用新的 version 与递增 sequence，审批门槛不变。组织连接以 `network/connections/*.json` 交付（证书路径以仓库根为基准），服务用 Fabric Gateway 连本组织 peer。

部署入口收为一条命令：Windows 上 `network/setup.ps1`、WSL/Linux 上 `scripts/00-setup.sh`，依次做环境检查、拉镜像、重建网络、部署两条链码、生成连接配置与身份映射、记录部署信息（Git 版本、链码 version/sequence、端点）并检查端点。每台机器自举自己的实例，私钥不出本机；`canonicalIdentity` 由证书 DN 决定，跨机器一致。Docker Desktop 侧不需要开放 TCP 端点或设置 `min-api-version`：`docker-api-proxy` 挂载 `/var/run/docker.sock`，把 Fabric 2.5 peer 固定的 API v1.25 改写为 v1.41 后转发。

## 真实结果（2026-12-16，干净重建）

`05-bootstrap.sh` 从零一次通过：CA → 身份与 TLS → 创世块 → 通道 → 四个业务身份 → 自检链码 `cpnetcheck` 1.0/sequence 1 → 身份映射。随后 `72-deploy-business.sh` 部署 `chainpermit` 1.1/sequence 1，三组织批准、双组织提交均 `VALID`。同一实例上还实测了升级：`chainpermit` 1.2/sequence 2、`cpnetcheck` 1.2/sequence 2。

业务闭环用 3/4 号的真链脚本复验，全部为 `VALID` 提交：授权侧并发发证只产生一张凭证，agent 调 `IssuePermit` 被 `CP_ERROR:FORBIDDEN` 拒绝，撤销后新审批被 `GRANT_REVOKED` 拒绝、重放仍为 Revoked；消费侧同 requestId 幂等，预算争用只产生一个订单（budgetUsed=190000），供应商以 OrgS 身份确认，撤销凭证后消费被 `PERMIT_REVOKED` 拒绝且无预算或订单残留，OrgA 可查执行与订单。

网络层面的验证：停排序节点或停 OrgP peer 时写交易不能提交，恢复后写入 `VALID`；业务链码缺 OrgP 背书时 `ENDORSEMENT_POLICY_FAILURE`；仅 OrgP 批准并背书提交新 sequence 被判 `ENDORSEMENT_POLICY_FAILURE`、定义保持原 sequence，仅 OrgP 管理员降低背书规则被排序节点拒绝；停 OrgP peer 或停排序节点时 OrgA 仍可独立查询；三个 peer 高度与区块哈希一致（实测 76/76/76）。

跨模块连接：7 号审计服务 `check:orga` 返回 `IDENTITY_OK`、`check:ledger` 返回 `LEDGER_OK`；5 号 `check-profile` 通过。期间发现身份映射的证书指纹在重建后过期，导致 7 号 `CERT_DIGEST_MISMATCH`，已把映射刷新并入 `05-bootstrap.sh`。

## 证据

- [网络说明与可复现命令](../../network/README.md)：拓扑、端口、身份映射、策略、排错、结果。
- 脚本：`network/scripts/05-bootstrap.sh`、`70/71/72` 部署、`80–88` 身份/背书/治理/离线/读独立/升级/同步验证、`90` 连接配置、`95` 凭据导出。
- [身份映射](../../network/identities/identity-map.md) 与 [连接配置](../../network/connections)。
- 本机原始日志在 `network/evidence/`（含登记过程输出，不入库）。

## 局限

单排序节点没有高可用，排序停机时写交易不可用，不能据此声称排序容错；组织域名用 `example.com` 占位，换主机需改 `NET_HOST` 并重新登记以更新 TLS SAN；Docker Desktop 的 TCP 端点与 API 版本改写代理只是开发机适配，Linux 主机应直接用 unix socket；证书指纹随登记实例变化，跨机器一致性以 canonicalIdentity 为准；单机容器部署只能验证逻辑身份与服务隔离，不能证明抵御宿主机管理员。

## 待联调

1 号采购服务把链下 ledger 边界换成真实 Gateway（可直接复用 `connections/orgp.json` 与 `verify/gateway-smoke.mjs`）；5 号以 `ORGS_*` 接 `connections/orgs.json`、7 号以 `ORGA_CONNECTION_PROFILE` 接 `connections/orga.json`；6 号 AI 与 8 号页面接入后按同一闭环复验；9 号用 `81–88` 复现缺背书、治理失败、离线、升级与同步场景。正式实验前需把网络迁到网络主机，用 `95-export-credentials.sh` 线下交付各组织材料。
