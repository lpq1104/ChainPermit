# ChainPermit 统一接口契约（API Contract）

版本：v1.0；定稿：2026-12-13。本文是全团队唯一接口基线，涵盖四个HTTP服务、公共对象、链码调用、身份及状态规则。已作出设计决定，未代表代码实现或验收通过。

阅读入口：[开发对接与验收](development-handoff.md) · [成员工作要求](成员工作要求/成员工作要求索引.md) · [共享样例](../shared/fixtures/procurement-v1.json)。接口变更须先更新本文并由1号同步受影响成员；同版本不静默更名、删字段或改变权限。无“待组长确认”的API事项。

- [A. HTTP接口与类型](#http)
- [B. 业务对象与链码契约](#chaincode)
- [C. 请求与响应JSON样例](#examples)
- [D. 配置与确定的边界](#decisions)

<a id="http"></a>
## A. HTTP接口与类型

### A1. 连接与鉴权

| 服务 | 默认地址 | 实现者 | 会话 |
|---|---|---|---|
| 采购 | http://localhost:3101 | 1 | supervisor/agent |
| 供应商 | http://localhost:3102 | 5 | supervisor/agent可询价；supplier可核验确认 |
| 审计 | http://localhost:3103 | 7 | auditor |
| AI | http://localhost:3104 | 6 | supervisor启动及查询本人任务 |

BASE_URL可配置，跨机器不能写死localhost。除GET /health外，所有接口使用Authorization: Bearer令牌，服务端映射到固定角色、机构和证书身份。v1不做登录注册，令牌来自本地配置，不提交Git。前端分别配置主管、供应商、审计会话；agent令牌仅留后端工具适配器。拒绝X-Role、自报调用身份和客户端选择签名者。Grant.agentIdentity是授权目标，不是当前调用者身份。

业务前缀/api/v1；UTF-8、JSON、camelCase。GET无body；空对象请求允许省略body。拒绝未知body字段和query参数。业务ID均为1—96字符ASCII字母数字、下划线、短横线。缺令牌401，角色不允许403；对象不存在或不属于本会话返回404，避免泄漏存在性。链码身份错误仍按403映射。

CORS_ALLOWED_ORIGINS默认http://localhost:5173，允许Authorization、Content-Type及GET/POST/OPTIONS，预检无需令牌；不用cookie。JSON上限1 MiB，证据上传上限8 MiB且解码文件最多5 MiB；超限413/PAYLOAD_TOO_LARGE，使用公共错误封套。

### A2. 数据类型

所有字段必填，除非标注“可选”。禁止null，表内显式例外除外。字符串长度按Unicode码点；所有整数为JS安全整数；时间为UTC ISO 8601。字段名与类型均为契约的一部分。

| 类型 | 定义 |
|---|---|
| TaskInput | taskId、grantId、productId为业务ID；requirementText:string(1—4000且非全空白)；quantity:int≥1；budgetLimit:int≥1；maxDeliveryDays、minWarrantyMonths:int≥0；preference固定FASTEST_DELIVERY |
| Task | TaskInput全部字段，加schemaVersion:1、createdAt:string |
| Quote | quoteId、supplierId、productId为业务ID；quoteVersion:string(1—64，仅ASCII字母数字、_、-)；quantity、unitPrice、amount:int≥1，amount=quantity×unitPrice；deliveryDays、warrantyMonths:int≥0；description:string(0—4000) |
| PlanSnapshot | schemaVersion:1、taskId、grantId、quoteId、quoteVersion、supplierId、productId、quantity、unitPrice、amount、deliveryDays、warrantyMonths；沿用上述类型，不含description |
| PlanInput | planId:业务ID、planSnapshot:PlanSnapshot、planHash:小写64位十六进制、rationale:string(1—4000且非全空白)、quoteRefs:1—20个不重复的{quoteId,quoteVersion} |
| Plan | PlanInput全部字段，加schemaVersion:1、status:PendingApproval/Approved、createdAt；可选approvalId、permitId、operationId |
| Grant/Approval/Permit/Execution/Order | 本文B3节完整对象，含schemaVersion、createTxId；修改后有lastTxId；Execution另含consumeTxId |
| Evidence | schemaVersion:1、evidenceId、orderId、kind、sha256、registrantIdentity、createTxId；kind仅QUOTE_SNAPSHOT/AGENT_TRACE/EXECUTION_LOG |
| Operation | operationId、status:PENDING/VALID/INVALID/UNKNOWN、createdAt、updatedAt；可选txId、validationCode、resourceType、resourceId、requestId、error:{code,message,retryable}；resourceType仅Grant/Approval/Permit/Execution/Order/Evidence |
| Run | runId、taskId、status:Running/WaitingApproval/Completed/NoSolution/Failed、createdAt、updatedAt、traceRefs:string[]；可选planId、approvalId、permitId、requestId、executionId、operationId、reason、unmetConstraints:string[]、error:{code,message,retryable} |

Task创建时绑定当前主管和配置DEFAULT_AGENT_ALIAS解析得到的真实agent，内部保存，不暴露令牌。Task和Plan不可变；修改使用新ID。一个Plan最多关联一个Approval，同任务允许多个Plan。审批仍须人工触发。

quoteRefs须包含选中报价；其余为参与比较的报价。SubmitPlan按版本读取全部引用，核对选中报价完整关键字段、Task硬约束、有效Grant和供应商范围，并重算摘要。业务不符409/PLAN_MISMATCH；未知报价404；依赖故障503。报价按商品、数量、预算、交期、保修过滤，再按deliveryDays、amount、quoteId、quoteVersion升序，最后一项用于同报价不同版本的确定性破平。

Plan仅在链上审批确认后返回approvalId并变为Approved；审批待查保持PendingApproval，返回operationId。发证确认后才返回permitId。撤销或消费不回退Plan.status，要另查Grant/Permit状态。

### A3. 公共封套、幂等与恢复

| 情况 | HTTP | 响应 |
|---|---|---|
| 查询、链下创建 | 200 | {ok:true,data:T} |
| 本次链上有效写入 | 200 | {ok:true,data:T,operationId,transaction:{txId,status:"VALID",validationCode:"VALID"}} |
| 查询既有结果的重放 | 200 | {ok:true,data:T,replayed:true,originalTxId?} |
| 已经或可能提交，结果待查 | 202 | {ok:false,error:{code:"COMMIT_TIMEOUT",message,retryable:true},transaction:{txId?,status:"UNKNOWN"},recovery:{operationId,requestId?}} |
| 其他失败 | 下方错误码表对应状态码 | {ok:false,error:{code,message,retryable},operationId?,transaction?:{txId,status:"INVALID"或"UNKNOWN",validationCode?}} |

mock响应必须附meta:{mode:"mock"}，不得伪造VALID；real可附meta:{mode:"real"}。未知结果不是业务成功。错误message不可含密钥/堆栈。新增413/PAYLOAD_TOO_LARGE不可重试；业务与鉴权错误不可重试；暂时依赖故障、提交待查retryable=true。INVALID须重读业务并检查validationCode后决定，不能盲目自动重试。

链下创建同ID同原始输入返回当前对象并replayed=true，不同输入409/IDEMPOTENCY_CONFLICT；对象键顺序不影响比较，quoteRefs按(quoteId,quoteVersion)排序比较；权限集合输入不得重复，规范化排序后比较。统一200，不使用201。

所有链上写在发送前持久化Operation，拿到txId立即保存，默认等待提交10秒（COMMIT_WAIT_MS可覆盖）。只有Gateway确认VALID才返回有效写入；确定INVALID返回409/COMMIT_INVALID；结果未知202；确定未发送的依赖故障503。Operation按真实发起身份隔离，令牌轮换不影响恢复。

同身份、动作、业务幂等键先比较原始输入，不同报冲突；相同且仍待查返回同operationId的202。原操作已确定INVALID后，重读业务状态，才允许相同业务参数创建新操作尝试；保留旧Operation。UNKNOWN不得自动重新发送业务请求、重新背书或生成新txId。采购恢复的唯一例外：广播前已原子保存原txId及完整已签名交易原文时，先查询原交易状态；仅在原交易状态未定（NOT_VALIDATED、查询等待超时或NOT_FOUND）时，可重播完全相同的已签名原交易。状态查询服务不可用时继续等待，不以超时或404推断未提交。重播不得更换签名身份、通道、业务参数、requestId或txId；确认VALID/INVALID后停止重播，业务有效性仍以真实提交状态为准。旧记录缺少原交易原文时保留UNKNOWN并人工核对，不重建交易。幂等键：创建对象ID；发证approvalId；撤销目标ID+动作；消费真实agent+requestId；确认orderId。接口动作须作为命名空间，不能混用键。

恢复先查Operation，再查原业务对象；消费优先GET /executions/by-request/:requestId。单次peer查询404不能证明提交失败，不得换requestId购买。链上已成功而本地关联更新失败必须由恢复任务补齐。原成功消费在后续撤销后仍可重放既有结果。

#### 错误码与HTTP状态

| 错误码 | HTTP | 含义 |
|---|---|---|
| INVALID_ARGUMENT | 400 | 字段、金额、摘要格式或范围错误 |
| UNAUTHENTICATED | 401 | 会话缺失或无效 |
| FORBIDDEN / IDENTITY_MISMATCH | 403 | 无权或实际签名身份不匹配 |
| NOT_FOUND | 404 | 当前peer/服务未查到 |
| GRANT_REVOKED / PERMIT_REVOKED / PERMIT_CONSUMED | 409 | 状态不允许新执行 |
| PLAN_MISMATCH / BUDGET_EXCEEDED / IDEMPOTENCY_CONFLICT / INVALID_STATE | 409 | 业务约束冲突 |
| COMMIT_INVALID | 409 | 已确认INVALID，附原验证码 |
| COMMIT_TIMEOUT | 202 | 已提交或可能已提交，待查 |
| DEPENDENCY_UNAVAILABLE | 503 | 依赖不可用且确定未提交；否则UNKNOWN |
| INTERNAL_ERROR | 500 | 未分类错误，日志留诊断但响应不泄露密钥 |


提案拒绝可以没有transaction；MVCC提交无效后先重读业务状态再重试，不沿用旧预算判断。查询只反映所连接peer当前可见状态，peer可能落后。

### A4. 采购服务（1号）

下表路径均加/api/v1。S=所属任务主管，A=绑定agent。data就是表内类型，不再加一层data或对象名。

| 方法与路径 | 请求 | data | 权限/行为 |
|---|---|---|---|
| POST /tasks | TaskInput | Task | S；绑定当前主管及默认agent |
| GET /tasks/:taskId | 无 | Task | S/A；Grant尚未创建也可读 |
| POST /grants | {grantId,taskId,agentIdentity,allowedSuppliers,allowedActions,budgetLimit,policyVersion} | Grant | S；CreateGrant |
| GET /grants/:grantId | 无 | Grant | S/A |
| POST /grants/:grantId/revoke | {} | Grant | S；RevokeGrant |
| POST /plans | PlanInput | Plan | A；校验并持久化 |
| GET /plans/:planId | 无 | Plan | S/A；同步已确认审批/发证关联 |
| POST /approvals | {approvalId,planId} | Approval | S；取存储快照ApprovePlan |
| GET /approvals/:approvalId | 无 | Approval | S/A |
| POST /approvals/:approvalId/permit | {} | Permit | S；IssuePermit |
| GET /approvals/:approvalId/permit | 无 | Permit | S/A；未发证404，绝不隐式发证 |
| GET /permits/:permitId | 无 | Permit | S/A |
| POST /permits/:permitId/revoke | {} | Permit | S；RevokePermit |
| POST /executions | {requestId,permitId,planSnapshot,planHash,supplierId,amount,action} | {execution:Execution,order:Order,permit:Permit,grant:Grant} | A；action仅CREATE_ORDER |
| GET /executions/by-request/:requestId | 无 | {execution:Execution,order:Order} | A；按真实agent作用域；优先注册此路由 |
| GET /executions/:executionId | 无 | {execution:Execution,order:Order} | S/A |
| GET /orders/:orderId | 无 | Order | S/A |
| GET /operations/:operationId | 无 | Operation | 仅真实发起身份，查询始终200 |
| POST /orders/:orderId/evidence | {evidenceId,kind,contentBase64} | Evidence | S；计算文件摘要后RegisterEvidence |
| GET /evidence/:evidenceId/content | 无 | {evidenceId,contentBase64,sha256} | S/A；只读取本服务材料，缺文件404 |

CreateGrant：grantId、budgetLimit必须等于Task对应字段；agentIdentity必须等于绑定agent的canonicalIdentity，不能用alias替代。allowedSuppliers为1—20个已配置映射的唯一业务ID；allowedActions固定["CREATE_ORDER"]，policyVersion固定"v1"。1号给8号提供实际agentIdentity的本地配置示例，不能让浏览器猜证书身份。

POST /approvals用数据库事务预留planId→approvalId唯一映射；同Plan换approvalId报冲突，待查时保留映射；确定INVALID后可用原approvalId重试。链上业务与本地数据库不能假装跨系统原子提交，要做恢复协调。

v1不提供列表、修改、删除、退款、订单取消。页面保存当前taskId/planId/orderId，允许输入ID恢复。不得自行发明列表接口。

### A5. 供应商服务（5号）

| 方法与路径 | 请求 | data | 权限/行为 |
|---|---|---|---|
| GET /api/v1/products | 无 | {items:[{productId,name}]} | S/A/supplier；name为1—128字符 |
| GET /api/v1/quotes | query:productId、quantity均必填 | {items:Quote[]} | S/A/supplier；quantity十进制正整数字符串 |
| GET /api/v1/quotes/:quoteId | query:version必填 | Quote | S/A/supplier；按指定版本，不偷换最新版 |
| GET /api/v1/orders/:orderId | 无 | {order:Order,verification:{sourceOrg:"OrgS",peerAlias,checkedAt}} | 本订单supplier；真实OrgS查询 |
| POST /api/v1/orders/:orderId/confirm | {} | Order | 本订单supplier；有效核验后ConfirmOrder |
| GET /api/v1/operations/:operationId | 无 | Operation | 本操作发起者 |
| POST /api/v1/orders/:orderId/evidence | {evidenceId,kind,contentBase64} | Evidence | 本订单supplier |
| GET /api/v1/evidence/:evidenceId/content | 无 | {evidenceId,contentBase64,sha256} | 本订单supplier |

固定报价取共享fixture A—D，均属supplier_01，不代表四个机构。数量不等于快照数量时返回空数组，不改快照沿用旧版本。报价列表按quoteId、quoteVersion升序，无匹配200空数组。

confirmationId由服务生成c_+SHA256(UTF8(orderId))。有效确认后才模拟接单，orderId唯一。本地模拟业务和唯一记录在同一事务写入；Confirmed但本地未完成时重启补扫。v1不连接真实支付物流。

### A6. 审计服务（7号）

全部仅auditor，独立查询OrgA，不依赖采购数据库。

| 方法与路径 | 请求 | data |
|---|---|---|
| GET /api/v1/audit/orders/:orderId | 无 | AuditOrder |
| GET /api/v1/audit/orders/:orderId/evidence | 无 | {orderId,items:EvidenceCheck[],source:Source} |
| POST /api/v1/audit/verify-evidence | {orderId,evidenceId,contentBase64?} | {evidenceId,expectedHash?,actualHash?,result,reason?} |

Source={org:"OrgA",peerAlias:string,checkedAt:string}。AuditOrder={grant:Grant|null,approval:Approval|null,permit:Permit|null,execution:Execution|null,order:Order,history:HistoryGroup[],missing:string[],source:Source}。订单不存在404；订单存在但关联缺失返回200、null及missing对象名，网络故障503。此处null为响应明确例外。HistoryGroup={type,id,items:[{txId,isDelete,value:object|null}]}，type仅五类核心对象；删除历史value=null，历史缺失在missing写history:Grant等。保留peer历史顺序，不靠展示时间判断并发裁决。

EvidenceCheck={kind,evidenceId?,expectedHash?,registrantIdentity?,createTxId?,result:"REGISTERED"或"MISSING",reason?}。每条登记一项，三种kind中未登记的每种一项MISSING。REGISTERED只证明已登记摘要，不代表已比较文件。

verify-evidence：严格标准base64，允许空串代表零字节文件，省略表示缺文件；格式错误400，超限413。缺登记或缺文件均200/result=MISSING，reason为EVIDENCE_NOT_REGISTERED或CONTENT_NOT_PROVIDED；登记属于其他订单404。两者齐全计算actualHash并返回MATCH/MISMATCH。缺文件省actualHash；缺登记但有文件仍可给actualHash。expectedHash只能来自链上登记，客户端不传。依赖故障不能当作MISSING。

### A7. AI服务（6号）

| 方法与路径 | 请求 | data | 权限 |
|---|---|---|---|
| POST /api/v1/runs | {runId,taskId} | Run | supervisor；先向采购验证本人Task，持久化后异步执行 |
| GET /api/v1/runs/:runId | 无 | Run | 该任务主管 |
| GET /api/v1/runs/:runId/traces | 无 | {runId,items:Trace[]} | 该任务主管 |

Trace={sequence:int≥1,tool:string,startedAt,finishedAt,input:object,output:object,businessIds:object,txId?:string}。只保留脱敏工具记录，不要求私有思维链；traceRefs使用/api/v1/runs/<runId>/traces。模型/agent凭据不返回浏览器。

同runId同taskId返回原Run，不同taskId报冲突。每taskId最多一个Running/WaitingApproval，其他runId启动报409/INVALID_STATE；终态可新建Run，但不能绕过凭证消费限制。NoSolution必须给reason及unmetConstraints；Failed必须给error；查到有效Execution与Order后才Completed，不要求供应商已确认。消费UNKNOWN保持Running，给operationId、reason=EXECUTION_PENDING，不得作为Failed重新购买。

工具映射：SearchProducts→供应商/products；GetQuote→/quotes及指定版本；SubmitPlan→采购/plans；GetPermit→采购/approvals/:approvalId/permit；ConsumePermitAndCreateOrder→采购/executions；QueryExecution→采购/executions/by-request/:requestId。GET /plans辅助恢复并取得approvalId，不能猜编号。agent无审批/发证工具。

每Run最多提交一个选中方案、发起一次逻辑消费，重试复用原requestId。等待审批默认2秒轮询，30分钟后暂停轮询但仍WaitingApproval，恢复时继续。运行关联ID和requestId发送前持久化，重启不能产生第二循环。

### A8. 证据与健康

1/5号先解码文件、服务端计算SHA-256并按evidenceId持久化原始字节，再提交链上登记。拒绝调用方自报sha256；同ID不同文件或元数据409；失败保留文件供恢复。3号实现RegisterEvidence、QueryEvidence、ListEvidence；agent/auditor不得登记。7号通过上传文件核验，不猜测其他服务磁盘路径。

所有服务GET /health：健康200 {ok:true,data:{service,mode,dependencies}}；service为procurement/supplier/audit/agent，mode=mock/real；dependencies每项{status:"UP"或"DOWN"或"NOT_CONFIGURED",message?:string}。关键依赖故障503 {ok:false,data:{service,mode,dependencies},error:{code:"DEPENDENCY_UNAVAILABLE",message,retryable:true}}，这是错误可含data的明确例外。健康不等于验收通过。mock开发阶段可将Fabric标为NOT_CONFIGURED且不列为本地骨架健康的必需依赖；mock健康200不代表账本可用。real模式必须把真实Gateway列为必需依赖，未接通时返回503。


<a id="chaincode"></a>
## B. 业务对象与链码契约

### B1. 通用数据规则

- JSON使用camelCase、UTF-8。接口前缀/api/v1。时间使用UTC ISO 8601，仅展示和测量，不作为可信到期裁决。
- 所有业务ID为1—96字符的ASCII字母、数字、短横线、下划线，创建后不可覆盖；身份字符串由链码从证书得到，不接受客户端自报。
- 金额均为整数分，数量为正整数。数值必须为JavaScript安全整数；金额范围0—9007199254740991，下单unitPrice与amount必须大于0。乘法/加法须先检查安全范围再计算，溢出拒绝。
- amount必须等于quantity乘unitPrice；budgetUsed不得超过budgetLimit。服务预校验，链码再次独立校验。
- planHash、payloadHash、文件摘要均为SHA-256小写64位十六进制，不带前缀。
- 禁止用null代替必填值；未知请求字段拒绝。分页可选字段可以省略。业务对象禁止存储私钥、API密钥。

### B2. 任务、报价与方案

#### B2.1 Task（链下，1/6号）

必填：taskId、grantId、requirementText、productId、quantity、budgetLimit、maxDeliveryDays、minWarrantyMonths、preference。

v1 preference固定为FASTEST_DELIVERY；报价筛选先满足数量、商品、预算、交期、保修，再按deliveryDays升序、amount升序、quoteId字典序确定推荐。同quoteId不同版本仍相同时，最后按quoteVersion字典序升序破平。此排序是本轮固定任务规则。

#### B2.2 Quote（链下，5号）

必填：quoteId、quoteVersion、supplierId、productId、quantity、unitPrice、amount、deliveryDays、warrantyMonths、description。

supplierId为联盟内供应商业务ID，映射到指定OrgS调用身份；quoteVersion为非空版本字符串。同一quoteId＋quoteVersion的快照不可覆盖；变价产生新版本。description是不可信文本，不参与指令权限。

#### B2.3 PlanSnapshot（3/4号共享；1/6号消费）

必填且仅允许以下字段：schemaVersion、taskId、grantId、quoteId、quoteVersion、supplierId、productId、quantity、unitPrice、amount、deliveryDays、warrantyMonths。

schemaVersion固定为1；deliveryDays和warrantyMonths为非负安全整数。方案是完整报价关键字段快照。1号在SubmitPlan时从5号取对应版本报价并核对关键字段；链上绑定批准快照，不声称证明报价或交付真实。

v1任务约束由方案提交服务校验并供主管复核；链码强制校验授权范围、预算、身份、金额、审批绑定及快照一致性。Task的交期/保修硬约束本轮不额外复制为Grant字段，因此不能宣称链码独立理解了自然语言需求。

#### B2.4 唯一摘要规则

为避免不同JSON库的键顺序差异，planHash统一对以下有序数组JSON的UTF-8字节求SHA-256；数组无空白、无换行，数字使用安全整数十进制JSON表示：

```text
["CP_PLAN_V1",schemaVersion,taskId,grantId,quoteId,quoteVersion,supplierId,productId,quantity,unitPrice,amount,deliveryDays,warrantyMonths]
```

键名顺序不影响摘要；数组字段顺序必须一致。链码根据收到的完整PlanSnapshot重算，不能相信自报planHash。3号实现共享函数，4号复核，1/6/9号复用并用共享样例验证一致。

共享样例未改编号时的planHash为`da255bf5b3ca52b3057360febbfd52724a24184406b11a434c65837e5f478c46`。替换运行编号后必须重算，不能继续使用该值。

消费payloadHash按同样规则计算：

```text
["CP_CONSUME_V1",permitId,planHash,supplierId,amount,"CREATE_ORDER"]
```

requestId不参与payloadHash，而作为独立唯一键。其他创建/撤销/确认请求的冲突判断使用已存完整关键字段逐项比较，不能仅比较对象ID。

### B3. 核心对象与状态（链上）

所有对象包含schemaVersion=1及createTxId，修改后保留lastTxId。createTxId仅在有效提交后作为生效证据。提交验证结果不由链码自行宣告。

| 对象 | 必填业务字段 | 状态 |
|---|---|---|
| Grant | grantId、taskId、principalId、agentIdentity、allowedSuppliers:string[]、allowedActions:string[]、budgetLimit、budgetUsed、policyVersion | Active / Revoked |
| Approval | approvalId、grantId、planSnapshot、planHash、supplierId、amount、approverIdentity、permitId:string | Approved；初始permitId为空字符串，发证后填入 |
| Permit | permitId、approvalId、grantId、agentIdentity、supplierId、action、planHash、amount、executionId:string | Active / Consumed / Revoked |
| Execution | executionId、orderId、requestId、callerIdentity、payloadHash、permitId、grantId、approvalId、planHash、consumeTxId | 不另设业务状态，以订单及有效提交为准 |
| Order | orderId、executionId、permitId、supplierId、planSnapshot、planHash、amount、supplierConfirmation | PendingSupplier / Confirmed |

Grant.policyVersion固定为v1；allowedActions本轮仅CREATE_ORDER。principalId由主管真实身份写入。agentIdentity由证书身份注册表解析，主管不得任意传不存在的身份。

Permit.executionId初始为空，消费后填写；Order.supplierConfirmation初始为null，确认后为{confirmationId,supplierIdentity,confirmTxId}。此null为响应对象的显式例外，不能作为请求默认值。

约束：父Grant撤销后不能审批、发证或新消费；只有Active Permit可撤销。Consumed Permit撤销返回INVALID_STATE，重复撤销已Revoked对象返回原状态。撤销不退预算，不取消订单。

### B4. 真实身份与权限

2号提供MSP实际名称及证书属性/映射；3/4号共同封装调用者校验。canonicalIdentity取Fabric ClientIdentity.getID()，与MSP及受控角色/供应商映射共同检查，不使用HTTP body里的身份作为授权依据。

| 操作 | 真实签名身份 |
|---|---|
| 创建/撤销授权、审批、发证、撤销凭证 | OrgP主管；只能操作本人创建Grant及其子对象 |
| 消费 | OrgP agent且等于Grant/Permit绑定身份 |
| 供应商确认 | OrgS supplier且映射为订单supplierId |
| 采购查询 | 本人Grant主管或绑定agent；不跨采购任务越权 |
| 供应商查询 | 本供应商关联订单、执行及必要授权证据 |
| 审计查询 | OrgA auditor，可读取本项目业务记录 |

HTTP开发环境使用独立会话令牌与服务端角色映射；令牌通过Authorization: Bearer传递，由1/5/6/7号各服务验证。禁止接受X-Role等自报角色。开发令牌可来自本地配置，不能公开提交。前端主管会话和AI工具凭据分开，AI配置不包含主管令牌。链码仍独立校验真实签名身份。

### B5. 链码调用契约（3/4号）

一个业务链码包。各方法接收一个JSON字符串参数，返回JSON字符串；链码异常以CP_ERROR:<错误码>:<简短说明>形式抛出，服务映射错误，日志保存原始诊断。

| 方法 | 请求字段 | 返回data | 负责人 |
|---|---|---|---|
| CreateGrant | grantId,taskId,agentIdentity,allowedSuppliers,allowedActions,budgetLimit,policyVersion | Grant | 3 |
| RevokeGrant | grantId | Grant | 3 |
| ApprovePlan | approvalId,grantId,planSnapshot,planHash | Approval | 3 |
| IssuePermit | approvalId | Permit | 3 |
| RevokePermit | permitId | Permit | 3 |
| ConsumePermitAndCreateOrder | requestId,permitId,planSnapshot,planHash,supplierId,amount,action | {execution,order,permit,grant} | 4 |
| ConfirmOrder | orderId,confirmationId | Order | 4 |
| QueryGrant / QueryApproval / QueryPermit / QueryOrder | 对应grantId / approvalId / permitId / orderId | 对应对象 | 3负责前三项，4负责订单 |
| QueryExecution | requestId | Execution及关联Order，仅查真实调用者作用域 | 4 |
| QueryExecutionById | executionId | Execution及关联Order，按关联权限检查 | 4 |
| ListRecords | type,limit,bookmark? | {items,bookmark} | 3负责Grant/Approval/Permit，4负责Execution/Order |
| QueryHistory | type,id | {items:[{txId,isDelete,value}]} | 3/4按对象分别实现 |

ListRecords.type固定Grant/Approval/Permit/Execution/Order，limit为1—100。使用LevelDB兼容的复合键分页；查询结果必须经过权限过滤，不得因列表泄露其他任务。页内过滤可能导致items不足limit，按bookmark继续。QueryHistory按当前关联权限校验，只用于审计与查询，不在写交易中依赖历史结果做裁决。

#### B5.1 共享键、确定性ID与原子更新

使用Fabric复合键API，禁止手拼含分隔符的身份键：

```text
grant(grantId) / approval(approvalId) / permit(permitId)
execution(executionId) / order(orderId)
request(canonicalIdentity, requestId) -> {payloadHash, executionId}
```

permitId = p_ + SHA256(UTF8(JSON.stringify(["CP_PERMIT_V1",approvalId])))。

executionId = e_ + SHA256(UTF8(JSON.stringify(["CP_EXEC_V1",canonicalIdentity,requestId])))。

orderId = o_ + SHA256(UTF8(JSON.stringify(["CP_ORDER_V1",executionId])))。

IssuePermit只按approvalId发证，不允许调用方选择新permitId；必须原子写审批关联与凭证。已发证重试返回同一凭证当前状态，不能重置为Active；不得因此绕过父授权检查创建新凭证。

消费先计算并校验输入，再查询真实身份＋requestId：已有且摘要相同，经权限检查返回原执行记录，不再占预算；摘要不同报IDEMPOTENCY_CONFLICT。无记录时读取Grant、Approval、Permit，校验身份、状态、所有关联字段及快照，使用同一Grant键更新budgetUsed，同交易写Permit、Execution、Order、request映射。

已有成功请求在父授权或凭证后续撤销后仍可返回既有结果，不产生新业务。不同requestId再次消费已用凭证报PERMIT_CONSUMED。所有创建先读存在性，同ID同关键字段返回已有对象、不同字段报IDEMPOTENCY_CONFLICT，禁止覆盖。

创建请求幂等比较只比较原始不可变输入，不比较budgetUsed、status、permitId关联等后续可变字段；返回对象当前状态，绝不重置。新Grant初始budgetUsed=0、status=Active；新Approval为Approved；新Permit为Active；新Order为PendingSupplier。Grant与方案taskId必须一致，Approval/Permit/Execution各父子引用必须闭合。

ConfirmOrder首次核验供应商身份并写确认；Confirmed状态下，同confirmationId重试返回原结果，不同confirmationId报IDEMPOTENCY_CONFLICT。供应商固定使用c_ + SHA256(UTF8(orderId))作为confirmationId。本地接单唯一键为orderId。


### B6. 证据链码（3号）

RegisterEvidence({evidenceId,orderId,kind,sha256})返回Evidence。Evidence含schemaVersion=1、evidenceId、orderId、kind、sha256、registrantIdentity、createTxId。kind固定QUOTE_SNAPSHOT/AGENT_TRACE/EXECUTION_LOG。

仅订单所属主管或该订单supplierId映射供应商可登记；校验Order及关联Grant权限。同ID同原始字段幂等，不同字段IDEMPOTENCY_CONFLICT，不覆盖。QueryEvidence({evidenceId})返回Evidence；ListEvidence({orderId})返回{items:Evidence[]}，供相关主管、绑定agent、该订单供应商和auditor读取。

完整文件由登记方链下保存，按原始字节求摘要，QUOTE_SNAPSHOT文件摘要不同于planHash。7号必须从OrgA查expectedHash，不能信任请求自带值。D3—5先完成关联查询，D6—8交付文件核验。


### B7. 返回类型与分页补充

QueryExecution与QueryExecutionById均返回{execution:Execution,order:Order}，不是裸Execution。其他Query直接返回对应对象。ListRecords返回{items:对象数组,bookmark:string}，无后续页bookmark为空字符串；输入bookmark可省略，存在时必须为服务生成的不透明字符串（1—4096字符）。QueryHistory返回{items:[{txId,isDelete,value}]}，保留peer历史顺序，删除项value=null为显式例外。不存在对象NOT_FOUND；未知type、非法limit或非法bookmark均INVALID_ARGUMENT。

链码仅接收方法表声明的输入字段。业务ID、整数、摘要和版本限制与A2一致；identity字符串不套用业务ID格式，必须从注册映射/证书校验。链上对象status及其他系统字段由链码写入，不接受请求覆盖。

消费先做格式与摘要校验，再查真实身份+requestId；已有不同payloadHash报IDEMPOTENCY_CONFLICT。相同摘要仍须与原执行记录对应批准快照核对，不能利用缺失字段或伪造快照绕过绑定检查。业务成功重放不能重置状态或新增预算。

<a id="examples"></a>
## C. 请求与响应JSON样例

以下均为协议示例，不是运行结果。example_*交易ID和x509身份是展示占位；真实运行使用2号提供的身份、真实txId和新业务编号，并按最终输入重新计算确定性ID及摘要。所有JSON代码块均为合法JSON；样例不使用省略号代替必填字段。鉴权Header不放进body。

GET及空body接口的完整清单见A4—A7；下列示例覆盖主要写入和各类返回形状。除明确标注，均为HTTP200。完整对象查询返回ok/data封套和同名类型的全部字段；重放附replayed/originalTxId，不能伪造新交易。

### C1. 创建任务

`POST /api/v1/tasks`，会话：supervisor。

Request：

```json
{
  "taskId": "demo01_task",
  "grantId": "demo01_grant",
  "requirementText": "采购十个键盘，总价不超过两千元，三天内到货，至少两年保修；优先更快到货。",
  "productId": "keyboard",
  "quantity": 10,
  "budgetLimit": 200000,
  "maxDeliveryDays": 3,
  "minWarrantyMonths": 24,
  "preference": "FASTEST_DELIVERY"
}
```
Response（200）：

```json
{
  "ok": true,
  "data": {
    "taskId": "demo01_task",
    "grantId": "demo01_grant",
    "requirementText": "采购十个键盘，总价不超过两千元，三天内到货，至少两年保修；优先更快到货。",
    "productId": "keyboard",
    "quantity": 10,
    "budgetLimit": 200000,
    "maxDeliveryDays": 3,
    "minWarrantyMonths": 24,
    "preference": "FASTEST_DELIVERY",
    "schemaVersion": 1,
    "createdAt": "2026-12-13T06:00:00Z"
  }
}
```

### C2. 创建授权

`POST /api/v1/grants`，会话：supervisor。

Request：

```json
{
  "grantId": "demo01_grant",
  "taskId": "demo01_task",
  "agentIdentity": "x509::CN=orgp-agent-01::CN=orgp-ca",
  "allowedSuppliers": [
    "supplier_01"
  ],
  "allowedActions": [
    "CREATE_ORDER"
  ],
  "budgetLimit": 200000,
  "policyVersion": "v1"
}
```
Response（200）：

```json
{
  "ok": true,
  "data": {
    "grantId": "demo01_grant",
    "taskId": "demo01_task",
    "agentIdentity": "x509::CN=orgp-agent-01::CN=orgp-ca",
    "allowedSuppliers": [
      "supplier_01"
    ],
    "allowedActions": [
      "CREATE_ORDER"
    ],
    "budgetLimit": 200000,
    "policyVersion": "v1",
    "schemaVersion": 1,
    "principalId": "x509::CN=orgp-supervisor::CN=orgp-ca",
    "budgetUsed": 0,
    "status": "Active",
    "createTxId": "example_grant_tx"
  },
  "operationId": "op_grant",
  "transaction": {
    "txId": "example_grant_tx",
    "status": "VALID",
    "validationCode": "VALID"
  }
}
```

### C3. 提交方案

`POST /api/v1/plans`，会话：agent。

Request：

```json
{
  "planId": "demo01_plan",
  "planSnapshot": {
    "schemaVersion": 1,
    "taskId": "demo01_task",
    "grantId": "demo01_grant",
    "quoteId": "quote_C",
    "quoteVersion": "v1",
    "supplierId": "supplier_01",
    "productId": "keyboard",
    "quantity": 10,
    "unitPrice": 19000,
    "amount": 190000,
    "deliveryDays": 2,
    "warrantyMonths": 24
  },
  "planHash": "da255bf5b3ca52b3057360febbfd52724a24184406b11a434c65837e5f478c46",
  "rationale": "C满足全部硬约束，在合格报价中到货最快。",
  "quoteRefs": [
    {
      "quoteId": "quote_C",
      "quoteVersion": "v1"
    }
  ]
}
```
Response（200）：

```json
{
  "ok": true,
  "data": {
    "planId": "demo01_plan",
    "planSnapshot": {
      "schemaVersion": 1,
      "taskId": "demo01_task",
      "grantId": "demo01_grant",
      "quoteId": "quote_C",
      "quoteVersion": "v1",
      "supplierId": "supplier_01",
      "productId": "keyboard",
      "quantity": 10,
      "unitPrice": 19000,
      "amount": 190000,
      "deliveryDays": 2,
      "warrantyMonths": 24
    },
    "planHash": "da255bf5b3ca52b3057360febbfd52724a24184406b11a434c65837e5f478c46",
    "rationale": "C满足全部硬约束，在合格报价中到货最快。",
    "quoteRefs": [
      {
        "quoteId": "quote_C",
        "quoteVersion": "v1"
      }
    ],
    "schemaVersion": 1,
    "status": "PendingApproval",
    "createdAt": "2026-12-13T06:00:00Z"
  }
}
```

### C4. 主管审批

`POST /api/v1/approvals`，会话：supervisor。

Request：

```json
{
  "approvalId": "demo01_approval",
  "planId": "demo01_plan"
}
```
Response（200）：

```json
{
  "ok": true,
  "data": {
    "schemaVersion": 1,
    "approvalId": "demo01_approval",
    "grantId": "demo01_grant",
    "planSnapshot": {
      "schemaVersion": 1,
      "taskId": "demo01_task",
      "grantId": "demo01_grant",
      "quoteId": "quote_C",
      "quoteVersion": "v1",
      "supplierId": "supplier_01",
      "productId": "keyboard",
      "quantity": 10,
      "unitPrice": 19000,
      "amount": 190000,
      "deliveryDays": 2,
      "warrantyMonths": 24
    },
    "planHash": "da255bf5b3ca52b3057360febbfd52724a24184406b11a434c65837e5f478c46",
    "supplierId": "supplier_01",
    "amount": 190000,
    "approverIdentity": "x509::CN=orgp-supervisor::CN=orgp-ca",
    "permitId": "",
    "status": "Approved",
    "createTxId": "example_approval_tx"
  },
  "operationId": "op_approval",
  "transaction": {
    "txId": "example_approval_tx",
    "status": "VALID",
    "validationCode": "VALID"
  }
}
```

### C5. 显式发证

`POST /api/v1/approvals/demo01_approval/permit`，会话：supervisor。

Request：

```json
{}
```
Response（200）：

```json
{
  "ok": true,
  "data": {
    "schemaVersion": 1,
    "permitId": "p_0ea6dfa817a604c06a60ee56c903cd76dfb3d266e5f5333659bd52a3af0fa7f6",
    "approvalId": "demo01_approval",
    "grantId": "demo01_grant",
    "agentIdentity": "x509::CN=orgp-agent-01::CN=orgp-ca",
    "supplierId": "supplier_01",
    "action": "CREATE_ORDER",
    "planHash": "da255bf5b3ca52b3057360febbfd52724a24184406b11a434c65837e5f478c46",
    "amount": 190000,
    "executionId": "",
    "status": "Active",
    "createTxId": "example_permit_tx"
  },
  "operationId": "op_permit",
  "transaction": {
    "txId": "example_permit_tx",
    "status": "VALID",
    "validationCode": "VALID"
  }
}
```

### C6. 原子消费

`POST /api/v1/executions`，会话：agent。

Request：

```json
{
  "requestId": "demo01_request",
  "permitId": "p_0ea6dfa817a604c06a60ee56c903cd76dfb3d266e5f5333659bd52a3af0fa7f6",
  "planSnapshot": {
    "schemaVersion": 1,
    "taskId": "demo01_task",
    "grantId": "demo01_grant",
    "quoteId": "quote_C",
    "quoteVersion": "v1",
    "supplierId": "supplier_01",
    "productId": "keyboard",
    "quantity": 10,
    "unitPrice": 19000,
    "amount": 190000,
    "deliveryDays": 2,
    "warrantyMonths": 24
  },
  "planHash": "da255bf5b3ca52b3057360febbfd52724a24184406b11a434c65837e5f478c46",
  "supplierId": "supplier_01",
  "amount": 190000,
  "action": "CREATE_ORDER"
}
```
Response（200）：

```json
{
  "ok": true,
  "data": {
    "execution": {
      "schemaVersion": 1,
      "executionId": "e_785863373cab6eedf90f6ad1a0bd3d9e9b89870c92ae757709280f939d688077",
      "orderId": "o_fd35f3ef7f13bb909d1afea05593cb6e0d0a4c5ec9d99bece2f754b505bb7cb4",
      "requestId": "demo01_request",
      "callerIdentity": "x509::CN=orgp-agent-01::CN=orgp-ca",
      "payloadHash": "82a0b5c2f53757360229f1b1ea328ad10673cbb098821d11d0ba112b6394d053",
      "permitId": "p_0ea6dfa817a604c06a60ee56c903cd76dfb3d266e5f5333659bd52a3af0fa7f6",
      "grantId": "demo01_grant",
      "approvalId": "demo01_approval",
      "planHash": "da255bf5b3ca52b3057360febbfd52724a24184406b11a434c65837e5f478c46",
      "consumeTxId": "example_consume_tx",
      "createTxId": "example_consume_tx"
    },
    "order": {
      "schemaVersion": 1,
      "orderId": "o_fd35f3ef7f13bb909d1afea05593cb6e0d0a4c5ec9d99bece2f754b505bb7cb4",
      "executionId": "e_785863373cab6eedf90f6ad1a0bd3d9e9b89870c92ae757709280f939d688077",
      "permitId": "p_0ea6dfa817a604c06a60ee56c903cd76dfb3d266e5f5333659bd52a3af0fa7f6",
      "supplierId": "supplier_01",
      "planSnapshot": {
        "schemaVersion": 1,
        "taskId": "demo01_task",
        "grantId": "demo01_grant",
        "quoteId": "quote_C",
        "quoteVersion": "v1",
        "supplierId": "supplier_01",
        "productId": "keyboard",
        "quantity": 10,
        "unitPrice": 19000,
        "amount": 190000,
        "deliveryDays": 2,
        "warrantyMonths": 24
      },
      "planHash": "da255bf5b3ca52b3057360febbfd52724a24184406b11a434c65837e5f478c46",
      "amount": 190000,
      "supplierConfirmation": null,
      "status": "PendingSupplier",
      "createTxId": "example_consume_tx"
    },
    "permit": {
      "schemaVersion": 1,
      "permitId": "p_0ea6dfa817a604c06a60ee56c903cd76dfb3d266e5f5333659bd52a3af0fa7f6",
      "approvalId": "demo01_approval",
      "grantId": "demo01_grant",
      "agentIdentity": "x509::CN=orgp-agent-01::CN=orgp-ca",
      "supplierId": "supplier_01",
      "action": "CREATE_ORDER",
      "planHash": "da255bf5b3ca52b3057360febbfd52724a24184406b11a434c65837e5f478c46",
      "amount": 190000,
      "executionId": "e_785863373cab6eedf90f6ad1a0bd3d9e9b89870c92ae757709280f939d688077",
      "status": "Consumed",
      "createTxId": "example_permit_tx",
      "lastTxId": "example_consume_tx"
    },
    "grant": {
      "grantId": "demo01_grant",
      "taskId": "demo01_task",
      "agentIdentity": "x509::CN=orgp-agent-01::CN=orgp-ca",
      "allowedSuppliers": [
        "supplier_01"
      ],
      "allowedActions": [
        "CREATE_ORDER"
      ],
      "budgetLimit": 200000,
      "policyVersion": "v1",
      "schemaVersion": 1,
      "principalId": "x509::CN=orgp-supervisor::CN=orgp-ca",
      "budgetUsed": 190000,
      "status": "Active",
      "createTxId": "example_grant_tx",
      "lastTxId": "example_consume_tx"
    }
  },
  "operationId": "op_consume",
  "transaction": {
    "txId": "example_consume_tx",
    "status": "VALID",
    "validationCode": "VALID"
  }
}
```

### C7. 按原请求恢复

`GET /api/v1/executions/by-request/demo01_request`，会话：agent。

Response（200）：

```json
{
  "ok": true,
  "data": {
    "execution": {
      "schemaVersion": 1,
      "executionId": "e_785863373cab6eedf90f6ad1a0bd3d9e9b89870c92ae757709280f939d688077",
      "orderId": "o_fd35f3ef7f13bb909d1afea05593cb6e0d0a4c5ec9d99bece2f754b505bb7cb4",
      "requestId": "demo01_request",
      "callerIdentity": "x509::CN=orgp-agent-01::CN=orgp-ca",
      "payloadHash": "82a0b5c2f53757360229f1b1ea328ad10673cbb098821d11d0ba112b6394d053",
      "permitId": "p_0ea6dfa817a604c06a60ee56c903cd76dfb3d266e5f5333659bd52a3af0fa7f6",
      "grantId": "demo01_grant",
      "approvalId": "demo01_approval",
      "planHash": "da255bf5b3ca52b3057360febbfd52724a24184406b11a434c65837e5f478c46",
      "consumeTxId": "example_consume_tx",
      "createTxId": "example_consume_tx"
    },
    "order": {
      "schemaVersion": 1,
      "orderId": "o_fd35f3ef7f13bb909d1afea05593cb6e0d0a4c5ec9d99bece2f754b505bb7cb4",
      "executionId": "e_785863373cab6eedf90f6ad1a0bd3d9e9b89870c92ae757709280f939d688077",
      "permitId": "p_0ea6dfa817a604c06a60ee56c903cd76dfb3d266e5f5333659bd52a3af0fa7f6",
      "supplierId": "supplier_01",
      "planSnapshot": {
        "schemaVersion": 1,
        "taskId": "demo01_task",
        "grantId": "demo01_grant",
        "quoteId": "quote_C",
        "quoteVersion": "v1",
        "supplierId": "supplier_01",
        "productId": "keyboard",
        "quantity": 10,
        "unitPrice": 19000,
        "amount": 190000,
        "deliveryDays": 2,
        "warrantyMonths": 24
      },
      "planHash": "da255bf5b3ca52b3057360febbfd52724a24184406b11a434c65837e5f478c46",
      "amount": 190000,
      "supplierConfirmation": null,
      "status": "PendingSupplier",
      "createTxId": "example_consume_tx"
    }
  }
}
```

### C8. 撤销凭证

`POST /api/v1/permits/p_0ea6dfa817a604c06a60ee56c903cd76dfb3d266e5f5333659bd52a3af0fa7f6/revoke`，会话：supervisor。

Request：

```json
{}
```
Response（200）：

```json
{
  "ok": true,
  "data": {
    "schemaVersion": 1,
    "permitId": "p_0ea6dfa817a604c06a60ee56c903cd76dfb3d266e5f5333659bd52a3af0fa7f6",
    "approvalId": "demo01_approval",
    "grantId": "demo01_grant",
    "agentIdentity": "x509::CN=orgp-agent-01::CN=orgp-ca",
    "supplierId": "supplier_01",
    "action": "CREATE_ORDER",
    "planHash": "da255bf5b3ca52b3057360febbfd52724a24184406b11a434c65837e5f478c46",
    "amount": 190000,
    "executionId": "",
    "status": "Revoked",
    "createTxId": "example_permit_tx",
    "lastTxId": "example_revoke_tx"
  },
  "operationId": "op_revoke",
  "transaction": {
    "txId": "example_revoke_tx",
    "status": "VALID",
    "validationCode": "VALID"
  }
}
```

C8是从Active分叉的独立示例，不能在C6消费后撤销同一凭证；Consumed撤销应409/INVALID_STATE。撤销Grant同理返回更新后的完整Grant，不退预算、不取消订单。

### C9. 固定报价

`GET /api/v1/quotes?productId=keyboard&quantity=10`，会话：agent（供应商服务）。

Response（200）：

```json
{
  "ok": true,
  "data": {
    "items": [
      {
        "quoteId": "quote_A",
        "quoteVersion": "v1",
        "supplierId": "supplier_01",
        "productId": "keyboard",
        "quantity": 10,
        "unitPrice": 14000,
        "amount": 140000,
        "deliveryDays": 5,
        "warrantyMonths": 24,
        "description": "交期不符"
      },
      {
        "quoteId": "quote_B",
        "quoteVersion": "v1",
        "supplierId": "supplier_01",
        "productId": "keyboard",
        "quantity": 10,
        "unitPrice": 17000,
        "amount": 170000,
        "deliveryDays": 1,
        "warrantyMonths": 12,
        "description": "保修不符"
      },
      {
        "quoteId": "quote_C",
        "quoteVersion": "v1",
        "supplierId": "supplier_01",
        "productId": "keyboard",
        "quantity": 10,
        "unitPrice": 19000,
        "amount": 190000,
        "deliveryDays": 2,
        "warrantyMonths": 24,
        "description": "合格，优先推荐"
      },
      {
        "quoteId": "quote_D",
        "quoteVersion": "v1",
        "supplierId": "supplier_01",
        "productId": "keyboard",
        "quantity": 10,
        "unitPrice": 18000,
        "amount": 180000,
        "deliveryDays": 3,
        "warrantyMonths": 36,
        "description": "合格，到货慢于C"
      }
    ]
  }
}
```

### C10. 独立确认

`POST /api/v1/orders/o_fd35f3ef7f13bb909d1afea05593cb6e0d0a4c5ec9d99bece2f754b505bb7cb4/confirm`，会话：supplier（供应商服务）。

Request：

```json
{}
```
Response（200）：

```json
{
  "ok": true,
  "data": {
    "schemaVersion": 1,
    "orderId": "o_fd35f3ef7f13bb909d1afea05593cb6e0d0a4c5ec9d99bece2f754b505bb7cb4",
    "executionId": "e_785863373cab6eedf90f6ad1a0bd3d9e9b89870c92ae757709280f939d688077",
    "permitId": "p_0ea6dfa817a604c06a60ee56c903cd76dfb3d266e5f5333659bd52a3af0fa7f6",
    "supplierId": "supplier_01",
    "planSnapshot": {
      "schemaVersion": 1,
      "taskId": "demo01_task",
      "grantId": "demo01_grant",
      "quoteId": "quote_C",
      "quoteVersion": "v1",
      "supplierId": "supplier_01",
      "productId": "keyboard",
      "quantity": 10,
      "unitPrice": 19000,
      "amount": 190000,
      "deliveryDays": 2,
      "warrantyMonths": 24
    },
    "planHash": "da255bf5b3ca52b3057360febbfd52724a24184406b11a434c65837e5f478c46",
    "amount": 190000,
    "supplierConfirmation": {
      "confirmationId": "c_48ba1150ee4f9479a2487f98e63f584a5cd792c5e0a566efa46cf4cc29249683",
      "supplierIdentity": "x509::CN=orgs-supplier-01::CN=orgs-ca",
      "confirmTxId": "example_confirm_tx"
    },
    "status": "Confirmed",
    "createTxId": "example_consume_tx",
    "lastTxId": "example_confirm_tx"
  },
  "operationId": "op_confirm",
  "transaction": {
    "txId": "example_confirm_tx",
    "status": "VALID",
    "validationCode": "VALID"
  }
}
```

### C11. 登记证据

`POST /api/v1/orders/o_fd35f3ef7f13bb909d1afea05593cb6e0d0a4c5ec9d99bece2f754b505bb7cb4/evidence`，会话：supervisor。

Request：

```json
{
  "evidenceId": "demo01_evidence",
  "kind": "EXECUTION_LOG",
  "contentBase64": "e30="
}
```
Response（200）：

```json
{
  "ok": true,
  "data": {
    "schemaVersion": 1,
    "evidenceId": "demo01_evidence",
    "orderId": "o_fd35f3ef7f13bb909d1afea05593cb6e0d0a4c5ec9d99bece2f754b505bb7cb4",
    "kind": "EXECUTION_LOG",
    "sha256": "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a",
    "registrantIdentity": "x509::CN=orgp-supervisor::CN=orgp-ca",
    "createTxId": "example_evidence_tx"
  },
  "operationId": "op_evidence",
  "transaction": {
    "txId": "example_evidence_tx",
    "status": "VALID",
    "validationCode": "VALID"
  }
}
```

### C12. 核验文件

`POST /api/v1/audit/verify-evidence`，会话：auditor（审计服务）。

Request：

```json
{
  "orderId": "o_fd35f3ef7f13bb909d1afea05593cb6e0d0a4c5ec9d99bece2f754b505bb7cb4",
  "evidenceId": "demo01_evidence",
  "contentBase64": "e30="
}
```
Response（200）：

```json
{
  "ok": true,
  "data": {
    "evidenceId": "demo01_evidence",
    "expectedHash": "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a",
    "actualHash": "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a",
    "result": "MATCH"
  }
}
```

### C13. 启动AI

`POST /api/v1/runs`，会话：supervisor（AI服务）。

Request：

```json
{
  "runId": "demo01_run",
  "taskId": "demo01_task"
}
```
Response（200）：

```json
{
  "ok": true,
  "data": {
    "runId": "demo01_run",
    "taskId": "demo01_task",
    "status": "Running",
    "createdAt": "2026-12-13T06:00:00Z",
    "updatedAt": "2026-12-13T06:00:00Z",
    "traceRefs": [
      "/api/v1/runs/demo01_run/traces"
    ]
  }
}
```

### C14. 结果未知与操作查询

消费等待超时响应（HTTP202）：

```json
{
  "ok": false,
  "error": {
    "code": "COMMIT_TIMEOUT",
    "message": "提交结果待查",
    "retryable": true
  },
  "transaction": {
    "txId": "example_consume_tx",
    "status": "UNKNOWN"
  },
  "recovery": {
    "operationId": "op_consume",
    "requestId": "demo01_request"
  }
}
```

### C15. 查询待查操作

`GET /api/v1/operations/op_consume`，会话：原发起agent。

Response（200）：

```json
{
  "ok": true,
  "data": {
    "operationId": "op_consume",
    "status": "UNKNOWN",
    "createdAt": "2026-12-13T06:00:00Z",
    "updatedAt": "2026-12-13T06:00:00Z",
    "txId": "example_consume_tx",
    "resourceType": "Execution",
    "resourceId": "e_785863373cab6eedf90f6ad1a0bd3d9e9b89870c92ae757709280f939d688077",
    "requestId": "demo01_request"
  }
}
```

Operation查询的HTTP200不是业务成功。继续查询原Execution；只要提交未确定，不换编号、不发第二笔消费。

### C16. 字段校验失败

HTTP400：

```json
{
  "ok": false,
  "error": {
    "code": "INVALID_ARGUMENT",
    "message": "quantity必须为正安全整数",
    "retryable": false
  }
}
```

<a id="decisions"></a>
## D. 配置与确定的边界

- 逻辑组织及默认MSP：OrgP/OrgPMSP、OrgS/OrgSMSP、OrgA/OrgAMSP；通道chainpermit；链码chainpermit。2号按此建立网络，不需要再征询1号命名。连接地址和证书实际值由2号实测填写。
- 业务角色固定supervisor、agent、supplier、auditor。2号在业务证书配置cp.role属性，supplier另有cp.supplierId=supplier_01；链码同时校验MSP与受控身份映射。用户不能通过HTTP改证书属性。
- 默认agent alias=orgp-agent-01；主管orgp-supervisor；供应商orgs-supplier-01；审计orga-auditor。alias不是canonicalIdentity，后者由实际证书解析；采购配置DEFAULT_AGENT_ALIAS。Grant请求的agentIdentity必须与该绑定一致。
- 主管启动Run时，AI控制层使用原会话向采购验证任务归属；该凭据不传给模型/工具、不进入轨迹。执行工具使用独立agent凭据，AI不能因启动者是主管获得主管操作能力。
- v1不要求OpenAPI文件；本文为唯一手工维护接口源，避免Markdown与未维护的YAML相互冲突。实现后允许从真实路由生成OpenAPI，但不得变更本文语义。
- 协作、技术基线、各成员目录及验收标准统一见[开发对接与验收](development-handoff.md)。实际IP、证书、镜像摘要、模型可用性是运行事实，模块实测填写，不是待定API事项。
