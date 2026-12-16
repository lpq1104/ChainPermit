# 1号采购服务：接口缺口与实现清单

核查日期：2026-12-16。第3项本地身份验证已完成，第4项Gateway与第5项授权接口已完成代码及本地联合回归，Node 22.13.1下30/30项通过；不代表团队真实Fabric验收通过。
基线：[接口契约](../../docs/api-contract.md) A3/A4/A8、当前chaincode与shared。

## 当前接口逐项核查

路径均加 `/api/v1`。已实现指当前代码能力，不代表真实网络验收。

| 方法与路径 | 当前状态 | 后续实现 / 链码映射 |
|---|---|---|
| POST /tasks | 已实现，链下持久化和绑定身份 | 保留输入幂等与归属校验 |
| GET /tasks/:taskId | 已实现 | 保留主管/绑定agent隔离 |
| POST /grants | 已实现，待团队真链验收 | Task/预算/绑定agent/供应商映射校验；CreateGrant |
| GET /grants/:grantId | 已实现，待团队真链验收 | QueryGrant，核对本地Task归属与链上绑定 |
| POST /grants/:grantId/revoke | 已实现，待团队真链验收 | RevokeGrant，提交与原txId恢复 |
| POST /plans | 已接通Gateway Grant来源 | QueryGrant＋按版本读供应商报价；摘要仍为已交叉校验的兼容入口 |
| GET /plans/:planId | 已实现本地查询 | 补已确认审批/发证关联恢复；不得提前Approved |
| POST /approvals | 角色门禁后503；内部唯一预留已实现 | 从存储Plan取快照，ApprovePlan；有效提交后同步本地状态 |
| GET /approvals/:approvalId | 角色门禁后503 | QueryApproval |
| POST /approvals/:approvalId/permit | 角色门禁后503 | IssuePermit；按approvalId幂等 |
| GET /approvals/:approvalId/permit | 角色门禁后503 | QueryApproval取permitId，再QueryPermit；无关联404，不能发证 |
| GET /permits/:permitId | 角色门禁后503 | QueryPermit |
| POST /permits/:permitId/revoke | 角色门禁后503 | RevokePermit |
| POST /executions | 角色门禁后503 | ConsumePermitAndCreateOrder；真实agent＋requestId幂等 |
| GET /executions/by-request/:requestId | 角色门禁后503 | QueryExecution，作用域为签名agent |
| GET /executions/:executionId | 角色门禁后503 | QueryExecutionById |
| GET /orders/:orderId | 角色门禁后503 | QueryOrder |
| GET /operations/:operationId | 已实现归属查询 | 当前只读SQLite；补真实提交追查及关联修复 |
| POST /orders/:orderId/evidence | 角色门禁后503 | 严格解码、大小限制、原始文件持久化与摘要；RegisterEvidence |
| GET /evidence/:evidenceId/content | 角色门禁后503 | 按归属读取本服务材料及摘要；缺文件404 |

A4共20项：8项有处理器（其中Plan查询仍有审批/发证关联恢复缺口），12项占位。
另有GET /health：mock只报告本地健康；real实时探测双身份和业务链码查询。

## 采购端实现顺序及验收点

1. 已实现OrgP配置与独立主管/agent签名器：证书、密钥、映射核验，独立SDK签名及验签测试通过；不加载OrgS/OrgA私钥。团队真实凭据待交付或挂载。
2. 已实现Gateway适配器：单JSON参数、CP_ERROR安全映射、TLS、签名、双组织背书及提交状态处理。本地SDK协议测试通过，团队环境待验收。
3. 已实现广播前持久化回调及原txId提交状态查询；Grant路由在提交前创建Operation，超时保留UNKNOWN不重发。
4. 已实现Grant路由与真实Plan来源；共享摘要兼容入口保持fixture比对，后续接共享函数时不改变算法。
5. Approval/Permit路由：沿用ApprovalRepository.reserve唯一预留，审批待查不暴露未确认关联；有效提交后同步Plan，恢复可补齐本地更新失败。
6. Execution/Order路由：原requestId查回，同参数重放；不同参数冲突；单peer的404不能证明未提交。
7. Operation恢复：Grant同参数请求可按原txId追查；已记录确定未广播的失败可显式重试；中断不明者保持UNKNOWN。尚需后台追查、审批/发证关联修复及重读链上状态后的受控INVALID新尝试。
8. 证据上传/下载：本地文件及元数据唯一性、5MiB解码限制、8MiB请求限制、登记Operation及恢复。
9. 交付HTTP冒烟脚本及真实环境预跑；再组织供应商确认、OrgA独立查询、AI和页面联调。

每项实现补相关权限、幂等、冲突、依赖故障测试；涉及提交时覆盖VALID/INVALID/UNKNOWN和进程重启。

## 本轮测试基线

默认环境Node 26.5.0 / npm 11.13.0。严格类型检查和Prettier检查通过。
沙箱内编译覆盖既有dist出现TS5033/EPERM；同一测试命令在沙箱外可编译，无需更改目录ACL。
实际运行暴露供应商HTTP测试正常请求也共用200ms时限的问题，Node 26和临时Node 22均出现18/19通过。
将正常请求测试时限调整为5000ms，仅挂起响应使用1000ms，并断言响应头已发送；生产超时配置未改。
随后以临时Node 22.13.1执行check及重新编译后的全套测试：19/19通过，失败、跳过和取消均为0。
第3项后新增5项身份测试，Node 22.13.1下24/24通过，类型、格式及编译检查通过。完整配置、命令与基线历史统一在[README](README.md)维护。

第4、5项后增加SDK TLS协议及授权HTTP回归，最终30/30项通过，类型、格式及编译检查通过。下一项为人工审批、发证与撤证，以及Plan关联恢复。团队真链冒烟、后台Operation协调及INVALID受控新尝试仍待后续完成。
