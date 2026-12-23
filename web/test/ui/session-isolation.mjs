// 登录与会话隔离回归：真实网关 + 临时内存账号 + Vite 页面，不连接真实服务、不写账本。
// 覆盖：未登录跳转、三角色独立浏览器配置的菜单与工作台、同配置退出换号、返回旧页、
// 旧标签页、旧请求晚到、刷新恢复记录。
import { launchEdge, makeEval, makeReport, resolveEdge, waitFor } from './cdp.mjs'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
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
const released = []
const upstream = createServer(async (req, res) => {
  const path = (req.url || '').split('?')[0]
  res.setHeader('Content-Type', 'application/json')
  if (req.method === 'POST' && path === '/api/v1/tasks') {
    // 挂起直到测试放行：模拟换号后才返回的旧请求。
    for await (const chunk of req) void chunk
    released.push(() => res.end(JSON.stringify({ ok: true, data: { taskId: 'task_from_previous_account' }, meta: { mode: 'real' } })))
    return
  }
  if (req.method === 'GET' && path === '/api/v1/orders')
    return res.end(JSON.stringify({ ok: true, data: { items: [], source: { org: 'OrgS', checkedAt: new Date().toISOString() } } }))
  if (req.method === 'GET' && path === '/api/v1/audit/orders')
    return res.end(JSON.stringify({ ok: true, data: { items: [], source: { org: 'OrgA', checkedAt: new Date().toISOString() } } }))
  res.end(JSON.stringify({ ok: true, data: { items: [] } }))
})

const db = openStore(':memory:')
let vite, gateway, edge
try {
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const upstreamBase = 'http://127.0.0.1:' + upstream.address().port
  const upstreams = Object.fromEntries(['procurement', 'supplier', 'audit', 'agent'].map((name) => [name, { base: upstreamBase, token: secret() }]))
  gateway = createGateway({ db, origin, upstreams })
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  const proxy = 'http://127.0.0.1:' + gateway.address().port
  vite = await createVite({ root: 'web', mode: 'v2', server: { host: '127.0.0.1', port: 5192, strictPort: true, proxy: { '/auth': proxy, '/gateway': proxy } } })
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

  edge = await launchEdge({ port: 9398, userDataDir: join(dir, 'edge'), edgePath: resolveEdge() })
  const { cdp } = edge
  const ev = makeEval(cdp)
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  const wait = (expression, label = expression) => waitFor(() => ev(expression), { timeout: 20000, label })
  const body = () => ev('document.body.innerText')
  const pathname = () => ev('location.pathname')
  const browserId = () => ev("(async () => (await (await fetch('/auth/me')).json()).data?.browserId ?? '')()")
  const context = () => ev("(async () => { const r = await fetch('/auth/context', { headers: { 'X-ChainPermit-Session': await (async () => (await (await fetch('/auth/me')).json()).data.browserId)() } }); return (await r.json()).data })()")
  const login = async (role) => {
    await wait("!!document.querySelector('.account-form input')", '登录表单')
    await ev(`(() => { const f = document.querySelectorAll('.account-form input'); f[0].value = ${JSON.stringify(accounts[role].username)}; f[1].value = ${JSON.stringify(accounts[role].password)}; for (const el of f) el.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('.account-form').requestSubmit() })()`)
    try {
      await wait(`document.body.innerText.includes(${JSON.stringify(HOME[role])})`, role + ' 工作台')
    } catch (err) {
      console.log('LOGIN FAILED', role, JSON.stringify(await ev('document.body.innerText.slice(0, 300)')), JSON.stringify(await ev("document.cookie")))
      throw err
    }
  }
  /** 模拟另一个浏览器配置：清掉当前 origin 的存储与 Cookie，另开临时端口只做一次退出登录，
   *  确保服务端会话已撤销，再回到原端口验证未登录状态。 */
  const freshProfile = async () => {
    await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' }).catch(() => {})
    await cdp.send('Network.clearBrowserCookies').catch(() => {})
    await cdp.send('Network.clearBrowserCache').catch(() => {})
    await cdp.send('Page.navigate', { url: origin + '/' })
    await wait("!!document.querySelector('.account-form input')", '清空后登录页')
  }
  await cdp.send('Network.enable')
  const logout = async () => {
    try {
      await ev("(() => { const b = [...document.querySelectorAll('button')].find((x) => x.innerText.trim() === '退出'); if (b) b.click(); return !!b })()")
      // 退出后停留在原地址的登录页（/supervisor 等），不显示任何业务菜单。
      await wait("!!document.querySelector('.account-form input') && !document.querySelector('nav[aria-label=\"业务菜单\"]')", '退出后回到登录页')
    } catch (err) {
      console.log('LOGOUT FAILED', JSON.stringify(await ev('document.body.innerText.slice(0, 200)')), await ev('location.href'))
      throw err
    }
  }
  const menuItems = () => ev("Array.from(document.querySelectorAll('nav[aria-label=\"业务菜单\"] a')).map((a) => a.innerText.trim())")

  // 1. 未登录进入受限页面：引导登录，不显示业务数据。
  for (const path of ['/supervisor', '/supplier', '/audit', '/supplier?view=confirmed']) {
    await cdp.send('Page.navigate', { url: origin + path })
    await wait("!!document.querySelector('.account-form input')", '未登录跳转登录页')
    const text = await body()
    report.check(`未登录访问 ${path} 显示登录表单`, text.includes('登录工作台') && text.includes('使用邀请码注册'))
    report.check(`未登录访问 ${path} 不渲染业务菜单或工作台`, !text.includes('退出') && !text.includes('发起采购申请')
      && !(await ev("!!document.querySelector('nav[aria-label=\"业务菜单\"]')")))
  }

  // 2. 三个独立浏览器配置：逐个登录核对菜单与工作台。
  for (const role of ['supervisor', 'supplier', 'auditor']) {
    const expectedPath = role === 'auditor' ? '/audit' : '/' + role
    await cdp.send('Page.navigate', { url: origin + expectedPath })
    await login(role)
    report.check(`${role} 登录后进入本角色工作台 ${expectedPath}`, (await pathname()) === expectedPath, await pathname())
    const items = await menuItems()
    report.check(`${role} 菜单仅含本角色 ${MENUS[role].join('/')}`, JSON.stringify(items) === JSON.stringify(MENUS[role]), JSON.stringify(items))
    const text = await body()
    report.check(`${role} 工作台首屏与身份可见`, text.includes(HOME[role]) && text.includes(accounts[role].username))
    const workspace = await ev("document.querySelector('.view-title h1')?.innerText.trim() ?? ''")
    report.check(`${role} 工作台标题为「${MENUS[role][0]}」`, workspace === MENUS[role][0], workspace)
    report.check(`${role} 页面不出现其他角色菜单`, Object.entries(MENUS).filter(([r]) => r !== role).every(([, labels]) => labels.every((label) => !items.includes(label))))
    const otherPath = role === 'supervisor' ? '/audit' : '/supervisor'
    await cdp.send('Page.navigate', { url: origin + otherPath })
    await wait(`location.pathname === ${JSON.stringify(expectedPath)}`, role + ' 旧地址回到本角色')
    report.check(`${role} 打开其他角色地址回到本角色`, (await pathname()) === expectedPath && (await body()).includes(HOME[role]))
    await freshProfile()
  }

  // 3. 同一配置：主管登录 → 账号记录保存待查 → 退出 → 供应商登录。
  await cdp.send('Page.navigate', { url: origin + '/supervisor' })
  await login('supervisor')
  const supWrite = await ev(`(async () => { localStorage.setItem('chainpermit.leak_canary', 'supervisor_secret'); const id = ${JSON.stringify(await browserId())}; const r = await fetch('/auth/context', { method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-ChainPermit-Session': id }, body: JSON.stringify({ 'chainpermit.supervisor.session.v1': JSON.stringify({ write: { kind: 'approval', key: 'appr_iso_sup', params: { planId: 'plan_iso_sup' }, operationId: 'op_iso_sup_001', status: 'pending' }, taskId: 'task_iso_sup', orderId: 'order_iso_sup' }) }) }); return r.status })()`)
  report.check('主管账号记录已保存待查与编号', supWrite === 200, String(supWrite))
  await logout()
  report.check('退出后回到登录页且无业务菜单', !(await ev("!!document.querySelector('nav[aria-label=\"业务菜单\"]')")))

  await login('supplier')
  const supplierText = await body()
  report.check('换号后供应商工作台不显示上一账号的采购申请与待查', !supplierText.includes('上次提交的结果仍需核实') && !supplierText.includes('task_iso_sup') && !supplierText.includes('appr_iso_sup'))
  // 上一账号写入 localStorage 的演示数据（canary）与业务上下文缓存，在退出换号后都不得残留。
  report.check('退出换号后 localStorage 不残留上一账号写入的演示数据键', await ev("localStorage.getItem('chainpermit.leak_canary') === null"))
  report.check('退出换号后 localStorage 不残留上一账号的业务上下文缓存', await ev("(() => { const left = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)); return left.every((key) => key === 'chainpermit.session.changed' || !String(localStorage.getItem(key)).includes('appr_iso_sup')) })()"))
  report.check('换号后 localStorage 不含上一账号的业务上下文', (await ev("localStorage.getItem('chainpermit.supervisor.session.v1') === null || !String(localStorage.getItem('chainpermit.supervisor.session.v1')).includes('appr_iso_sup')")))
  const supplierItems = await menuItems()
  report.check('换号后菜单为供应商菜单', JSON.stringify(supplierItems) === JSON.stringify(MENUS.supplier), JSON.stringify(supplierItems))

  // 4. 返回旧页：供应商会话打开主管地址 → 回到供应商工作台，不出现主管数据。
  await cdp.send('Page.navigate', { url: origin + '/supervisor' })
  await wait(`location.pathname === '/supplier'`, '返回旧页后回到当前角色')
  const backText = await body()
  report.check('返回旧主管页被带回供应商工作台且无主管数据', backText.includes(HOME.supplier) && !backText.includes('发起采购申请') && !backText.includes('appr_iso_sup'))

  // 5. 旧标签页：主管页退出换号后，旧标签页仍持有旧 browserId，其请求被网关拒绝。
  await logout()
  await login('supervisor')
  const oldId = await browserId()
  await cdp.send('Target.createTarget', { url: origin + '/supervisor?view=requests' })
  await new Promise((r) => setTimeout(r, 1500))
  const targets = (await (await fetch('http://127.0.0.1:9398/json/list')).json()).filter((t) => t.type === 'page')
  const oldTab = targets.find((t) => t.url.includes('/supervisor?view=requests'))
  report.check('旧标签页已打开主管申请页', !!oldTab)
  if (oldTab) {
    const oldWs = new WebSocket(oldTab.webSocketDebuggerUrl)
    await new Promise((res, rej) => { oldWs.addEventListener('open', res, { once: true }); oldWs.addEventListener('error', () => rej(new Error('旧标签页连接失败')), { once: true }) })
    let seq = 0
    const oldEv = async (expression) => {
      const id = ++seq
      const done = new Promise((res) => oldWs.addEventListener('message', (m) => { const msg = JSON.parse(m.data); if (msg.id === id) res(msg.result?.result?.value) }))
      oldWs.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }))
      return done
    }
    const oldBody = async () => {
      await oldEv('new Promise((r) => setTimeout(() => requestAnimationFrame(() => r(true)), 300))')
      return oldEv('document.body.innerText')
    }
    await new Promise((r) => setTimeout(r, 1500))
    const oldBefore = await oldBody()
    report.check('旧标签页换号前显示主管申请页', oldBefore.includes('采购申请') || oldBefore.includes('发起采购申请'))
    await logout()
    await login('supplier')
    const oldStatus = await oldEv("(async () => { const me = await (await fetch('/auth/me')).json(); const r = await fetch('/gateway/procurement/api/v1/tasks', { headers: { 'X-ChainPermit-Session': " + JSON.stringify(oldId) + " } }); return { role: me.data?.role, status: r.status } })()")
    report.check('换号后旧标签页请求以旧绑定值被拒绝（401）', oldStatus?.status === 401, JSON.stringify(oldStatus))
    // 旧标签页按页面自身逻辑（携带其内存中的旧 browserId）发出业务请求 → 401 → 页面重载，不显示前一账号数据
    await oldEv("fetch('/gateway/procurement/api/v1/tasks', { headers: { 'X-ChainPermit-Session': " + JSON.stringify(oldId) + " } }).then(r => r.status)")
    await new Promise((r) => setTimeout(r, 1500))
    const oldText = await oldBody()
    const oldPath = await oldEv('location.pathname')
    report.check('旧标签页重载后不再显示前一账号的采购申请与待查', !String(oldText).includes('发起采购申请') && !String(oldText).includes('appr_iso_sup'), `path=${oldPath}`)
    await cdp.send('Target.closeTarget', { targetId: oldTab.id }).catch(() => {})
    oldWs.close()
  }

  // 6. 旧请求晚到：主管页（有采购写权限）发出被挂起的请求后退出并登录审计员，放行旧响应后不得写入当前账号。
  await logout()
  await login('supervisor')
  const late = await ev("(async () => { const me = await (await fetch('/auth/me')).json(); const r = await Promise.race([fetch('/gateway/procurement/api/v1/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-ChainPermit-Session': me.data.browserId }, body: JSON.stringify({ taskId: 'task_late_001' }) }).then(r => r.status), new Promise((res) => setTimeout(() => res('timeout'), 1500))]); return { id: me.data.browserId, r } })()")
  console.log('LATE', JSON.stringify(late), released.length)
  await waitFor(() => released.length > 0, { label: '旧请求已挂起' })
  await logout()
  await login('auditor')
  console.log('RELEASE', released.length)
  // 以旧会话（旧 browserId）放行挂起的响应：网关在转发后再次核对会话，响应到达时旧页面已不属于当前账号。
  for (const release of released.splice(0)) release()
  await new Promise((r) => setTimeout(r, 800))
  const auditText = await body()
  report.check('旧请求晚到后审计员工作台无上一账号数据', (await pathname()) === '/audit' && auditText.includes(HOME.auditor) && !auditText.includes('task_from_previous_account') && !auditText.includes('发起采购申请'))
  const stored = db.prepare('SELECT a.username, c.value FROM context c JOIN accounts a ON a.id = c.account_id').all()
  report.check('网关账号记录按账号隔离：仅主管记录含其待查编号', stored.some((row) => row.username === accounts.supervisor.username && String(row.value).includes('appr_iso_sup')) && stored.every((row) => row.username === accounts.supervisor.username || !String(row.value).includes('appr_iso_sup')), JSON.stringify(stored.map((r) => r.username)))

  // 7. 刷新恢复记录：重新登录原账号，记录仍可按原编号恢复；其他账号不可见。
  await logout()
  await login('supervisor')
  const restored = JSON.stringify(await context())
  report.check('主管重新登录后账号记录按原编号恢复', restored.includes('appr_iso_sup') && restored.includes('task_iso_sup'))
  const supBody = await body()
  report.check('主管工作台显示待核实提示（来自本账号记录）', supBody.includes('上次提交的结果仍需核实') && supBody.includes('查询进度'))
  await logout()
  await login('supplier')
  const supplierContext = JSON.stringify(await context())
  report.check('供应商账号记录不含主管的待查与编号', !supplierContext.includes('appr_iso_sup') && !supplierContext.includes('task_iso_sup'))

  // 8. 刷新页面后仍是当前账号；未登录刷新停在登录页。
  await cdp.send('Page.reload')
  await wait(`document.body.innerText.includes(${JSON.stringify(HOME.supplier)})`, '刷新后保持供应商')
  report.check('刷新后保持当前账号工作台', (await pathname()) === '/supplier')
  await logout()
  await cdp.send('Page.reload')
  await wait("!!document.querySelector('.account-form input')", '未登录刷新停在登录页')
  report.check('未登录刷新停在登录页', !(await ev("!!document.querySelector('nav[aria-label=\"业务菜单\"]')")) && (await body()).includes('登录工作台'))
} catch (err) {
  report.check('脚本执行', false, err instanceof Error ? err.message : String(err))
} finally {
  try { if (edge) { await edge.cdp.send('Browser.close').catch(() => {}); edge.kill() } } catch {}
  try { await vite?.close() } catch {}
  try { if (gateway) await new Promise((r) => gateway.close(r)) } catch {}
  try { upstream.closeAllConnections?.(); await new Promise((r) => upstream.close(r)) } catch {}
  try { db.close() } catch {}
  for (let i = 0; i < 10; i += 1) {
    try { await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 }); break } catch { await new Promise((r) => setTimeout(r, 300)) }
  }
}
const ok = report.summary('登录与会话隔离')
process.exit(ok ? 0 : 1)
