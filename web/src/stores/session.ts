// 主管会话本地记录：区分“未确认的启动尝试”与“最近确认的 Run”。
// 结果待查 / 响应丢失时按未确认尝试的原 ID 恢复；被拒绝（400）的尝试不覆盖已确认记录。

import { reactive } from 'vue'

const STORAGE_KEY = 'chainpermit.supervisor.session.v1'

export interface SavedIds {
  runId: string
  taskId: string
}

interface StoredSession {
  attempt: SavedIds | null
  confirmed: SavedIds | null
}

function valid(ids?: SavedIds | null): SavedIds | null {
  return ids && ids.runId && ids.taskId ? ids : null
}

function load(): StoredSession {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return { attempt: null, confirmed: null }
    const parsed = JSON.parse(raw) as Partial<StoredSession> & Partial<SavedIds>
    // 兼容旧格式 {runId, taskId}：视为已确认记录，不影响新建 Run。
    if (parsed.runId && parsed.taskId) {
      return { attempt: null, confirmed: { runId: parsed.runId, taskId: parsed.taskId } }
    }
    return { attempt: valid(parsed.attempt), confirmed: valid(parsed.confirmed) }
  } catch {
    return { attempt: null, confirmed: null }
  }
}

export const session = reactive<StoredSession>(load())

function persist() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ attempt: session.attempt, confirmed: session.confirmed }))
}

/** 发送启动请求前调用：先持久化原编号与原参数（契约 A3）。 */
export function saveAttempt(ids: SavedIds) {
  session.attempt = { ...ids }
  persist()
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

/** 明确拒绝（400 / 409 IDEMPOTENCY_CONFLICT）或确定未发送（503，契约：未提交到链上）
 * 时调用：均未绑定成功结果，丢弃尝试、保留已确认记录。结果未知（202 / 网络错误）不清除。 */
export function discardAttempt() {
  session.attempt = null
  persist()
}

/** 按原 ID GET 得到 404：服务端不存在该 Run（启动未生效），仅当该 runId 属于
 * 未确认尝试时丢弃尝试；已确认记录的 404 不清除历史。 */
export function discardAttemptIfRunId(runId: string) {
  if (session.attempt?.runId === runId) discardAttempt()
}

/** 恢复查询用的 ID：未确认的启动尝试优先（结果待查 / 响应丢失时按原 ID 查）。 */
export function restoreIds(): SavedIds | null {
  return session.attempt ?? session.confirmed
}

/** 未确认尝试：重试时须复用原 runId / taskId，不得生成新编号或更换参数。 */
export function isUnconfirmedAttempt(): boolean {
  return !!session.attempt
}

export function clearSession() {
  localStorage.removeItem(STORAGE_KEY)
  session.attempt = null
  session.confirmed = null
}
