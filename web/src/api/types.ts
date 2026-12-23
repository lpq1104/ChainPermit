// 统一接口契约 A2 / A3：公共封套、Run、Trace 与错误类型。
// 字段名与类型均为契约的一部分，前端不得自行增删。

export type RunStatus = 'Running' | 'WaitingApproval' | 'Completed' | 'NoSolution' | 'Failed'

export interface Run {
  runId: string
  taskId: string
  status: RunStatus
  createdAt: string
  updatedAt: string
  traceRefs: string[]
  planId?: string
  approvalId?: string
  permitId?: string
  requestId?: string
  executionId?: string
  operationId?: string
  reason?: string
  unmetConstraints?: string[]
  error?: { code: string; message: string; retryable: boolean }
}

export interface Trace {
  sequence: number
  tool: string
  startedAt: string
  finishedAt: string
  input: Record<string, unknown>
  output: Record<string, unknown>
  businessIds: Record<string, unknown>
  txId?: string
}

export interface RunTracePage {
  runId: string
  items: Trace[]
}

// 契约 A4：TaskInput / Task。金额单位为分；FASTEST_DELIVERY 用于历史申请。
// 主管与绑定 agent 由采购服务按会话确定，TaskInput 不包含身份字段。
export type TaskPreference = 'FASTEST_DELIVERY' | 'AI_REVIEW'

export interface TaskInput {
  taskId: string
  grantId: string
  requirementText: string
  productId: string
  quantity: number
  budgetLimit: number
  maxDeliveryDays: number
  minWarrantyMonths: number
  specification?: string
  priorities?: string
  preference: TaskPreference
}

export interface Task extends TaskInput {
  schemaVersion: 1
  createdAt: string
}

// 契约 A4 / B2.3：PlanSnapshot 不含 description；Plan 由 PlanInput + 状态与创建时间组成。
export interface PlanSnapshot {
  schemaVersion: 1
  taskId: string
  grantId: string
  quoteId: string
  quoteVersion: string
  supplierId: string
  productId: string
  quantity: number
  unitPrice: number
  amount: number
  deliveryDays: number
  warrantyMonths: number
}

export interface QuoteRef {
  quoteId: string
  quoteVersion: string
}

export type PlanStatus = 'PendingApproval' | 'Approved'

export interface Plan {
  planId: string
  planSnapshot: PlanSnapshot
  planHash: string
  rationale: string
  quoteRefs: QuoteRef[]
  schemaVersion: 1
  status: PlanStatus
  createdAt: string
  approvalId?: string
  permitId?: string
  operationId?: string
}

export interface GrantInput {
  grantId: string
  taskId: string
  agentIdentity: string
  allowedSuppliers: string[]
  allowedActions: ['CREATE_ORDER']
  budgetLimit: number
  policyVersion: 'v1'
}

export interface Grant extends GrantInput {
  schemaVersion: 1
  principalId: string
  budgetUsed: number
  status: 'Active' | 'Revoked'
  createTxId: string
  lastTxId?: string
}

export interface Approval {
  schemaVersion: 1
  approvalId: string
  grantId: string
  planSnapshot: PlanSnapshot
  planHash: string
  supplierId: string
  amount: number
  approverIdentity: string
  permitId: string
  status: 'Approved'
  createTxId: string
  lastTxId?: string
}

export interface Permit {
  schemaVersion: 1
  permitId: string
  approvalId: string
  grantId: string
  planHash: string
  supplierId: string
  amount: number
  action: 'CREATE_ORDER'
  agentIdentity: string
  executionId: string
  status: 'Active' | 'Consumed' | 'Revoked'
  createTxId: string
  lastTxId?: string
}

export interface Execution {
  schemaVersion: 1
  executionId: string
  orderId: string
  requestId: string
  callerIdentity: string
  payloadHash: string
  permitId: string
  grantId: string
  approvalId: string
  planHash: string
  consumeTxId: string
  createTxId: string
  lastTxId?: string
}

export interface ExecutionResult {
  execution: Execution
  order: Order
}

export type ApiMode = 'mock' | 'real'

export interface ApiErrorBody {
  code: string
  message: string
  retryable: boolean
}

export interface TransactionInfo {
  txId?: string
  status: string
  validationCode?: string
}

export interface RecoveryInfo {
  operationId: string
  requestId?: string
}

export interface ApiSuccess<T> {
  ok: true
  data: T
  operationId?: string
  transaction?: TransactionInfo
  replayed?: boolean
  originalTxId?: string
  meta?: { mode: ApiMode }
}

export interface ApiFailure {
  ok: false
  error: ApiErrorBody
  operationId?: string
  transaction?: TransactionInfo
  recovery?: RecoveryInfo
  meta?: { mode: ApiMode }
}

/** 契约 A2：Operation 用于按原操作号查询待查写入的结果，UNKNOWN 不得自动重新发送。 */
export type OperationStatus = 'PENDING' | 'VALID' | 'INVALID' | 'UNKNOWN'

export interface Operation {
  operationId: string
  status: OperationStatus
  createdAt: string
  updatedAt: string
  txId?: string
  validationCode?: string
  resourceType?: 'Grant' | 'Approval' | 'Permit' | 'Execution' | 'Order' | 'Evidence'
  resourceId?: string
  requestId?: string
  error?: ApiErrorBody
}

export type ApiResponse<T> = ApiSuccess<T> | ApiFailure

/** 请求失败或结果待查（202/COMMIT_TIMEOUT）时抛出；pending=true 表示沿用原 ID 查询，不得当作失败重发。 */
export class ApiError extends Error {
  readonly code: string
  readonly httpStatus: number
  readonly retryable: boolean
  readonly pending: boolean
  readonly operationId?: string
  readonly transaction?: TransactionInfo
  readonly recovery?: RecoveryInfo

  constructor(opts: {
    code: string
    message: string
    httpStatus: number
    retryable?: boolean
    pending?: boolean
    operationId?: string
    transaction?: TransactionInfo
    recovery?: RecoveryInfo
  }) {
    super(opts.message)
    this.name = 'ApiError'
    this.code = opts.code
    this.httpStatus = opts.httpStatus
    this.retryable = opts.retryable ?? false
    this.pending = opts.pending ?? false
    this.operationId = opts.operationId
    this.transaction = opts.transaction
    this.recovery = opts.recovery
  }
}

/** 契约 A2：业务 ID 为 1—96 字符 ASCII 字母数字、下划线、短横线。 */
export const BUSINESS_ID_RE = /^[A-Za-z0-9_-]{1,96}$/

// 契约 A5 / B3：Order 与供应商端核验来源。金额单位为分，字段名不得自行增删。
export type OrderStatus = 'PendingSupplier' | 'Confirmed'

/** 契约 A5：订单业务状态只有 PendingSupplier / Confirmed 两种取值。 */
export function isOrderStatus(value: unknown): value is OrderStatus {
  return value === 'PendingSupplier' || value === 'Confirmed'
}

export interface SupplierConfirmation {
  confirmationId: string
  supplierIdentity: string
  confirmTxId: string
}

export interface Order {
  schemaVersion: 1
  orderId: string
  executionId: string
  permitId: string
  supplierId: string
  planSnapshot: PlanSnapshot
  planHash: string
  amount: number
  status: OrderStatus
  supplierConfirmation: SupplierConfirmation | null
  createTxId: string
  lastTxId?: string
}

/** 契约 A5：GET /orders/:orderId 的核验来源，证明本次查询来自 OrgS。 */
export interface OrderVerification {
  sourceOrg: 'OrgS'
  peerAlias: string
  checkedAt: string
}

export interface SupplierOrderView {
  order: Order
  verification: OrderVerification
}

// 契约 A6：审计侧只读视图。关联对象缺失时为 null，缺失名单写入 missing。
export interface AuditSource {
  org: 'OrgA'
  peerAlias: string
  checkedAt: string
}

export interface HistoryItem {
  txId: string
  isDelete: boolean
  value: Record<string, unknown> | null
}

export interface HistoryGroup {
  type: string
  id: string
  items: HistoryItem[]
}

export interface AuditOrder {
  proofs?: Array<{txId:string; method:string; validation:string; endorsers:string[]; proposedAt:string|null}>
  grant: Record<string, unknown> | null
  approval: Record<string, unknown> | null
  permit: Record<string, unknown> | null
  execution: Record<string, unknown> | null
  order: Record<string, unknown>
  history: HistoryGroup[]
  missing: string[]
  source: AuditSource
}

export type EvidenceKind = 'QUOTE_SNAPSHOT' | 'AGENT_TRACE' | 'EXECUTION_LOG'

/** 契约 A6：REGISTERED 只证明已登记摘要，不代表已比较文件。 */
export interface EvidenceCheck {
  kind: EvidenceKind
  evidenceId?: string
  expectedHash?: string
  registrantIdentity?: string
  createTxId?: string
  result: 'REGISTERED' | 'MISSING'
  reason?: string
}

export interface AuditEvidenceList {
  orderId: string
  items: EvidenceCheck[]
  source: AuditSource
}

export interface EvidenceVerifyResult {
  evidenceId: string
  expectedHash?: string
  actualHash?: string
  result: 'MATCH' | 'MISMATCH' | 'MISSING'
  reason?: string
}
