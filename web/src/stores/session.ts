import { readContext, writeContext } from '../api/session'
// 主管会话本地记录：区分“未确认的启动尝试”与“最近确认的 Run”，
// 并保存最近创建/查询的 Task 与 Plan，刷新后按原业务 ID 恢复查询。
// 结果待查 / 响应丢失时按未确认尝试的原 ID 恢复；被拒绝（400）的尝试不覆盖已确认记录。

import { reactive } from 'vue'

const STORAGE_KEY = 'chainpermit.supervisor.session.v1'
const BUSINESS_ID = /^[A-Za-z0-9_-]{1,96}$/

export interface SavedIds {
  runId: string
  taskId: string
  /** 202 / COMMIT_TIMEOUT 返回的原链上操作号：同一尝试重试时沿用，确认或丢弃后随尝试一起清除。 */
  operationId?: string
}

/** 主管采购写操作（Grant / Approval / Permit / 撤销）的待查记录：保留原操作号、业务编号与原参数。 */
export type PendingWriteKind = 'grant' | 'approval' | 'permit' | 'grant_revoke' | 'permit_revoke'

export interface PendingWrite {
  kind: PendingWriteKind
  /** Grant/Approval：业务编号；Permit 发证：所属 approvalId；grant_revoke：grantId；permit_revoke：permitId */
  key: string
  params: Record<string, unknown>
  operationId?: string
  /** Operation 返回的 resourceId：Grant/Approval 为业务编号，Permit 为 permitId；用于回读交叉核对。 */
  resourceId?: string
  /** pending=结果待查；invalid=已确认 INVALID，回读业务对象后才允许人工同参重试 */
  status: 'pending' | 'invalid'
  validationCode?: string
  txId?: string
  /** INVALID 后是否已完成业务对象回读（200 或 404） */
  readbackOk?: boolean
  /** 撤销 INVALID 回读未查到或对象已不可撤销（Revoked/Consumed）时为 false：不再开放重试，只可放弃本次尝试。 */
  retryAllowed?: boolean
}

interface StoredSession {
  attempt: SavedIds | null
  confirmed: SavedIds | null
  taskId: string | null
  planId: string | null
  grantId: string | null
  approvalId: string | null
  executionId: string | null
  orderId: string | null
  write: PendingWrite | null
}

function validWrite(raw: unknown): PendingWrite | null {
  if (!raw || typeof raw !== 'object') return null
  const w = raw as Partial<PendingWrite>
  if (w.kind !== 'grant' && w.kind !== 'approval' && w.kind !== 'permit'
    && w.kind !== 'grant_revoke' && w.kind !== 'permit_revoke') return null
  const key = businessId(w.key)
  if (!key || !w.params || typeof w.params !== 'object') return null
  if (w.status !== 'pending' && w.status !== 'invalid') return null
  return {
    kind: w.kind,
    key,
    params: w.params as Record<string, unknown>,
    ...(businessId(w.operationId) ? { operationId: businessId(w.operationId)! } : {}),
    ...(businessId(w.resourceId) ? { resourceId: businessId(w.resourceId)! } : {}),
    status: w.status,
    ...(typeof w.validationCode === 'string' && w.validationCode ? { validationCode: w.validationCode } : {}),
    ...(typeof w.txId === 'string' && w.txId ? { txId: w.txId } : {}),
    ...(w.readbackOk === true ? { readbackOk: true } : {}),
    ...(w.retryAllowed === false ? { retryAllowed: false } : {}),
  }
}

function valid(ids?: SavedIds | null): SavedIds | null {
  return ids && ids.runId && ids.taskId ? ids : null
}

function businessId(value: unknown): string | null {
  return typeof value === 'string' && BUSINESS_ID.test(value) ? value : null
}

const EMPTY_SESSION = (): StoredSession => ({
  attempt: null, confirmed: null, taskId: null, planId: null,
  grantId: null, approvalId: null, executionId: null, orderId: null, write: null,
})

function load(): StoredSession {
  try {
    const raw = readContext(STORAGE_KEY)
    if (!raw) return EMPTY_SESSION()
    const parsed = JSON.parse(raw) as Partial<StoredSession> & Partial<SavedIds> & { attemptOperationId?: unknown }
    // 兼容旧格式 {runId, taskId}：视为已确认记录，不影响新建 Run。
    if (parsed.runId && parsed.taskId) {
      return {
        ...EMPTY_SESSION(),
        confirmed: { runId: parsed.runId, taskId: parsed.taskId },
      }
    }
    const attempt = valid(parsed.attempt)
    // 兼容上一版把操作号单独存放的格式：并入尝试，避免刷新后丢失原 operationId。
    // 非法操作号直接丢弃，恢复仍只依赖 runId / taskId。
    const attemptOperationId = businessId(parsed.attempt?.operationId ?? parsed.attemptOperationId)
    const restoredAttempt = attempt
      ? (attemptOperationId ? { runId: attempt.runId, taskId: attempt.taskId, operationId: attemptOperationId } : { runId: attempt.runId, taskId: attempt.taskId })
      : null
    return {
      attempt: restoredAttempt,
      confirmed: valid(parsed.confirmed),
      taskId: businessId(parsed.taskId),
      planId: businessId(parsed.planId),
      grantId: businessId(parsed.grantId),
      approvalId: businessId(parsed.approvalId),
      executionId: businessId(parsed.executionId),
      orderId: businessId(parsed.orderId),
      write: validWrite(parsed.write),
    }
  } catch {
    return EMPTY_SESSION()
  }
}

export const session = reactive<StoredSession>(load())

export function restoreAccountContext() { Object.assign(session, load()) }

function persist() {
  writeContext(STORAGE_KEY, JSON.stringify({
    attempt: session.attempt,
    confirmed: session.confirmed,
    taskId: session.taskId,
    planId: session.planId,
    grantId: session.grantId,
    approvalId: session.approvalId,
    executionId: session.executionId,
    orderId: session.orderId,
    write: session.write,
  }))
}

/** 发送启动请求前调用：先持久化原编号与原参数（契约 A3）。
 *  同一 runId+taskId 的重试沿用原操作号；换号或换任务视为新尝试，操作号清空。 */
export function saveAttempt(ids: SavedIds) {
  const prev = session.attempt
  const sameAttempt = !!prev && prev.runId === ids.runId && prev.taskId === ids.taskId
  session.attempt = sameAttempt && prev.operationId ? { ...ids, operationId: prev.operationId } : { ...ids }
  persist()
}

/** 收到 202 / COMMIT_TIMEOUT 时调用：把原 operationId 记在该次尝试上，刷新或同参数重试后仍可显示。
 *  只做展示追溯，不用主管会话代查 agent 专属 Operation。
 *  返回 false 表示服务对同一待查操作返回了不同编号：保留首次记录，由调用方提示异常。 */
export function recordAttemptOperation(runId: string, operationId?: string): boolean {
  const id = businessId(operationId)
  if (!session.attempt || session.attempt.runId !== runId || !id) return true
  if (session.attempt.operationId) return session.attempt.operationId === id
  session.attempt.operationId = id
  persist()
  return true
}

/** 启动成功、或按原 ID GET 到该 Run 后调用：runId+taskId 同时匹配才算确认。
 * 匹配则更新已确认记录并清除未确认尝试；runId 相同但 taskId 不同说明该编号
 * 已被其他输入占用，丢弃尝试、不动已确认记录。不依赖临时待查横幅。 */
export function confirmRun(runId: string, taskId: string) {
  const a = session.attempt
  if (!a || a.runId !== runId) return
  if (a.taskId === taskId) session.confirmed = { runId, taskId }
  session.attempt = null
  persist()
}

/** 明确拒绝时丢弃尝试（含原操作号），保留已确认记录。 */
export function discardAttempt() {
  session.attempt = null
  persist()
}

/** 恢复查询用的 ID：未确认的启动尝试优先（结果待查 / 响应丢失时按原 ID 查）。 */
export function restoreIds(): SavedIds | null {
  return session.attempt ?? session.confirmed
}

/** 未确认尝试：重试时须复用原 runId / taskId，不得生成新编号或更换参数。 */
export function isUnconfirmedAttempt(): boolean {
  return !!session.attempt
}

/** Task 创建或查询成功后保存；刷新时按该 taskId 重新 GET。 */
export function saveTask(taskId: string) {
  session.taskId = taskId
  persist()
}

/** Plan 查询成功后保存；刷新时按该 planId 重新 GET。 */
export function savePlan(planId: string) {
  session.planId = planId
  persist()
}

export function saveGrant(grantId: string) {
  session.grantId = grantId
  persist()
}

export function saveApproval(approvalId: string) {
  session.approvalId = approvalId
  persist()
}

export function saveExecution(executionId: string) {
  session.executionId = executionId
  persist()
}

export function saveOrder(orderId: string) {
  session.orderId = orderId
  persist()
}

/** 采购写操作发送前先落盘原业务编号与原参数；结果待查/INVALID 时保留。 */
export function setPendingWrite(write: PendingWrite) {
  session.write = write
  persist()
}

export function updatePendingWrite(patch: Partial<PendingWrite>) {
  if (!session.write) return
  session.write = { ...session.write, ...patch }
  persist()
}

export function clearPendingWrite() {
  session.write = null
  persist()
}

export function clearSession() {
  writeContext(STORAGE_KEY, null)
  session.attempt = null
  session.confirmed = null
  session.taskId = null
  session.planId = null
  session.grantId = null
  session.approvalId = null
  session.executionId = null
  session.orderId = null
  session.write = null
}
