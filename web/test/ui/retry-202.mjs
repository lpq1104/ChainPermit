// 场景 3：待查操作号与重试/冲突/响应丢失的边界回归。
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DIST_DIR, startStatic, startDouble } from './servers.mjs'
import { launchEdge, makeEval, makeReport, waitFor, resolveEdge } from './cdp.mjs'

const DIST = DIST_DIR
const EDGE = resolveEdge()
const PAGE = 'http://127.0.0.1:4182/supervisor'
const TASK_ID = 'task_retry'

const report = makeReport()
const staticSrv = await startStatic(DIST, 4182)
const double = await startDouble(4199)
const userDataDir = await mkdtemp(join(tmpdir(), 'cp-edge-retry-'))
const edge = await launchEdge({ port: 9335, userDataDir, edgePath: EDGE })
const { cdp } = edge
const ev = makeEval(cdp)

await cdp.send('Runtime.enable')
await cdp.send('Page.enable')
await cdp.send('Network.enable')
const reqs = []
cdp.on('Network.requestWillBeSent', (p) => reqs.push({ method: p.request.method, url: p.request.url, postData: p.request.postData }))
const exceptions = []
cdp.on('Runtime.exceptionThrown', (p) => exceptions.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text))

const posts = () => reqs.filter((r) => r.method === 'POST' && r.url.endsWith('/api/v1/runs'))
const apiReqs = () => reqs.filter((r) => r.url.includes('/api/v1/'))
const runGets = (id) => reqs.filter((r) => r.method === 'GET' && r.url.endsWith(`/api/v1/runs/${id}`))
const bodyText = () => ev('document.body.innerText')
const setInput = (name, value) => ev(`(() => { const el = document.querySelector('input[name="${name}"]'); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); return el.value })()`)
const clickBtn = (label) => ev(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(label)}); if (!b) return 'MISSING'; b.click(); return 'OK' })()`)
const hasBtn = (label) => ev(`[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === ${JSON.stringify(label)})`)
const stored = () => ev(`(() => { const raw = localStorage.getItem('chainpermit.supervisor.session.v1'); return raw ? JSON.parse(raw) : null })()`)
const hasPending = () => ev(`!!document.querySelector('.banner-pending')`)
const pendingOps = () => ev(`[...document.querySelectorAll('.banner-pending .pending-op')].map((n) => n.textContent.trim())`)
const mounted = () => waitFor(() => ev(`!!document.querySelector('input[name="runTaskId"]')`), { label: '主管页挂载' })
const reset = async () => {
  await ev('localStorage.clear()')
  double.state.runGet = '404'
  await cdp.send('Page.reload', { ignoreCache: true })
  await mounted()
}
const startRun = async (runId) => {
  await setInput('runTaskId', TASK_ID)
  await setInput('runId', runId)
  await clickBtn('启动 Run')
}

try {
  await cdp.send('Page.navigate', { url: PAGE })
  await mounted()

  // ---- A：202 → 同参数重试 503 → 刷新仍保留原操作号 → 200 确认 ----
  const RUN_A = 'run_retry_a'
  await startRun(RUN_A)
  await waitFor(() => ev(`!!document.querySelector('.banner-pending')`), { label: 'A 首次 202 待查横幅' })
  report.check('A1 首次 202 展示原 operationId', (await pendingOps()).includes('op_pending_001'))

  double.state.startQueue.push({ status: 503 })
  await clickBtn('按原参数重试')
  await waitFor(() => ev(`document.body.innerText.includes('DEPENDENCY_UNAVAILABLE')`), { label: 'A 重试 503' })
  report.check('A2 重试仍为同一请求体', posts().length === 2 && posts()[0].postData === posts()[1].postData, posts().map((p) => p.postData).join(' | '))
  report.check('A3 重试 503 后保留待查横幅与原操作号', (await hasPending()) && (await pendingOps()).includes('op_pending_001'))
  const savedA = await stored()
  report.check('A4 重试后本地尝试仍带原操作号', savedA?.attempt?.runId === RUN_A && savedA?.attempt?.operationId === 'op_pending_001', JSON.stringify(savedA?.attempt))

  await cdp.send('Page.reload', { ignoreCache: true })
  await mounted()
  await waitFor(() => ev(`document.body.innerText.includes('NOT_FOUND')`), { timeout: 8000, label: 'A 刷新后 404' })
  report.check('A5 重试后刷新仍显示原 operationId', (await pendingOps()).includes('op_pending_001'))
  report.check('A6 刷新不新增启动 POST', posts().length === 2, `POST=${posts().length}`)

  double.state.runGet = '200'
  await clickBtn('按保存的 ID 恢复')
  await waitFor(() => ev(`document.body.innerText.includes('等待审批')`), { timeout: 8000, label: 'A Run 确认' })
  const savedA2 = await stored()
  report.check('A7 确认后清除尝试与操作号', savedA2?.attempt === null, JSON.stringify(savedA2?.attempt))
  report.check('A8 确认后待查横幅消失', !(await hasPending()))
  report.check('A9 全程 POST 计数为 2（首次 + 显式重试）', posts().length === 2, `POST=${posts().length}`)

  // ---- B：202 → 重试 409 → 丢弃本次尝试，但保留上一条已确认 Run ----
  const RUN_B = 'run_409_b'
  await setInput('runId', RUN_B)
  await clickBtn('启动 Run')
  await waitFor(() => ev(`!!document.querySelector('.banner-pending')`), { label: 'B 首次 202 待查横幅' })
  const postsBeforeB = posts().length
  double.state.startQueue.push({ status: 409 })
  await clickBtn('按原参数重试')
  await waitFor(() => ev(`document.body.innerText.includes('IDEMPOTENCY_CONFLICT')`), { label: 'B 重试 409' })
  const savedB = await stored()
  report.check('B1 409 后丢弃未确认尝试', savedB?.attempt === null, JSON.stringify(savedB?.attempt))
  report.check('B2 409 后不残留待查横幅', !(await hasPending()))
  report.check('B3 409 后主按钮回到“启动 Run”', (await hasBtn('启动 Run')) === true)
  report.check('B4 409 后保留上一条已确认 Run', savedB?.confirmed?.runId === RUN_A, JSON.stringify(savedB?.confirmed))
  report.check('B5 409 请求体与首次一致', posts().length === postsBeforeB + 1 && posts()[postsBeforeB - 1].postData === posts()[postsBeforeB].postData, posts().slice(postsBeforeB - 1).map((p) => p.postData).join(' | '))

  // ---- C：重试在途时刷新 → 保留原操作号，不新增 POST ----
  const RUN_C = 'run_hold_c'
  await reset()
  await startRun(RUN_C)
  await waitFor(() => ev(`!!document.querySelector('.banner-pending')`), { label: 'C 首次 202 待查横幅' })
  const postsBeforeHold = posts().length
  double.state.startQueue.push({ status: 'hold' })
  await clickBtn('按原参数重试')
  // 屏障：替身已收到并挂起该请求，确认重试确实在途后才刷新页面。
  await waitFor(() => double.heldCount() === 1 && posts().length === postsBeforeHold + 1, { label: 'C 重试请求在途' })
  // 用替身实际收到的请求体断言：CDP 与替身同时取空时不应误判通过。
  const receivedC = double.stats.posts.slice(postsBeforeHold - 1).map((p) => p.body)
  const parsedC = receivedC.map((raw) => JSON.parse(raw))
  report.check(
    'C0 在途重试与首次同参数',
    receivedC.length === 2 && receivedC[0] === receivedC[1]
      && parsedC.every((b) => b.runId === RUN_C && b.taskId === TASK_ID),
    receivedC.join(' | '),
  )
  await cdp.send('Page.reload', { ignoreCache: true })
  await mounted()
  await waitFor(() => ev(`!!document.querySelector('.banner-pending')`), { timeout: 8000, label: 'C 刷新后横幅' })
  const savedC = await stored()
  report.check('C1 在途重试刷新后仍显示原 operationId', (await pendingOps()).includes('op_pending_001'))
  report.check('C2 在途重试刷新后不新增 POST', posts().length === postsBeforeHold + 1, `POST=${posts().length}`)
  report.check('C3 在途重试刷新后保留未确认尝试', savedC?.attempt?.runId === RUN_C && savedC?.attempt?.operationId === 'op_pending_001', JSON.stringify(savedC?.attempt))
  double.releaseHeld()

  // ---- D：首次启动响应丢失（连接中断）→ 保留原 ID，刷新只 GET ----
  const RUN_D = 'run_reset_d'
  await reset()
  double.state.resetAll = true
  await startRun(RUN_D)
  await waitFor(() => ev(`document.body.innerText.includes('NETWORK_ERROR')`), { timeout: 10000, label: 'D 网络错误' })
  double.state.resetAll = false
  const savedD = await stored()
  report.check('D1 响应丢失后保留原 runId/taskId', savedD?.attempt?.runId === RUN_D && savedD?.attempt?.taskId === TASK_ID, JSON.stringify(savedD?.attempt))
  report.check('D2 无操作号时不误报待查横幅', !(await hasPending()))
  report.check('D3 主按钮为按保存的 ID 恢复', (await hasBtn('按保存的 ID 恢复')) === true)
  const postsBeforeD = posts().length
  const getsBeforeD = runGets(RUN_D).length
  await cdp.send('Page.reload', { ignoreCache: true })
  await mounted()
  await waitFor(() => runGets(RUN_D).length > getsBeforeD, { timeout: 8000, label: 'D 刷新后按原 ID 查询' })
  report.check('D4 刷新后只发原 ID GET，不重发启动 POST', posts().length === postsBeforeD && runGets(RUN_D).length > getsBeforeD, `POST=${posts().length} GET=${runGets(RUN_D).length}`)

  // ---- E：同一待查操作返回不同 operationId → 保留首次记录并提示 ----
  const RUN_E = 'run_mismatch_e'
  await reset()
  await startRun(RUN_E)
  await waitFor(() => ev(`!!document.querySelector('.banner-pending')`), { label: 'E 首次 202 待查横幅' })
  double.state.startQueue.push({ status: 202, operationId: 'op_pending_002' })
  await clickBtn('按原参数重试')
  await waitFor(() => ev(`document.body.innerText.includes('不同的 operationId')`), { timeout: 8000, label: 'E 操作号不一致提示' })
  const savedE = await stored()
  report.check('E1 保留首次记录的原操作号', savedE?.attempt?.operationId === 'op_pending_001', JSON.stringify(savedE?.attempt))
  report.check('E2 横幅仍显示原操作号', (await pendingOps()).includes('op_pending_001'))
  report.check('E3 不一致时提示按原 ID 查询', (await bodyText()).includes('按原 ID 查询确认'))

  // ---- F：兼容上一版把操作号单独存放的本地记录 ----
  double.state.runGet = '404'
  await ev(`localStorage.setItem('chainpermit.supervisor.session.v1', JSON.stringify({ attempt: { runId: 'run_legacy', taskId: 'task_retry' }, attemptOperationId: 'op_pending_001', confirmed: null, taskId: null, planId: null }))`)
  await cdp.send('Page.reload', { ignoreCache: true })
  await mounted()
  await waitFor(() => ev(`!!document.querySelector('.banner-pending')`), { timeout: 8000, label: 'F 旧格式横幅' })
  const legacyOps = await pendingOps()
  report.check('F1 旧格式操作号并入尝试', legacyOps.includes('run_legacy') && legacyOps.includes('op_pending_001'), JSON.stringify(legacyOps))
  await cdp.send('Page.reload', { ignoreCache: true })
  await mounted()
  await waitFor(() => ev(`!!document.querySelector('.banner-pending')`), { timeout: 8000, label: 'F 二次刷新横幅' })
  report.check('F2 旧格式二次刷新仍显示原 operationId', (await pendingOps()).includes('op_pending_001'))

  // ---- G：已有操作号后重试断连 → 刷新仍保留原操作号，只查原 Run ----
  const RUN_G = 'run_reset_g'
  await reset()
  await startRun(RUN_G)
  await waitFor(() => ev(`!!document.querySelector('.banner-pending')`), { label: 'G 首次 202 待查横幅' })
  double.state.resetAll = true
  await clickBtn('按原参数重试')
  await waitFor(() => ev(`document.body.innerText.includes('NETWORK_ERROR')`), { timeout: 10000, label: 'G 重试断连' })
  double.state.resetAll = false
  const savedG = await stored()
  report.check('G1 重试断连后仍保留原操作号', savedG?.attempt?.runId === RUN_G && savedG?.attempt?.operationId === 'op_pending_001', JSON.stringify(savedG?.attempt))
  const postsAfterG = posts().length
  const getsBeforeG = runGets(RUN_G).length
  const apiBeforeG = apiReqs().length
  await cdp.send('Page.reload', { ignoreCache: true })
  await mounted()
  await waitFor(() => runGets(RUN_G).length > getsBeforeG, { timeout: 8000, label: 'G 刷新后按原 ID 查询' })
  await waitFor(() => ev(`document.body.innerText.includes('NOT_FOUND')`), { timeout: 8000, label: 'G 刷新后恢复查询完成' })
  // 静默窗口：恢复流程已渲染结果，再多等一小段以捕获紧随其后的多余请求。
  await new Promise((r) => setTimeout(r, 300))
  const newApiG = apiReqs().slice(apiBeforeG)
  // 恢复查询带 Authorization，浏览器可能先发同 URL 的 CORS 预检，故一并允许。
  const recoveryGet = (r) => r.method === 'GET' && r.url.endsWith(`/api/v1/runs/${RUN_G}`)
  const recoveryPreflight = (r) => r.method === 'OPTIONS' && r.url.endsWith(`/api/v1/runs/${RUN_G}`)
  report.check(
    'G2 刷新后只查原 Run，不重发启动 POST',
    posts().length === postsAfterG
      && newApiG.some(recoveryGet)
      && newApiG.every((r) => recoveryGet(r) || recoveryPreflight(r)),
    newApiG.map((r) => `${r.method} ${r.url}`).join(' | '),
  )
  report.check('G3 刷新后仍显示原 operationId', (await pendingOps()).includes('op_pending_001'))
  report.check('G4 不用主管会话代查 agent 专属 Operation', reqs.every((r) => !r.url.includes('/operations')), reqs.filter((r) => r.url.includes('/operations')).map((r) => r.url).join(' | '))

  report.check('无 JS 异常', exceptions.length === 0, exceptions.join(' | '))
} catch (err) {
  report.check('场景执行完成', false, err.message)
} finally {
  const ok = report.summary('场景 3（待查操作号 / 重试 / 冲突 / 响应丢失）')
  edge.kill()
  await staticSrv.close()
  await double.close()
  process.exitCode = ok ? 0 : 1
}
