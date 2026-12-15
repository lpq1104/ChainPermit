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
