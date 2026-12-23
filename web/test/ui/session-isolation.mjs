// 登录与会话隔离回归：真实网关 + 临时内存账号 + Vite 页面，不连接真实服务、不写账本。
// 三角色各用独立的浏览器进程/配置目录；同一配置内用真实历史返回、页面自身触发的延迟请求与刷新恢复
// 验证退出换号后的隔离。日志只记录检查项，不输出会话绑定值或账号记录原文。
import { launchEdge, makeEval, makeReport, resolveEdge, waitFor } from './cdp.mjs'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { createServer as createVite } from 'vite'
import { createGateway } from '../../../services/gateway/server.mjs'
import { bindings, digest, openStore, secret } from '../../../services/gateway/store.mjs'

const dir = await mkdtemp(join(tmpdir(), 'cp-session-'))
const report = makeReport()
const origin = 'http://127.0.0.1:5192'
const accounts = {
  supervisor: { username: 'sup_iso', password: secret(), invitation: secret() },
  supplier: { username: 'suply_iso', password: secret(), invitation: secret() },
  auditor: { username: 'audit_iso', password: secret(), invitation: secret() },
}
const HOME = {
  supervisor: '发起采购申请', supplier: '已发布报价', auditor: '采购订单',
}
/** 各角色菜单（按界面实际顺序），用于核对独立配置下只看到本角色菜单。 */
const MENUS = {
  supervisor: ['工作台', '采购申请', '待我审批', '订单跟踪'],
  supplier: ['商品报价', '询价大厅', '待确认订单', '已确认订单'],
  auditor: ['订单追溯', '材料核验'],
}
/** 上游 HTTP 替身：记录各角色业务请求；可挂起指定请求模拟页面发出的延迟请求（换号后才返回）。 */
const released = []
/** 记录上游收到的每个请求（含授权头摘要），用于定位网关/服务端的会话拒绝，不记录任何会话绑定值或账号记录。 */
const upstreamLog = []
const seenTokens = new Map()
const tok = (req) => {
  const auth = String(req.headers.authorization || '')
  if (!seenTokens.has(auth)) seenTokens.set(auth, 'auth#' + (seenTokens.size + 1))
  return seenTokens.get(auth)
}
const statusLog = []
const gwLog = []
const logUp = (req, entry) => upstreamLog.push(`${entry} ${tok(req)} ${req.headers.origin ? 'origin=' + String(req.headers.origin) : 'no-origin'}`)
const holdNext = { taskList: false, taskCreate: false, taskCreateStatus: 200, approval: false, taskGet: 0, approvalGet: false, permitGet: false }
const S = { task: null, grant: null, plan: null, approval: null, permit: null, run: null }
// 上游替身返回的任务：只含任务本身（不含 planId）；列表行由页面再查 grant 与 run 得出。
// 每个 GET /api/v1/tasks/:id 都返回同一对象，模拟真实采购服务的只读查询。
const S_TASK = { taskId: 'task_from_previous_account', grantId: 'grant_from_previous_account', productId: 'keyboard', quantity: 1, budgetLimit: 1000, maxDeliveryDays: 3, minWarrantyMonths: 12, specification: 'old', priorities: '', preference: 'AI_REVIEW', status: 'Draft', createdAt: '2026-12-23T00:00:00.000Z', schemaVersion: 1 }
const isoTask = (taskId, grantId, extra = {}) => ({ taskId, grantId, productId: 'keyboard', quantity: 1, budgetLimit: 1000, maxDeliveryDays: 3, minWarrantyMonths: 12, requirementText: '隔离测试键盘', specification: 'iso', priorities: '', preference: 'AI_REVIEW', status: 'Draft', createdAt: '2026-12-23T00:00:00.000Z', schemaVersion: 1, ...extra })
const LIST_TASK = { taskId: 'task_from_previous_account', productId: 'keyboard', quantity: 1, budgetLimit: 1000, maxDeliveryDays: 3, minWarrantyMonths: 12, specification: 'old', priorities: '', preference: 'AI_REVIEW', status: 'Draft', createdAt: '2026-12-23T00:00:00.000Z', grantId: 'grant_from_previous_account', planId: null }
const isoGrant = (taskId, grantId) => ({ schemaVersion: 1, grantId, taskId, agentIdentity: 'orgp-agent-01', allowedSuppliers: ['orgs-supplier-01', 'orgs-supplier-02', 'orgs-supplier-03'], allowedActions: ['CREATE_ORDER'], budgetLimit: 1000, policyVersion: 'v1', principalId: 'orgp-supervisor', budgetUsed: 0, status: 'Active', createTxId: 'tx_grant_iso' })
const isoPlan = (taskId, grantId, approvalId) => ({ schemaVersion: 1, planId: 'plan_iso_001', status: 'PendingApproval', approvalId, taskId, planHash: 'hash_iso_001', rationale: '总价与交期均满足要求。', planSnapshot: { schemaVersion: 1, taskId, grantId, quoteId: 'quote_iso_001', quoteVersion: 'v1', supplierId: 'orgs-supplier-01', productId: 'keyboard', quantity: 1, unitPrice: 800, amount: 800, deliveryDays: 2, warrantyMonths: 24 } })
const isoApproval = (taskId, grantId, approvalId) => ({ schemaVersion: 1, approvalId, grantId, planSnapshot: isoPlan(taskId, grantId, approvalId).planSnapshot, planHash: 'hash_iso_001', supplierId: 'orgs-supplier-01', amount: 800, approverIdentity: 'orgp-supervisor', permitId: 'permit_iso_001', status: 'Approved', createTxId: 'tx_appr_iso' })
const isoPermit = (approvalId, grantId) => ({ schemaVersion: 1, permitId: 'permit_iso_001', approvalId, grantId, planHash: 'hash_iso_001', supplierId: 'orgs-supplier-01', amount: 800, action: 'CREATE_ORDER', agentIdentity: 'orgp-agent-01', executionId: 'exec_iso_001', status: 'Active', createTxId: 'tx_permit_iso' })
let taskListHits = 0
const upstream = createServer(async (req, res) => {
  const path = (req.url || '').split('?')[0]
  const method = req.method || 'GET'
  const auth = String(req.headers.authorization || '')
  res.setHeader('Content-Type', 'application/json')
  res.on('finish', () => statusLog.push(`${req.method} ${path} -> ${res.statusCode}`))
  if (method === 'POST' && path === '/api/v1/tasks') {
    let raw = ''
    for await (const chunk of req) raw += chunk
    logUp(req, 'POST /api/v1/tasks' + (hasSessionHeader(req) ? ' [session]' : ''))
    if (holdNext.taskCreate) {
      holdNext.taskCreate = false
      const status = holdNext.taskCreateStatus
      const body = status === 202
        ? { ok: false, error: { code: 'COMMIT_TIMEOUT', message: 'PENDING' }, operationId: 'op_late_001' }
        : { ok: true, data: { taskId: 'task_late_001', productId: 'keyboard', quantity: 1, budgetLimit: 1000, maxDeliveryDays: 3, minWarrantyMonths: 12, specification: 'late', priorities: '', preference: 'AI_REVIEW', status: 'Draft', createdAt: new Date().toISOString(), grantId: 'grant_late_001' }, meta: { mode: 'real' } }
      released.push(() => { if (!res.writableEnded) res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body)) })
      return
    }
    res.end(JSON.stringify({ ok: true, data: { taskId: 'task_iso_created', productId: 'keyboard', quantity: 1, budgetLimit: 1000, maxDeliveryDays: 3, minWarrantyMonths: 12, specification: 'iso', priorities: '', preference: 'AI_REVIEW', status: 'Draft', createdAt: new Date().toISOString(), grantId: 'grant_iso_created' }, meta: { mode: 'real' } }))
    return
  }
  if (method === 'GET' && path === '/api/v1/tasks') {
    logUp(req, 'GET /api/v1/tasks' + (hasSessionHeader(req) ? ' [session]' : ''))
    taskListHits += 1
    if (holdNext.taskList) {
      holdNext.taskList = false
      released.push(() => { if (!res.writableEnded) res.end(JSON.stringify({ ok: true, data: [LIST_TASK] })) })
      return
    }
    return res.end(JSON.stringify({ ok: true, data: [LIST_TASK], meta: { mode: 'real' } }))
  }
  if (method === 'GET' && path === '/api/v1/orders') {
    logUp(req, 'GET supplier orders' + (hasSessionHeader(req) ? ' [session]' : ''))
    return res.end(JSON.stringify({ ok: true, data: { items: [], source: { org: 'OrgS', checkedAt: new Date().toISOString() } } }))
  }
  if (method === 'GET' && path === '/api/v1/audit/orders') {
    logUp(req, 'GET audit orders' + (hasSessionHeader(req) ? ' [session]' : ''))
    return res.end(JSON.stringify({ ok: true, data: { items: [], source: { org: 'OrgA', checkedAt: new Date().toISOString() } } }))
  }
  if (method === 'GET' && path === '/api/v1/products') {
    logUp(req, 'GET products' + (hasSessionHeader(req) ? ' [session]' : ''))
    return res.end(JSON.stringify({ ok: true, data: { items: [{ productId: 'keyboard', name: '键盘' }] } }))
  }
  if (method === 'GET' && path === '/api/v1/inquiries') {
    logUp(req, 'GET inquiries' + (hasSessionHeader(req) ? ' [session]' : ''))
    return res.end(JSON.stringify({ ok: true, data: { items: [] } }))
  }
  if (method === 'GET' && /^\/api\/v1\/tasks\/[^/]+$/.test(path)) {
    logUp(req, 'GET task' + (hasSessionHeader(req) ? ' [session]' : ''))
    if (holdNext.taskGet) {
      const status = holdNext.taskGet
      holdNext.taskGet = 0
      const body = status === 200
        ? { ok: true, data: { ...S_TASK, specification: 'late_success' } }
        : { ok: false, error: { code: 'COMMIT_TIMEOUT', message: 'PENDING' }, operationId: 'op_task_get_late' }
      released.push(() => res.writeHead(status).end(JSON.stringify(body)))
      return
    }
    return res.end(JSON.stringify({ ok: true, data: S.task ?? S_TASK, meta: { mode: 'real' } }))
  }
  if (method === 'GET' && /^\/api\/v1\/grants\/[^/]+$/.test(path)) {
    logUp(req, 'GET grant' + (hasSessionHeader(req) ? ' [session]' : ''))
    return res.end(JSON.stringify({ ok: true, data: S.grant ?? isoGrant(S.task?.taskId ?? S_TASK.taskId, S.task?.grantId ?? S_TASK.grantId), meta: { mode: 'real' } }))
  }
  if (method === 'POST' && path === '/api/v1/approvals') {
    let raw = ''
    for await (const chunk of req) raw += chunk
    logUp(req, 'POST approvals' + (hasSessionHeader(req) ? ' [session]' : ''))
    if (holdNext.approval) {
      holdNext.approval = false
      released.push(() => { if (!res.writableEnded) res.end(JSON.stringify({ ok: true, data: S.approval, meta: { mode: 'real' } })) })
      return
    }
    return res.end(JSON.stringify({ ok: true, data: S.approval, meta: { mode: 'real' } }))
  }
  if (method === 'GET' && /^\/api\/v1\/approvals\/[^/]+$/.test(path)) {
    logUp(req, 'GET approval' + (hasSessionHeader(req) ? ' [session]' : ''))
    if (holdNext.approvalGet) {
      holdNext.approvalGet = false
      released.push(() => { if (!res.writableEnded) res.end(JSON.stringify({ ok: true, data: S.approval, meta: { mode: 'real' } })) })
      return
    }
    return res.end(JSON.stringify({ ok: true, data: S.approval, meta: { mode: 'real' } }))
  }
  if (method === 'GET' && /^\/api\/v1\/approvals\/[^/]+\/permit$/.test(path)) {
    logUp(req, 'GET permit by approval' + (hasSessionHeader(req) ? ' [session]' : ''))
    if (holdNext.permitGet) {
      holdNext.permitGet = false
      released.push(() => { if (!res.writableEnded) res.end(JSON.stringify({ ok: true, data: S.permit, meta: { mode: 'real' } })) })
      return
    }
    return res.end(JSON.stringify({ ok: true, data: S.permit, meta: { mode: 'real' } }))
  }
  if (method === 'GET' && /^\/api\/v1\/plans\/[^/]+$/.test(path)) {
    logUp(req, 'GET plan' + (hasSessionHeader(req) ? ' [session]' : ''))
    return res.end(JSON.stringify({ ok: true, data: S.plan, meta: { mode: 'real' } }))
  }
  if (method === 'GET' && /^\/api\/v1\/runs\/[^/]+$/.test(path)) {
    logUp(req, 'GET run' + (hasSessionHeader(req) ? ' [session]' : ''))
    return res.end(JSON.stringify({ ok: true, data: S.run, meta: { mode: 'real' } }))
  }
  if (method === 'GET' && /^\/api\/v1\/runs\/[^/]+\/traces$/.test(path)) {
    return res.end(JSON.stringify({ ok: true, data: { runId: S.run?.runId ?? 'run_iso_001', items: [] }, meta: { mode: 'real' } }))
  }
  if (method === 'GET' && /^\/api\/v1\/tasks\/[^/]+\/run$/.test(path)) {
    return res.end(JSON.stringify({ ok: true, data: { run: S.run ?? null }, meta: { mode: 'real' } }))
  }
  res.end(JSON.stringify({ ok: true, data: { items: [] } }))
})

/** 同一浏览器上下文里的第二个标签页：独立 WebSocket，只用于读取/驱动旧标签页。 */
async function openTab(port, match) {
  const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).filter((t) => t.type === 'page')
  const tab = targets.find((t) => t.url.includes(match))
  if (!tab) return null
  const ws = new WebSocket(tab.webSocketDebuggerUrl)
  await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', () => rej(new Error('标签页连接失败')), { once: true }) })
  let seq = 0
  const pending = new Map()
  ws.addEventListener('message', (m) => {
    const msg = JSON.parse(m.data)
    if (msg.id && pending.has(msg.id)) { const done = pending.get(msg.id); pending.delete(msg.id); done(msg.result?.result?.value) }
  })
  const ev = (expression) => new Promise((res) => {
    const id = ++seq
    pending.set(id, res)
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true, userGesture: true } }))
  })
  const settle = () => ev('new Promise((r) => setTimeout(() => requestAnimationFrame(() => r(true)), 300))')
  const body = async () => { await settle(); return ev('document.body.innerText') }
  return { id: tab.id, ev, settle, body, close: () => { try { ws.close() } catch {} } }
}

/** 记录页面自身发出的业务请求（含是否带 X-ChainPermit-Session），用于断言请求来源是页面而不是裸 fetch。 */
const pageRequests = []
const watchRequests = (cdp) => {
  cdp.on('Network.requestWillBeSent', (params) => {
    const url = params.request.url
    if (!url.includes('/gateway/')) return
    const headers = params.request.headers || {}
    pageRequests.push({ url, method: params.request.method, session: Object.keys(headers).some((k) => k.toLowerCase() === 'x-chainpermit-session'), initiator: params.initiator?.type || '' })
  })
}
/** 上游替身按请求头原样判断是否带了会话绑定值：只记布尔，不输出绑定值本身。 */
const hasSessionHeader = (req) => Object.keys(req.headers || {}).some((k) => k.toLowerCase() === 'x-chainpermit-session')

/** 预先检查端口：上一次中断的进程若仍占用调试端口或 Vite 端口，直接报错而不是等到超时。 */
async function portBusy(port) {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port })
    socket.setTimeout(500)
    socket.once('connect', () => { socket.destroy(); resolve(true) })
    socket.once('timeout', () => { socket.destroy(); resolve(false) })
    socket.once('error', () => resolve(false))
  })
}
for (const port of [5192, 9391, 9392, 9393, 9394, 9395]) {
  assert.equal(await portBusy(port), false, `端口 ${port} 已被占用，请先结束上一次残留的测试进程`)
}

const db = openStore(':memory:')
const browsers = []
let vite, gateway
let holdContextWrite = false
let releaseContextWrite

/** 一个浏览器进程 = 一个独立配置目录（userDataDir），彼此不共享 Cookie、localStorage 或缓存。 */
async function openBrowser(name, port) {
  const browser = await launchEdge({ port, userDataDir: join(dir, 'edge-' + name), edgePath: resolveEdge() })
  const { cdp } = browser
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  await cdp.send('Network.enable')
  watchRequests(cdp)
  const ev = makeEval(cdp)
  const wait = (expression, label = expression) => waitFor(() => ev(expression), { timeout: 20000, label })
  const body = () => ev('document.body.innerText')
  const pathname = () => ev('location.pathname')
  const menuItems = () => ev("Array.from(document.querySelectorAll('nav[aria-label=\"业务菜单\"] a')).map((a) => a.innerText.trim())")
  const login = async (role) => {
    // 等待登录表单就绪：ready 后输入框才渲染，此时 /auth/me 已完成，不会在登录请求前被 401 重载打断。
    await wait("document.querySelectorAll('.account-form input').length >= 2", '登录表单')
    await ev(`(() => { const f = document.querySelectorAll('.account-form input'); f[0].value = ${JSON.stringify(accounts[role].username)}; f[1].value = ${JSON.stringify(accounts[role].password)}; for (const el of f) el.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('.account-form').requestSubmit() })()`)
    await wait(`document.body.innerText.includes(${JSON.stringify(HOME[role])})`, role + ' 工作台')
  }
  /** 通过页面自身按钮退出：点击“退出”，等待回到登录表单且不再显示业务菜单。
   *  submitAuth 退出后以 location.replace('/') 重载，新一轮 /auth/me 若在重载前发出会得到 401 并再次重载；这里等待登录表单稳定。 */
  const logout = async () => {
    const clicked = await ev("(() => { const b = [...document.querySelectorAll('button')].find((x) => x.innerText.trim() === '退出'); if (b) b.click(); return !!b })()")
    if (!clicked) return false
    await wait("!!document.querySelector('.account-form input') && !document.querySelector('nav[aria-label=\"业务菜单\"]')", '退出后回到登录页')
    await new Promise((r) => setTimeout(r, 400))
    await wait("document.querySelectorAll('.account-form input').length >= 2 && !document.querySelector('nav[aria-label=\"业务菜单\"]')", '退出后登录页稳定')
    return true
  }
  const close = () => browser.kill()
  return { name, browser, cdp, ev, wait, body, pathname, menuItems, login, logout, close }
}


try {
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const upstreamBase = 'http://127.0.0.1:' + upstream.address().port
  const upstreams = Object.fromEntries(['procurement', 'supplier', 'audit', 'agent'].map((name) => [name, { base: upstreamBase, token: secret() }]))
  gateway = createGateway({ db, origin, upstreams })
  gateway.on('request', (req, res) => { res.on('finish', () => gwLog.push(req.method + ' ' + String(req.url).split('?')[0] + ' -> ' + res.statusCode)) })
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  const proxy = 'http://127.0.0.1:' + gateway.address().port
  // 脚本在 web/ 目录下运行（与 README 的 `node web/test/ui/...` 等价的 cwd），root 用当前目录；
  // 若在仓库根目录直接运行，则回退到 web/。此前固定 'web' 会在 cwd=web 时指向不存在的 web/web，页面全部 404。
  const webRoot = existsSync('package.json') && existsSync('index.html') ? '.' : 'web'
  vite = await createVite({
    root: webRoot, mode: 'v2',
    plugins: [{
      name: 'hold-isolation-context-write',
      configureServer(server) {
        server.middlewares.use((req, _res, next) => {
          if (holdContextWrite && req.method === 'PUT' && req.url === '/auth/context') {
            holdContextWrite = false
            releaseContextWrite = next
          } else next()
        })
      },
    }],
    server: { host: '127.0.0.1', port: 5192, strictPort: true, proxy: { '/auth': proxy, '/gateway': proxy } },
  })
  await vite.listen()
  for (const role of Object.keys(accounts)) {
    const { identity, organization } = bindings[role]
    db.prepare('INSERT INTO invites VALUES (?,?,?,?,?,NULL)').run(digest(accounts[role].invitation), role, identity, organization, Date.now() + 60000)
    const registered = await fetch(proxy + '/auth/register', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: accounts[role].username, password: accounts[role].password, invitation: accounts[role].invitation }),
    })
    assert.equal(registered.status, 201)
  }

  // 1. 未登录进入受限页面：引导登录，不显示业务数据（独立浏览器配置）。
  const anon = await openBrowser('anon', 9391)
  browsers.push(anon)
  for (const path of ['/supervisor', '/supplier', '/audit', '/supplier?view=confirmed']) {
    await anon.cdp.send('Page.navigate', { url: origin + path })
    await anon.wait("!!document.querySelector('.account-form input')", '未登录跳转登录页')
    const text = await anon.body()
    report.check(`未登录访问 ${path} 显示登录表单`, text.includes('登录工作台') && text.includes('使用邀请码注册'))
    report.check(`未登录访问 ${path} 不渲染业务菜单或工作台`, !text.includes('退出') && !text.includes('发起采购申请')
      && !(await anon.ev("!!document.querySelector('nav[aria-label=\"业务菜单\"]')")))
  }
  await anon.close()

  // 2. 三个独立浏览器配置：各自启动独立进程/配置目录，逐个登录核对菜单与工作台。
  const roles = ['supervisor', 'supplier', 'auditor']
  for (let i = 0; i < roles.length; i += 1) {
    const role = roles[i]
    const ctx = await openBrowser(role, 9392 + i)
    browsers.push(ctx)
    const expectedPath = role === 'auditor' ? '/audit' : '/' + role
    await ctx.cdp.send('Page.navigate', { url: origin + expectedPath })
    await ctx.login(role)
    report.check(`${role} 独立配置登录后进入本角色工作台 ${expectedPath}`, (await ctx.pathname()) === expectedPath, await ctx.pathname())
    const items = await ctx.menuItems()
    report.check(`${role} 独立配置菜单仅含本角色 ${MENUS[role].join('/')}`, JSON.stringify(items) === JSON.stringify(MENUS[role]), JSON.stringify(items))
    const text = await ctx.body()
    report.check(`${role} 独立配置工作台首屏与身份可见`, text.includes(HOME[role]) && text.includes(accounts[role].username))
    const workspace = await ctx.ev("document.querySelector('.view-title h1')?.innerText.trim() ?? ''")
    report.check(`${role} 工作台标题为「${MENUS[role][0]}」`, workspace === MENUS[role][0], workspace)
    report.check(`${role} 页面不出现其他角色菜单`, Object.entries(MENUS).filter(([r]) => r !== role).every(([, labels]) => labels.every((label) => !items.includes(label))))
    const otherPath = role === 'supervisor' ? '/audit' : '/supervisor'
    await ctx.cdp.send('Page.navigate', { url: origin + otherPath })
    await ctx.wait(`location.pathname === ${JSON.stringify(expectedPath)}`, role + ' 旧地址回到本角色')
    report.check(`${role} 打开其他角色地址回到本角色`, (await ctx.pathname()) === expectedPath && (await ctx.body()).includes(HOME[role]))
    if (role === 'supervisor') {
      // 独立配置互不影响：主管配置已登录时，另一全新配置仍停在登录页。
      const other = await openBrowser('independent', 9395)
      browsers.push(other)
      await other.cdp.send('Page.navigate', { url: origin + '/supervisor' })
      await other.wait("!!document.querySelector('.account-form input')", '另一配置未登录')
      report.check('主管配置已登录时另一独立配置仍为未登录登录页', !(await other.ev("!!document.querySelector('nav[aria-label=\"业务菜单\"]')")) && (await other.body()).includes('登录工作台'))
      await other.close()
    }
  }

  // 同一配置内后续步骤：沿用主管配置的进程（独立于上面的 supplier/auditor 配置）。
  const ctx = browsers.find((b) => b.name === 'supervisor')
  const { cdp, ev, wait, body, pathname, menuItems, login, logout } = ctx
  const goMenu = async (label, role) => {
    await ev(`(() => { const a = [...document.querySelectorAll('nav[aria-label="业务菜单"] a')].find((x) => x.innerText.trim() === ${JSON.stringify(label)}); if (a) a.click(); return !!a })()`)
    await wait(`document.querySelector('.crumb')?.innerText.includes(${JSON.stringify(label)})`, role + ' 切到 ' + label)
  }
  const contextOf = () => ev("(async () => { const me = (await (await fetch('/auth/me')).json()).data; const r = await fetch('/auth/context', { headers: { 'X-ChainPermit-Session': me.browserId } }); return (await r.json()).data })()")
  const contextRows = () => db.prepare('SELECT a.username AS username, c.value AS value FROM context c JOIN accounts a ON a.id = c.account_id').all()
  const step = (n, label) => console.log(`STEP ${n} | ${label}`)
  /** 自 from 起（默认全部）页面自身发出的业务请求，只记录路径、方法与是否携带会话头，不记录会话绑定值。 */
  const seen = (from = 0) => pageRequests.slice(from).map((r) => `${r.method} ${r.url.split('/gateway/')[1]?.replace(/^[^/]+/, '') ?? r.url}${r.session ? ' [session]' : ''}`)
  const before = () => pageRequests.length
  // 页面自身动作的公共辅助：只点击真实界面元素，不直接调用接口。
  const refreshButton = async (label, role) => {
    const ok = await ev(`(() => { const b = [...document.querySelectorAll('.view-title .refresh')].find((x) => x.innerText.includes(${JSON.stringify(label)})); if (b) b.click(); return !!b })()`)
    report.check(`${role} 页面刷新按钮「${label}」可用`, ok)
  }
  const fieldInput = (label, value) => `(() => { const set = (el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })) }; const label = [...document.querySelectorAll('main label')].find((l) => l.innerText.trim().startsWith(${JSON.stringify(label)})); const el = label?.querySelector('input, textarea'); if (!el) return false; set(el, ${JSON.stringify(value)}); return true })()`
  // 3. 同一配置：主管登录 → 工作台列表（页面自身发起 GET /api/v1/tasks，由上游挂起并返回一条主管自己的申请）
  //    → 点击申请进入详情（页面 saveTask 写入账号记录）→ 退出 → 供应商登录。
  step(3, '同配置主管→供应商')
  holdNext.taskList = true
  await cdp.send('Page.navigate', { url: origin + '/supervisor' })
  await waitFor(() => released.length > 0, { label: '工作台页面自身发起的列表请求已挂起' })
  report.check('工作台页面自身发起了被挂起的列表请求', pageRequests.some((r) => r.method === 'GET' && r.url.includes('/gateway/procurement/api/v1/tasks') && r.session))
  await ev("localStorage.setItem('chainpermit.leak_canary', 'supervisor_secret')")
  for (const release of released.splice(0)) release()
  await wait("!!document.querySelector('.record .open-record')", '工作台申请列表已显示')
  await ev("(() => { document.querySelector('.record .open-record').click(); return true })()")
  await wait("!!document.querySelector('.wizard')", '申请详情已打开')
  await new Promise((r) => setTimeout(r, 800))
  const ownContext = JSON.stringify(await contextOf())
  report.check('主管打开申请后账号记录已保存（同账号切页不使写入被跳过）', ownContext.includes('chainpermit.supervisor.session.v1'), 'len=' + ownContext.length)
  const history = await cdp.send('Page.getNavigationHistory')
  const supervisorEntry = history.entries[history.currentIndex]
  await goMenu('采购申请', 'supervisor')
  await logout()
  report.check('退出后回到登录页且无业务菜单', !(await ev("!!document.querySelector('nav[aria-label=\"业务菜单\"]')")))
  report.check('退出后 localStorage 已清理上一账号写入的演示数据键', await ev("localStorage.getItem('chainpermit.leak_canary') === null"))

  await login('supplier')
  const supplierText = await body()
  report.check('换号后供应商工作台不显示主管的采购申请与待查', !supplierText.includes('上次提交的结果仍需核实') && !supplierText.includes('appr_iso_sup'))
  report.check('换号后 localStorage 不残留上一账号的业务上下文缓存', await ev("(() => { const left = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)); return left.every((key) => key === 'chainpermit.session.changed' || !String(localStorage.getItem(key)).includes('appr_iso_sup')) })()"))
  const supplierItems = await menuItems()
  report.check('换号后菜单为供应商菜单', JSON.stringify(supplierItems) === JSON.stringify(MENUS.supplier), JSON.stringify(supplierItems))

  // 4. 真实历史返回：供应商在菜单间切换形成历史栈，再打开主管旧地址（被带回本角色），
  //    最后用浏览器 history.back()/forward() 往返，不得回到主管页面或显示主管数据。
  //    注意：历史栈若保留登录前的主管地址，history.back() 会回到登录页；登录后先在内存中保留供应商历史，
  //    故这里在同一上下文中以真实浏览器历史往返验证。
  await goMenu('待确认订单', 'supplier')
  await wait("location.search.includes('view=pending')", '供应商进入待确认订单')
  await goMenu('询价大厅', 'supplier')
  await wait("location.search.includes('view=inquiries')", '供应商进入询价大厅')
  report.check('历史项确实是换号前打开的主管详情', supervisorEntry.url.includes('/supervisor?') && supervisorEntry.url.includes('detail=1'))
  await cdp.send('Page.navigateToHistoryEntry', { entryId: supervisorEntry.id })
  await wait("location.pathname === '/supplier' && !location.search", '旧历史项被带回供应商工作台')
  const backPath = await pathname()
  const backText = await body()
  report.check('历史返回后仍为供应商工作台且无主管数据', backPath === '/supplier' && backText.includes(accounts.supplier.username) && !backText.includes('发起采购申请') && !backText.includes(S_TASK.taskId) && !backText.includes(accounts.supervisor.username), backPath)

  // 5. 同一浏览器上下文的第二个标签页：主管在两个标签页打开申请页；另一标签页退出并登录供应商后，
  //    旧标签页页面自身发出的请求（由上游挂起、在换号后放行）被网关 401 拒绝，页面重载后不再显示主管数据。
  await logout()
  await login('supervisor')
  await goMenu('采购申请', 'supervisor')
  await cdp.send('Target.createTarget', { url: origin + '/supervisor?view=requests' })
  await waitFor(async () => (await (await fetch('http://127.0.0.1:9392/json/list')).json()).some((t) => t.type === 'page' && t.url.includes('/supervisor?view=requests')), { label: '旧标签页已打开' })
  const oldTab = await openTab(9392, '/supervisor?view=requests')
  report.check('旧标签页已打开主管申请页', !!oldTab)
  if (oldTab) {
    await waitFor(async () => (await oldTab.body()).includes('采购申请'), { label: '旧标签页加载完成' })
    report.check('旧标签页换号前显示主管申请页', (await oldTab.body()).includes('采购申请'))
    // 旧标签页自身点击「刷新」：页面带着它内存中的旧绑定值发起 GET /api/v1/tasks（上游挂起，换号后才放行）。
    holdNext.taskList = true
    const heldBefore = released.length
    await oldTab.ev("(() => { const b = document.querySelector('.view-title .refresh'); b.click(); return !!b })()")
    await waitFor(() => released.length > heldBefore, { label: '旧标签页页面自身发起的请求已挂起' })
    await logout()
    await login('supplier')
    for (const release of released.splice(0)) release()
    await new Promise((r) => setTimeout(r, 2200))
    const oldText = String(await oldTab.body())
    const oldPath = await oldTab.ev('location.pathname')
    report.check('旧标签页自身发出的请求换号后到达网关被拒绝，重载后不再显示前一账号的采购申请与待查', oldPath === '/supplier' && !oldText.includes('发起采购申请') && !oldText.includes('appr_iso_sup') && !oldText.includes('task_from_previous_account'), 'path=' + oldPath)
    await cdp.send('Target.closeTarget', { targetId: oldTab.id }).catch(() => {})
    oldTab.close()
  }

  // 6. 过期请求的成功路径：主管页面自身发起 GET /api/v1/tasks（由上游挂起），随后同配置退出并登录审计员，
  //    放行旧响应。旧页面不得把前一账号的申请写入当前页面或当前账号记录。
  await logout()
  await login('supervisor')
  await goMenu('采购申请', 'supervisor')
  await new Promise((r) => setTimeout(r, 500))
  const auditHitsBefore = upstreamLog.filter((x) => x.startsWith('GET audit orders')).length
  holdNext.taskList = true
  await refreshButton('刷新', '主管申请页')
  await waitFor(() => released.length > 0, { label: '页面发起的旧列表请求已挂起' })
  report.check('主管申请页页面自身发起了被挂起的列表请求', pageRequests.some((r) => r.method === 'GET' && r.url.includes('/gateway/procurement/api/v1/tasks') && r.session))
  await logout()
  await login('auditor')
  await new Promise((r) => setTimeout(r, 2500))
  report.check('审计员页面已渲染本角色订单列表（非主管页面）', (await body()).includes('采购订单') && !(await body()).includes('发起采购申请') && !(await body()).includes('上次提交的结果仍需核实'))
  for (const release of released.splice(0)) release()
  await new Promise((r) => setTimeout(r, 1200))
  const auditText = await body()
  report.check('过期列表请求成功后审计员工作台无上一账号数据', (await pathname()) === '/audit' && auditText.includes(HOME.auditor)
    && !auditText.includes('task_from_previous_account') && !auditText.includes('发起采购申请') && !auditText.includes('上次提交的结果仍需核实'))
  const auditMenu = await menuItems()
  report.check('审计员页面只发起本角色的审计订单请求', upstreamLog.filter((x) => x.startsWith('GET audit orders')).length > auditHitsBefore
    && JSON.stringify(auditMenu) === JSON.stringify(MENUS.auditor) && !auditText.includes('发起采购申请')
    && pageRequests.some((r) => r.url.includes('/gateway/audit/api/v1/audit/orders')),
    JSON.stringify(auditMenu) + ' hits=' + (upstreamLog.filter((x) => x.startsWith('GET audit orders')).length - auditHitsBefore))
  const rowsAfterSuccess = contextRows()
  report.check('网关账号记录按账号隔离：仅主管记录含其上下文', rowsAfterSuccess.some((row) => row.username === accounts.supervisor.username && String(row.value).includes('chainpermit.supervisor.session.v1'))
    && rowsAfterSuccess.every((row) => row.username === accounts.supervisor.username || !String(row.value).includes('chainpermit.supervisor.session.v1')),
    'accounts=' + rowsAfterSuccess.map((r) => r.username).join(','))

  // 7. 过期请求的失败路径：主管页面自身提交新建采购（POST /api/v1/tasks，由上游挂起），
  //    换号为供应商后放行。旧页面的会话已被退出作废，请求到达网关被 401 拒绝（不送达上游）；
  //    旧页面的待查写入不得出现在供应商账号记录，页面仍停留在供应商工作台。
  await logout()
  await login('supervisor')
  await goMenu('采购申请', 'supervisor')
  await ev("(() => { const b = [...document.querySelectorAll('button')].find((x) => x.innerText.trim() === '新建采购'); b.click(); return true })()")
  await wait("!!document.querySelector('main form label') && !!document.querySelector('main form input') && [...document.querySelectorAll('main form label')].some((l) => l.innerText.includes('采购物品'))", '新建采购表单')
  const filledName = await ev(fieldInput('采购物品', '隔离测试键盘'))
  const filledQty = await ev(fieldInput('采购数量', '1'))
  const filledBudget = await ev(fieldInput('总预算', '10.00'))
  const filledDays = await ev(fieldInput('最长交期', '3'))
  const filledWarranty = await ev(fieldInput('最低保修期', '12'))
  report.check('新建采购表单已按真实字段填写', filledName && filledQty && filledBudget && filledDays && filledWarranty, JSON.stringify({ filledName, filledQty, filledBudget, filledDays, filledWarranty }))
  holdNext.taskCreate = true
  holdNext.taskCreateStatus = 202
  const postBefore = upstreamLog.filter((x) => x.startsWith('POST /api/v1/tasks')).length
  const gwPostBefore = gwLog.length
  await ev("(() => { const b = [...document.querySelectorAll('form button.primary')].find((x) => x.innerText.includes('保存需求')); b.click(); return true })()")
  await waitFor(() => released.length > 0, { label: '页面发起的新建采购请求已挂起' })
  report.check('主管页面自身发起了被挂起的保存请求', pageRequests.some((r) => r.method === 'POST' && r.url.includes('/gateway/procurement/api/v1/tasks') && r.session))
  await logout()
  await login('supplier')
  for (const release of released.splice(0)) release()
  await new Promise((r) => setTimeout(r, 1200))
  const rowsAfterFailure = contextRows()
  report.check('旧保存先到达上游一次，上游返回 202 后网关复核会话并拒绝回包',
    upstreamLog.filter((x) => x.startsWith('POST /api/v1/tasks')).length === postBefore + 1
    && statusLog.includes('POST /api/v1/tasks -> 202')
    && gwLog.slice(gwPostBefore).includes('POST /gateway/procurement/api/v1/tasks -> 401'))
  report.check('过期请求以 202 返回后供应商账号记录不含主管待查', rowsAfterFailure.every((row) => row.username === accounts.supervisor.username || (!String(row.value).includes('op_late_001') && !String(row.value).includes('task_late_001'))),
    'accounts=' + rowsAfterFailure.map((r) => r.username).join(','))
  report.check('供应商页面不显示主管的待查与编号', (await pathname()) === '/supplier' && !(await body()).includes('op_late_001') && !(await body()).includes('上次提交的结果仍需核实'))
  report.check('过期请求以 202 返回后不写入任何其他账号记录', rowsAfterFailure.filter((row) => row.username !== accounts.supervisor.username).every((row) => !String(row.value).includes('task_late_001')))

  step(8, '重新登录主管恢复')
  // 8. 新建采购时页面 clearSession() 已清除旧申请记录（主管账号记录为空属预期）；重新登录后按当前记录恢复：
  //    主管账号记录不含供应商/审计员上下文，供应商账号记录也不含主管的上下文。
  await logout()
  await login('supervisor')
  const ctxRow = () => db.prepare('SELECT value FROM context WHERE account_id = (SELECT id FROM accounts WHERE username = ?)').get(accounts.supervisor.username)?.value ?? ''
  const restored = JSON.stringify(await contextOf())
  report.check('主管重新登录后账号记录已不含被清除的旧申请编号（新建采购已 clearSession）', !restored.includes('task_from_previous_account') && !restored.includes('op_late_001'), 'len=' + restored.length)
  report.check('主管账号记录不含供应商或审计员上下文', !restored.includes('chainpermit.supplier.session.v1') && !restored.includes('chainpermit.audit.session.v1'))
  report.check('新建采购后主管页面不显示上一账号待查横幅', !(await body()).includes('上次提交的结果仍需核实') && !(await body()).includes('op_late_001'))
  await logout()
  await login('supplier')
  const supplierContext = JSON.stringify(await contextOf())
  report.check('供应商账号记录不含主管的上下文', !supplierContext.includes('chainpermit.supervisor.session.v1') && !supplierContext.includes('appr_iso_sup') && !supplierContext.includes('op_late_001'))

  // 9. 刷新页面后仍是当前账号；未登录刷新停在登录页。
  await cdp.send('Page.reload')
  await wait(`document.body.innerText.includes(${JSON.stringify(HOME.supplier)})`, '刷新后保持供应商')
  report.check('刷新后保持当前账号工作台', (await pathname()) === '/supplier')
  await logout()
  await cdp.send('Page.reload')
  await wait("document.querySelectorAll('.account-form input').length >= 2", '未登录刷新停在登录页')
  report.check('未登录刷新停在登录页', !(await ev("!!document.querySelector('nav[aria-label=\"业务菜单\"]')")) && (await body()).includes('登录工作台'))

  // 10. 同账号切页（旧组件卸载）后已排队的恢复记录仍须落盘，刷新后按原编号恢复。
  //     主管在同一浏览器上下文：工作台点开申请（Dashboard 卸载、SupervisorView 挂载），详情恢复请求由上游挂起；
  //     等待期间点菜单「工作台」返回（SupervisorView 卸载），再放行详情响应。此前把组件卸载当作登录态变化，
  //     排队的账号记录写入与晚到响应都被当作旧会话跳过。
  step(10, '同账号切页排队写入')
  await login('supervisor')
  await wait("!!document.querySelector('.record .open-record')", '主管工作台申请列表已显示')
  holdContextWrite = true
  holdNext.taskGet = 200
  await ev("(() => { document.querySelector('.record .open-record').click(); return true })()")
  await waitFor(() => released.length > 0, { label: '详情页页面自身发起的恢复请求已挂起' })
  await waitFor(() => releaseContextWrite, { label: '首条恢复记录写入已挂起，后续写入排队' })
  await goMenu('工作台', 'supervisor')
  await wait("!!document.querySelector('.record .open-record')", '回到工作台列表')
  releaseContextWrite()
  releaseContextWrite = undefined
  await waitFor(() => String(ctxRow()).includes(S_TASK.taskId), { label: '同账号记录已落盘' })
  const queuedRow = await ctxRow()
  report.check('同账号切页后已排队的账号记录写入未被跳过', String(queuedRow).includes('task_from_previous_account'), 'len=' + String(queuedRow).length)
  for (const release of released.splice(0)) release()
  await new Promise((r) => setTimeout(r, 800))
  report.check('同账号切页后晚到响应已发出且未改变当前页面', (await pathname()) === '/supervisor' && (await body()).includes(HOME.supervisor), await pathname())
  await ev("history.back()")
  await wait("location.search.includes('detail=1') && !!document.querySelector('.wizard header.strip')", '历史返回原申请')
  const requestsBeforeReload = pageRequests.length
  await cdp.send('Page.reload')
  await wait("!!document.querySelector('.wizard header.strip')", '刷新后恢复原申请详情')
  report.check('刷新后通过账号记录回读原申请', pageRequests.slice(requestsBeforeReload).some(
    r => r.method === 'GET' && r.url.endsWith('/gateway/procurement/api/v1/tasks/' + S_TASK.taskId) && r.session))
  await logout()

  for (const [stepNumber, status, label] of [[11, 200, '过期成功响应'], [12, 202, '过期失败响应']]) {
    step(stepNumber, label)
    await login('supervisor')
    await wait("!!document.querySelector('.record .open-record')", '主管工作台申请列表已显示')
    await ev("document.querySelector('.record .open-record').click()")
    const refresh = "[...document.querySelectorAll('.wizard header.strip button')].find(b => b.innerText === '刷新进度' && !b.disabled)"
    await wait("!!(" + refresh + ")", '详情查完，刷新进度按钮可用')
    const requestStart = pageRequests.length
    const upstreamStart = statusLog.length
    const gatewayStart = gwLog.length
    const taskPath = '/api/v1/tasks/' + S_TASK.taskId
    holdNext.taskGet = status
    await ev("(" + refresh + ").click()")
    await waitFor(() => released.length === 1, { label: '详情页刷新请求已挂起' })
    report.check(label + '由页面请求封装发出', pageRequests.slice(requestStart).some(
      r => r.method === 'GET' && r.url.endsWith('/gateway/procurement' + taskPath) && r.session))
    await logout()
    await login('supplier')
    const before = JSON.stringify(contextRows())
    for (const release of released.splice(0)) release()
    await waitFor(() => gwLog.slice(gatewayStart).includes('GET /gateway/procurement' + taskPath + ' -> 401'),
      { label: '网关复核已退出的会话' })
    report.check(label + '确实由上游返回 HTTP ' + status, statusLog.slice(upstreamStart).includes('GET ' + taskPath + ' -> ' + status))
    report.check(label + '未改写账号记录', before === JSON.stringify(contextRows()))
    report.check(label + '未改变供应商工作台', (await pathname()) === '/supplier' && (await body()).includes(HOME.supplier)
      && !(await body()).includes(S_TASK.taskId) && !(await body()).includes('op_task_get_late'))
    await logout()
  }

  step(13, '供应商按账号记录查询原操作')
  const orderId = 'order_pending_iso'
  const operationId = 'op_supplier_saved'
  const saved = { 'chainpermit.supplier.session.v1': JSON.stringify({ orderId, pendingConfirm: { orderId, operationId } }) }
  db.prepare('INSERT INTO context SELECT id, ? FROM accounts WHERE username = ? ON CONFLICT(account_id) DO UPDATE SET value = excluded.value')
    .run(JSON.stringify(saved), accounts.supplier.username)
  await login('supplier')
  await goMenu('待确认订单', 'supplier')
  await wait("!!document.querySelector('.banner-pending .btn-link')", '列表读取账号待查记录')
  await ev("document.querySelector('.banner-pending .btn-link').click()")
  await wait("location.search.includes('detail=1')", '打开待查订单详情')
  report.check('从列表进入详情时 URL 不携带操作号', await ev("!new URLSearchParams(location.search).has('operationId')"))
  await cdp.send('Page.navigate', { url: origin + '/supplier?view=pending&detail=1&order=' + orderId + '&operationId=op_wrong_url' })
  await wait("!!document.querySelector('main .banner-pending button:not(:disabled)')", '账号恢复记录已载入')
  const resolveStart = pageRequests.length
  await ev("document.querySelector('main .banner-pending button').click()")
  await waitFor(() => pageRequests.slice(resolveStart).some(r => r.url.endsWith('/operations/' + operationId)),
    { label: '按账号记录的原操作号查询' })
  report.check('待查恢复只查询账号保存的原操作号', pageRequests.slice(resolveStart).every(
    r => r.method === 'GET' && !r.url.includes('op_wrong_url')))
} catch (err) {
  report.check('脚本执行', false, err instanceof Error ? err.message : String(err))
} finally {
  releaseContextWrite?.()
  for (const release of released.splice(0)) release()
  for (const browser of browsers) { try { await browser.close() } catch {} }
  try { gateway?.closeAllConnections(); if (gateway) await new Promise((r) => gateway.close(r)) } catch {}
  try { upstream.closeAllConnections?.(); await new Promise((r) => upstream.close(r)) } catch {}
  try { await vite?.close() } catch {}
  try { db.close() } catch {}
  for (let i = 0; i < 10; i += 1) {
    try { await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 }); break } catch { await new Promise((r) => setTimeout(r, 300)) }
  }
}
const ok = report.summary('登录与会话隔离')
process.exit(ok ? 0 : 1)
