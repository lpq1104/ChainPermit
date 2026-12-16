# 1号采购服务：接口缺口与实现清单

核查日期：2026-12-16。范围为工作list第1、2项，不代表已接通真实Fabric。
基线：[接口契约](../../docs/api-contract.md) A3/A4/A8、当前chaincode与shared。

## 当前接口逐项核查

路径均加 `/api/v1`。已实现指当前代码能力，不代表真实网络验收。

| 方法与路径 | 当前状态 | 后续实现 / 链码映射 |
|---|---|---|
| POST /tasks | 已实现，链下持久化和绑定身份 | 保留输入幂等与归属校验 |
| GET /tasks/:taskId | 已实现 | 保留主管/绑定agent隔离 |
| POST /grants | 角色门禁后503 | 校验Task、预算、绑定agent及供应商映射；CreateGrant |
| GET /grants/:grantId | 角色门禁后503 | QueryGrant，核对归属 |
| POST /grants/:grantId/revoke | 角色门禁后503 | RevokeGrant，提交及恢复 |
| POST /plans | 已实现，真实Grant来源尚未接通 | QueryGrant＋按版本读供应商报价；接共享摘要入口 |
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

A4共20项：5项有处理器（其中Plan查询仍有恢复缺口），15项占位。
另有GET /health：mock本地健康可用；real固定503，待真实Gateway探测替换。

## 采购端实现顺序及验收点

1. OrgP配置与独立主管/agent签名器：证书、密钥、映射核验；不加载OrgS/OrgA私钥。
2. Gateway适配器：一个JSON参数调用链码；解析CP_ERROR错误；提案响应不能当有效提交。
3. 调整提交生命周期：Operation先落盘，生成交易后立即attachTransaction，再广播；当前submit接口只有最终结果，需增加分阶段入口或持久化回调，不能等返回后才记录txId。
4. Grant路由与真实Plan来源；共享摘要实现已交付，需要复核接入方式，删除“3号尚未交付”的旧描述。
5. Approval/Permit路由：沿用ApprovalRepository.reserve唯一预留，审批待查不暴露未确认关联；有效提交后同步Plan，恢复可补齐本地更新失败。
6. Execution/Order路由：原requestId查回，同参数重放；不同参数冲突；单peer的404不能证明未提交。
7. Operation恢复：现有recoverInterrupted仅PENDING转UNKNOWN；补按原txId查询、业务对象复核、本地关联修复。现有begin会拒绝所有INVALID后尝试，需在重读链上状态后显式允许新尝试并保留旧记录。
8. 证据上传/下载：本地文件及元数据唯一性、5MiB解码限制、8MiB请求限制、登记Operation及恢复。
9. 交付HTTP冒烟脚本及真实环境预跑；再组织供应商确认、OrgA独立查询、AI和页面联调。

每项实现补相关权限、幂等、冲突、依赖故障测试；涉及提交时覆盖VALID/INVALID/UNKNOWN和进程重启。

## 本轮测试基线

默认环境Node 26.5.0 / npm 11.13.0。严格类型检查和Prettier检查通过。
沙箱内编译覆盖既有dist出现TS5033/EPERM；同一测试命令在沙箱外可编译，无需更改目录ACL。
实际运行暴露供应商HTTP测试正常请求也共用200ms时限的问题，Node 26和临时Node 22均出现18/19通过。
将正常请求测试时限调整为5000ms，仅挂起响应使用1000ms，并断言响应头已发送；生产超时配置未改。
随后以临时Node 22.13.1执行check及重新编译后的全套测试：19/19通过，失败、跳过和取消均为0。
完整命令与限制见[本轮复验记录](BASELINE.md)。
