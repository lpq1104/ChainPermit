// 主管会话的本地恢复记录：保存当前 runId / taskId，页面刷新后按原 ID 恢复查询。
// 结果待查时沿用原请求编号及原参数，不产生新的启动请求。

import { reactive } from 'vue'

const STORAGE_KEY = 'chainpermit.supervisor.session.v1'

export interface SavedSession {
  runId: string
  taskId: string
}

function load(): SavedSession | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as SavedSession
    return parsed.runId && parsed.taskId ? parsed : null
  } catch {
    return null
  }
}

export const session = reactive<{ saved: SavedSession | null }>({ saved: load() })

export function saveSession(saved: SavedSession) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(saved))
  session.saved = saved
}

export function clearSession() {
  localStorage.removeItem(STORAGE_KEY)
  session.saved = null
}
