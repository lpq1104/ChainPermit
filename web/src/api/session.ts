import { USE_MOCK } from './config'

export interface Account {
  id: string
  username: string
  role: 'supervisor' | 'supplier' | 'auditor'
  organization: 'OrgP' | 'OrgS' | 'OrgA'
  browserId: string
}

const sessionEvent = 'chainpermit.session.changed'
const contextKeys = [
  'chainpermit.supervisor.session.v1',
  'chainpermit.supplier.session.v1',
  'chainpermit.audit.session.v1',
]
let account: Account | null = null
let context: Record<string, string> = {}
let pending: Promise<void> = Promise.resolve()
let changingSession = false
/** 登录态代际：退出、换号、跨标签页会话变更时递增。旧页面以旧代际发出的请求晚到后不得再写页面数据或账号记录。 */
let epoch = 0
/** 页面代际：仅表示当前页面已卸载。与登录态代际分开：同账号切页（旧组件卸载）不得使新页面的账号记录写入被跳过。 */
let pageEpoch = 0

export function sessionEpoch() {
  return epoch
}

export function sessionPageEpoch() {
  return pageEpoch
}

/** 页面离开时调用：使已卸载页面的在途响应过期（不再更新旧页面），不影响当前登录账号的记录写入。 */
export function invalidateSession() {
  pageEpoch++
}

/** 本页已卸载或登录态已变化时，旧页面的晚到响应不得落地。 */
export function sessionStale(epochAtStart: number, pageAtStart: number) {
  return epochAtStart !== epoch || pageAtStart !== pageEpoch
}

export async function sessionFetch(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  const requestEpoch = epoch
  const requestPage = pageEpoch
  if (account) headers.set('X-ChainPermit-Session', account.browserId)
  const result = await fetch(path, { ...init, headers, cache: 'no-store' })
  const expired = requestEpoch !== epoch || (path.startsWith('/gateway/') && requestPage !== pageEpoch)
  if (result.status === 401 && account && !expired && !changingSession && path !== '/auth/me') location.reload()
  return result
}

export async function loadAccount(): Promise<Account | null> {
  if (USE_MOCK) return null
  for (const key of contextKeys) localStorage.removeItem(key)
  window.addEventListener('storage', (event) => {
    if (event.key === sessionEvent && !changingSession) {
      epoch++
      account = null
      context = {}
      location.reload()
    }
  })
  const result = await sessionFetch('/auth/me')
  if (result.status === 401) return null
  if (!result.ok) throw new Error('暂时无法连接登录服务')
  const current: Account = (await result.json()).data
  account = current
  const saved = await sessionFetch('/auth/context')
  if (!saved.ok) throw new Error('暂时无法读取账号记录')
  const savedContext = (await saved.json()).data
  // 读取账号记录期间若已退出或换号，旧记录不得覆盖当前账号上下文。
  if (account !== current) return null
  context = savedContext
  return current
}

export async function submitAuth(action: 'login' | 'register' | 'logout', input: Record<string, string> = {}) {
  if (changingSession) return
  changingSession = true
  try {
    if (action === 'register') {
      if (!/^[A-Za-z0-9_-]{43}$/.test(input.invitation ?? '')) throw new Error('请粘贴完整的 43 位邀请码')
      if (!/^[A-Za-z0-9_-]{3,48}$/.test(input.username ?? '')) throw new Error('用户名格式不符合要求')
      const length = input.password?.length ?? 0
      if (length < 12 || length > 128) throw new Error('密码长度应为 12–128 位')
    }
    if (action === 'logout') await pending.catch(() => {})
    const result = await sessionFetch(`/auth/${action}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
    })
    if (!result.ok) {
      if (result.status === 403) throw new Error('当前访问地址未获授权，请从 http://localhost:5173 打开')
      if (result.status === 429) throw new Error('操作过于频繁，请稍后重试')
      if (action === 'login' && result.status < 500) throw new Error('用户名或密码错误')
      if (action === 'register' && result.status < 500) throw new Error('注册失败，请核对邀请码、用户名和密码')
      throw new Error('暂时无法连接登录服务')
    }
    if (action !== 'register') {
      // 先递增代际并清空内存会话：旧页面已发出的请求不再带旧 browserId，其晚到响应也不会写回账号记录。
      epoch++
      account = null
      context = {}
      pending = Promise.resolve()
      // 退出时清理本页业务上下文缓存与演示数据（含 mock 记录）：只保留会话变更信号，换号后不残留上一账号数据。
      for (let i = localStorage.length - 1; i >= 0; i -= 1) {
        const key = localStorage.key(i)
        if (key !== null && key !== sessionEvent) localStorage.removeItem(key)
      }
      localStorage.setItem(sessionEvent, crypto.randomUUID())
      location.replace('/')
    }
  } finally {
    changingSession = false
  }
}

export function readContext(key: string): string | null {
  return USE_MOCK ? localStorage.getItem(key) : context[key] ?? null
}

export function writeContext(key: string, value: string | null) {
  if (USE_MOCK) {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
    return
  }
  if (!account) return
  if (value === null) delete context[key]
  else context[key] = value
  const body = JSON.stringify(context)
  const mine = epoch
  const writer = account
  pending = pending.catch(() => {}).then(async () => {
    // 退出或换号后丢弃旧页面的写入：不得把前一账号的业务编号保存到当前会话。
    // 同一账号切页（旧组件卸载）只递增页面代际（pageEpoch）：已排队的写入仍属于当前账号，必须落盘，避免刷新后丢失恢复记录。
    if (mine !== epoch || writer !== account) return
    const saved = await sessionFetch('/auth/context', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body,
    })
    if (!saved.ok) throw new Error('暂时无法保存账号记录')
  })
  void pending.catch(() => {})
}

export function flushContext() {
  return pending
}
