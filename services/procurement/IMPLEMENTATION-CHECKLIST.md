# 1号采购服务：接口缺口与实现清单

## AC-08 修复说明（2026-12-20）

本次修复广播失败后原 Operation 长期 UNKNOWN 的恢复路径。广播前保存原 txId 与完整已签名交易至 SQLite（迁移 v6，单条 SQL 原子保存，原文不可覆盖）。后台恢复和原编号查询先查提交状态；仅在原交易未定案的 NOT_VALIDATED、查询等待超时或 NOT_FOUND 分支，重播同一签名原文，不重新背书、不换交易号。状态查询服务不可用时等待恢复。重播前校验通道、原交易号、证书身份和交易签名，终态仍只采信提交状态。

兼容限制：升级前仅存 txId 的 UNKNOWN 记录无法补造原交易，继续人工核对；不得换号绕过。新代码需要重建并重启采购服务才生效。签名原文只在本地业务库中保存，不在 Operation API 输出，不提交 Git。

本地验证：Node 26.5.0，采购完整测试 54 项业务测试及 5 项脚本测试全部通过。新增 AC-08 测试使用真实 Gateway SDK 与临时 TLS/protobuf 端点，覆盖审批和消费广播未接收、重启原交易恢复、同 requestId 重放、原签名字节一致及身份/交易号/损坏签名拒绝；不属于真实 Fabric 实验。升级前迁移回归通过。

真链状态：尚待在启动真实服务后，以全新批次复跑 CP-API-004/005 各至少 3 轮；不能将本地回归作为 AC-08 真链关闭证据。现有失败预跑记录保留。


2026-12-17本机配置验收：已创建real本地配置及独立数据库，Node22身份检查通过，采购服务启动、真实健康(database/fabric UP)及双会话HTTP鉴权通过；结果为PROCUREMENT_REAL_READY。供应商报价尚未配置，未在本轮提交业务交易。历史“待凭据挂载”说明以本机新网络及本记录为准，完整HTTP闭环仍待验收。

核查日期：2026-12-16。第10项采购端交付包、调用脚本与启动/联调说明已实现。Node 22.13.1下原有51项及新增4项交付测试均通过（共55项）。第8项生产依赖审计0个已知漏洞，本轮未修改依赖。不代表团队真实Fabric验收通过。
基线：[接口契约](../../docs/api-contract.md) A3/A4/A8、当前chaincode与shared。

独立收尾已完成：共享摘要及确定性ID统一、10种请求响应样例、1号报告草稿和跨成员准备清单。最新Node 22.13.1回归为52项业务/共享测试及5项脚本测试全部通过，共57项；真实环境结果不在其中。

## 当前接口逐项核查

路径均加 `/api/v1`。已实现指当前代码能力，不代表真实网络验收。

| 方法与路径 | 当前状态 | 后续实现 / 链码映射 |
|---|---|---|
| POST /tasks | 已实现，链下持久化和绑定身份 | 保留输入幂等与归属校验 |
| GET /tasks/:taskId | 已实现 | 保留主管/绑定agent隔离 |
| POST /grants | 已实现，待团队真链验收 | Task/预算/绑定agent/供应商映射校验；CreateGrant |
| GET /grants/:grantId | 已实现，待团队真链验收 | QueryGrant，核对本地Task归属与链上绑定 |
| POST /grants/:grantId/revoke | 已实现，待团队真链验收 | RevokeGrant，提交与原txId恢复 |
| POST /plans | 已接通Gateway Grant来源 | QueryGrant＋按版本读供应商报价；摘要统一引用共享实现 |
| GET /plans/:planId | 已实现原txId追查及关联修复 | 未确认审批保持PendingApproval；未确认发证不暴露permitId |
| POST /approvals | 已实现唯一预留与提交 | 只使用存储快照；同Plan双approvalId冲突 |
| GET /approvals/:approvalId | 已实现 | 核对所属Plan、身份、金额及快照 |
| POST /approvals/:approvalId/permit | 已实现 | 显式发证，按approvalId幂等 |
| GET /approvals/:approvalId/permit | 已实现只读查询 | 无关联404，绝不隐式发证 |
| GET /permits/:permitId | 已实现 | 核对确定性ID及审批、agent关联 |
| POST /permits/:permitId/revoke | 已实现 | 主管提交与原txId恢复，Plan不回退 |
| POST /executions | 已接入 | 真实agent＋requestId幂等，原操作优先恢复 |
| GET /executions/by-request/:requestId | 已接入 | 签名agent作用域；核对执行、订单及原交易号 |
| GET /executions/:executionId | 已接入 | 查询并交叉核对审批与凭证 |
| GET /orders/:orderId | 已接入 | QueryOrder与执行查询互相核对 |
| GET /operations/:operationId | 已实现归属检查后追查 | 查询原txId及修复关联，不提交交易；不暴露原输入 |
| POST /orders/:orderId/evidence | 已实现，限所属主管 | 严格Base64、5MiB/8MiB限制、SQLite原始字节持久化与SHA-256；RegisterEvidence及恢复 |
| GET /evidence/:evidenceId/content | 已实现，限所属主管/绑定agent | 按归属读取本服务材料，复算摘要并核对链上登记；缺文件404、不一致503 |

A4共20项均已有处理器；实际真链验收待团队环境。
另有GET /health：mock只报告本地健康；real实时探测双身份和业务链码查询。

## 采购端实现顺序及验收点

1. 已实现OrgP配置与独立主管/agent签名器：证书、密钥、映射核验，独立SDK签名及验签测试通过；不加载OrgS/OrgA私钥。团队真实凭据待交付或挂载。
2. 已实现Gateway适配器：单JSON参数、CP_ERROR安全映射、TLS、签名、双组织背书及提交状态处理。本地SDK协议测试通过，团队环境待验收。
3. 已实现广播前持久化回调及原txId提交状态查询；Grant路由在提交前创建Operation，超时保留UNKNOWN不重发。
4. 已实现Grant路由与真实Plan来源；方案摘要、凭证/执行/订单ID及消费摘要已接共享实现，构建前同步公共源码，独立算法已移除。
5. 已实现Approval/Permit路由及Plan关联修复；同Plan并发审批、UNKNOWN重启、VALID后本地关联失败及账本关联不符均有本地回归。
6. 已实现Execution/Order路由；按原requestId查回、同参数重放、参数冲突、UNKNOWN重启和消费后撤销重放均通过本地回归。
7. 已实现后台及按请求恢复、无txId协议分类、INVALID白名单显式重试和关联修复；具备数据库单实例保护、不可变输入/提交证据及安全关闭。旧版无txId未知结果仍需人工核对，不会自动重发。
8. 已实现证据上传/登记/下载：原始字节及元数据事务落盘、5MiB解码限制、8MiB请求限制、幂等冲突、登记Operation及恢复、下载完整性和归属保护。数据库迁移至v5，无证据临时文件。
9. 已完成第10项交付包、按角色HTTP调用工具、带持久化进度的非AI采购冒烟及启动/联调说明；详见[HANDOFF](HANDOFF.md)。运行包已通过新目录解压、生产依赖安装、mock启动、CLI鉴权及重启持久化验证。真实团队环境预跑及供应商确认、OrgA独立查询、AI和页面联调尚待执行。本轮按用户要求仅完成第10项。

每项实现补相关权限、幂等、冲突、依赖故障测试；涉及提交时覆盖VALID/INVALID/UNKNOWN和进程重启。

## 本轮测试基线

默认环境Node 26.5.0 / npm 11.13.0。严格类型检查和Prettier检查通过。
沙箱内编译覆盖既有dist出现TS5033/EPERM；同一测试命令在沙箱外可编译，无需更改目录ACL。
实际运行暴露供应商HTTP测试正常请求也共用200ms时限的问题，Node 26和临时Node 22均出现18/19通过。
将正常请求测试时限调整为5000ms，仅挂起响应使用1000ms，并断言响应头已发送；生产超时配置未改。
随后以临时Node 22.13.1执行check及重新编译后的全套测试：19/19通过，失败、跳过和取消均为0。
第3项后新增5项身份测试，Node 22.13.1下24/24通过，类型、格式及编译检查通过。完整配置、命令与基线历史统一在[README](README.md)维护。

第4、5项后30/30项通过，第6、7项后36/36项通过，第8项后44/44项通过，第9项后51/51项通过；第10项后原有51项及新增4项均通过（共55项），类型、格式及编译检查通过。公共恢复流程沿用Transactions，后台协调集中在recovery.ts。交付工具和说明就绪，团队真链冒烟仍待实际环境。
