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

interface StoredSession {
  attempt: SavedIds | null
  confirmed: SavedIds | null
  taskId: string | null
  planId: string | null
}

function valid(ids?: SavedIds | null): SavedIds | null {
  return ids && ids.runId && ids.taskId ? ids : null
}

function businessId(value: unknown): string | null {
  return typeof value === 'string' && BUSINESS_ID.test(value) ? value : null
}

function load(): StoredSession {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return { attempt: null, confirmed: null, taskId: null, planId: null }
    const parsed = JSON.parse(raw) as Partial<StoredSession> & Partial<SavedIds> & { attemptOperationId?: unknown }
    // 兼容旧格式 {runId, taskId}：视为已确认记录，不影响新建 Run。
    if (parsed.runId && parsed.taskId) {
      return {
        attempt: null,
        confirmed: { runId: parsed.runId, taskId: parsed.taskId },
        taskId: null,
        planId: null,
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
    }
  } catch {
    return { attempt: null, confirmed: null, taskId: null, planId: null }
  }
}

export const session = reactive<StoredSession>(load())

function persist() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify({
    attempt: session.attempt,
    confirmed: session.confirmed,
    taskId: session.taskId,
    planId: session.planId,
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

export function clearSession() {
  localStorage.removeItem(STORAGE_KEY)
  session.attempt = null
  session.confirmed = null
  session.taskId = null
  session.planId = null
}
