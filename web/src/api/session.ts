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

export async function sessionFetch(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  if (account) headers.set('X-ChainPermit-Session', account.browserId)
  const result = await fetch(path, { ...init, headers, cache: 'no-store' })
  if (result.status === 401 && account && path !== '/auth/me') location.reload()
  return result
}

export async function loadAccount(): Promise<Account | null> {
  if (USE_MOCK) return null
  for (const key of contextKeys) localStorage.removeItem(key)
  window.addEventListener('storage', (event) => {
    if (event.key === sessionEvent && !changingSession) location.reload()
  })
  const result = await sessionFetch('/auth/me')
  if (result.status === 401) return null
  if (!result.ok) throw new Error('暂时无法连接登录服务')
  const current: Account = (await result.json()).data
  account = current
  const saved = await sessionFetch('/auth/context')
  if (!saved.ok) throw new Error('暂时无法读取账号记录')
  context = (await saved.json()).data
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
      account = null
      context = {}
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
  pending = pending.catch(() => {}).then(async () => {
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
