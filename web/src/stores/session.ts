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

/** 启动成功或按原 ID 查询到该 Run 后调用：尝试转为已确认记录。 */
export function confirmAttempt() {
  if (session.attempt) session.confirmed = { ...session.attempt }
  persist()
}

/** 启动被拒绝（400，未绑定任何编号）时调用：丢弃尝试，保留已确认记录。 */
export function discardAttempt() {
  session.attempt = null
  persist()
}

/** 恢复查询用的 ID：未确认的启动尝试优先（结果待查 / 响应丢失时按原 ID 查）。 */
export function restoreIds(): SavedIds | null {
  return session.attempt ?? session.confirmed
}

/** 未确认尝试：重试时须复用原 runId，不得生成新编号。 */
export function isUnconfirmedAttempt(): boolean {
  const a = session.attempt
  const c = session.confirmed
  return !!a && (!c || a.runId !== c.runId || a.taskId !== c.taskId)
}

export function clearSession() {
  localStorage.removeItem(STORAGE_KEY)
  session.attempt = null
  session.confirmed = null
}
