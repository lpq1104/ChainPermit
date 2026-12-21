# 2 号 zsh：Fabric 网络与身份

三业务组织（OrgP 采购、OrgS 供应、OrgA 审计）加一个仅承担排序的 OrdererOrg，单通道 `chainpermit`，每组织一个 peer，LevelDB，单节点 etcdraft，Fabric 2.5.14 + Fabric CA 1.5.22。业务背书策略为 `AND(OrgPMSP.peer, OrgSMSP.peer)`；链码生命周期批准为 `AND(OrgPMSP.member, OrgSMSP.member)`；通道应用级规则（含上述两条策略）的修改要求 `AND(OrgPMSP.admin, OrgSMSP.admin)`。OrgA 只作审计身份，不在上述门槛内。

## 身份与证书属性

CA 为每个组织签发独立身份，NodeOUs 区分 admin / client / peer / orderer。四个业务身份在证书内写入 `cp.role`（supervisor、agent、supplier、auditor），供应商另有 `cp.supplierId=supplier_01`。链码从证书读取身份与属性，不接受 HTTP 自报。`canonicalIdentity` 取链码侧 `ClientIdentity.getID()` 的输出（`x509::<subject>::<issuer>`），由证书 DN 决定，重新登记后不变；`network/identities/identity-map.json` 保存真实值与证书路径，`certificateSha256` 只对应当前登记实例。

## 部署与升级

链码统一为 TypeScript 包，在 `fabric-nodeenv:2.5`（Node v22.12.0）容器内 `npm ci && npm run build` 后打包。`scripts/71-deploy-chaincode.sh` 完成打包、三组织安装与批准、OrgP+OrgS 双背书提交；`scripts/72-deploy-business.sh` 把 3/4 号的 `stage` 产物接进来部署业务链码 `chainpermit`。升级用新的 version 与递增 sequence，审批门槛不变。组织连接以 `network/connections/*.json` 交付（证书路径以仓库根为基准），服务用 Fabric Gateway 连本组织 peer。

部署入口收为一条命令：Windows 上 `network/setup.ps1`、WSL/Linux 上 `scripts/00-setup.sh`，依次做环境检查、拉镜像、重建网络、部署两条链码、生成连接配置与身份映射、记录部署信息（Git 版本、链码 version/sequence、端点）并检查端点。每台机器自举自己的实例，私钥不出本机；`canonicalIdentity` 由证书 DN 决定，跨机器一致。Docker Desktop 侧不需要开放 TCP 端点或设置 `min-api-version`：`docker-api-proxy` 挂载 `/var/run/docker.sock`，把 Fabric 2.5 peer 固定的 API v1.25 改写为 v1.41 后转发。容器均设 `restart: unless-stopped`；Docker Desktop 重启后如首次链码调用失败，`scripts/98-repair.sh` 会自动预热并在必要时重启代理与 peer。

## 真实结果（2026-12-16 ～ 12-18）

`05-bootstrap.sh` 从零一次通过：CA → 身份与 TLS → 创世块 → 通道 → 四个业务身份 → 自检链码 `cpnetcheck` 1.0/sequence 1 → 身份映射。随后 `72-deploy-business.sh` 部署 `chainpermit` 1.1/sequence 1，三组织批准、双组织提交均 `VALID`。同一实例上还实测了升级：`chainpermit` 1.2/sequence 2、`cpnetcheck` 1.2/sequence 2。

业务闭环用 3/4 号的真链脚本复验，全部为 `VALID` 提交：授权侧并发发证只产生一张凭证，agent 调 `IssuePermit` 被 `CP_ERROR:FORBIDDEN` 拒绝，撤销后新审批被 `GRANT_REVOKED` 拒绝、重放仍为 Revoked；消费侧同 requestId 幂等，预算争用只产生一个订单（budgetUsed=190000），供应商以 OrgS 身份确认，撤销凭证后消费被 `PERMIT_REVOKED` 拒绝且无预算或订单残留，OrgA 可查执行与订单。

网络层面的验证：停排序节点或停 OrgP peer 时写交易不能提交，恢复后写入 `VALID`；业务链码缺 OrgP 背书时 `ENDORSEMENT_POLICY_FAILURE`；仅 OrgP 批准并背书提交新 sequence 被判 `ENDORSEMENT_POLICY_FAILURE`、定义保持原 sequence，仅 OrgP 管理员降低背书规则被排序节点拒绝；停 OrgP peer 或停排序节点时 OrgA 仍可独立查询；三个 peer 高度与区块哈希一致（实测 76/76/76）。

跨模块连接：7 号审计服务 `check:orga` 返回 `IDENTITY_OK`、`check:ledger` 返回 `LEDGER_OK`；5 号 `check-profile` 通过；1 号 `check:orgp` 返回 `ORGP_SIGNERS_OK`（peerEndpoint localhost:7051），其采购服务以 real 模式启动后 `GET /health` 返回 200、`fabric=UP`。期间发现身份映射的证书指纹在重建后过期，导致 7 号 `CERT_DIGEST_MISMATCH`，已把映射刷新并入 `05-bootstrap.sh`。

2026-12-18 在 main `3c8cde3` 上收口回归：`00-setup.sh` 从零重建通过（`cpnetcheck` 1.0/seq1、`chainpermit` 1.1/seq1），`80/81/82/86/83/84/88/87` 全部通过，3/4 号授权与消费 smoke 通过，1/5/7 号连接检查通过；三 peer 高度与区块哈希一致。9 号记录的两个环境问题（ENV-CRLF-001、ENV-VERIFY-TIMEOUT-001）已修复并包含在一键部署中。

治理窗口（CP-GOV-001）：`scripts/89-governance-window.sh` 依次执行单组织不生效（82）与双组织生效（86），记录起止时间、前后 version/sequence 与是否回滚。该测试只递增自检链码 `cpnetcheck` 的 sequence，业务链码 `chainpermit` 保持 1.1/seq1（脚本断言）；正式用例不依赖 `cpnetcheck` 的 sequence。窗口与授权见 `network/README.md` §6.3。2026-12-21 本地预跑：19:07:30–19:07:52（Asia/Shanghai），`cpnetcheck` 1.2/seq2 → 1.3/seq3，`chainpermit` 1.1/seq1 未变，82/86 均返回 0，无回滚；记录在 `network/evidence/governance-window-20261221T190727.json`。89 已加预检：旧 `.env` 仍用 `host.docker.internal:2376` 时审计查询会失败，需改为 `tcp://docker-api-proxy:2375` 并重建 peer。

## 证据

- [网络说明与可复现命令](../../network/README.md)：拓扑、端口、身份映射、策略、排错、结果。
- 脚本：`network/setup.ps1`、`scripts/00-setup.sh`/`00-doctor.sh`、`05-bootstrap.sh`、`70/71/72` 部署、`80–89` 身份/背书/治理/离线/读独立/升级/同步/治理窗口验证、`90` 连接配置、`91` 部署记录、`95` 凭据导出、`96` 端点检查、`98` 重启修复。
- [身份映射](../../network/identities/identity-map.md) 与 [连接配置](../../network/connections)。
- 本机原始日志在 `network/evidence/`（含登记过程输出，不入库）。

## 局限

单排序节点没有高可用，排序停机时写交易不可用，不能据此声称排序容错；组织域名用 `example.com` 占位，换主机需改 `NET_HOST` 并重新登记以更新 TLS SAN；Docker Desktop 上的版本改写代理（挂载 `/var/run/docker.sock`）只是开发机适配，Linux 主机应直接用 unix socket；证书指纹随登记实例变化，跨机器一致性以 canonicalIdentity 为准；单机容器部署只能验证逻辑身份与服务隔离，不能证明抵御宿主机管理员。

## 收口状态

网络与身份模块已收口，功能无缺损、脚本可一键复现；1/5/7 号连接与 3/4 号链码均已在本机真实实例上验证。剩余事项均在他人侧：1 号在其电脑运行 `setup.ps1` 自举（无需本模块交付凭据）；9 号用 `81–88` 做正式实验；6/8 号接入不涉及本模块改动；若决定启用独立网络主机，改 `NET_HOST` 后重跑 `00-setup.sh` 并用 `95` 导出凭据即可。
