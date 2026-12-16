// 场景 3：同参数重试保留原 operationId；重试在途/失败后刷新仍可追溯；409 明确丢弃后横幅消失。
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DIST_DIR, startStatic, startDouble } from './servers.mjs'
import { launchEdge, makeEval, makeReport, waitFor, resolveEdge } from './cdp.mjs'

const DIST = DIST_DIR
const EDGE = resolveEdge()
const PAGE = 'http://127.0.0.1:4182/supervisor'
const RUN_A = 'run_retry_a'
const RUN_B = 'run_409_b'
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
const bodyText = () => ev('document.body.innerText')
const setInput = (name, value) => ev(`(() => { const el = document.querySelector('input[name="${name}"]'); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); return el.value })()`)
const clickBtn = (label) => ev(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(label)}); if (!b) return 'MISSING'; b.click(); return 'OK' })()`)
const stored = () => ev(`(() => { const raw = localStorage.getItem('chainpermit.supervisor.session.v1'); return raw ? JSON.parse(raw) : null })()`)
const hasPending = () => ev(`!!document.querySelector('.banner-pending')`)
const mounted = () => waitFor(() => ev(`!!document.querySelector('input[name="runTaskId"]')`), { label: '主管页挂载' })

try {
  await cdp.send('Page.navigate', { url: PAGE })
  await mounted()

  // ---- 案例 A：202 → 同参数重试 503 → 刷新后仍保留原操作号 ----
  await setInput('runTaskId', TASK_ID)
  await setInput('runId', RUN_A)
  await clickBtn('启动 Run')
  await waitFor(() => ev(`!!document.querySelector('.banner-pending')`), { label: '首次 202 待查横幅' })
  report.check('A1 首次 202 展示原 operationId', (await ev(`document.querySelector('.banner-pending').innerText`)).includes('op_pending_001'))

  double.state.startQueue.push({ status: 503 })
  await clickBtn('按原参数重试')
  await waitFor(() => ev(`document.body.innerText.includes('DEPENDENCY_UNAVAILABLE')`), { label: '重试 503 错误' })
  report.check('A2 重试仍为同一请求体', posts().length === 2 && posts()[0].postData === posts()[1].postData, posts().map((p) => p.postData).join(' | '))
  report.check('A3 重试 503 后保留待查横幅与原操作号', (await hasPending()) && (await ev(`document.querySelector('.banner-pending').innerText`)).includes('op_pending_001'))
  const savedA = await stored()
  report.check('A4 重试后本地尝试仍带原操作号', savedA?.attempt?.runId === RUN_A && savedA?.attempt?.operationId === 'op_pending_001', JSON.stringify(savedA?.attempt))

  await cdp.send('Page.reload', { ignoreCache: true })
  await mounted()
  await waitFor(() => ev(`document.body.innerText.includes('NOT_FOUND')`), { timeout: 8000, label: '刷新后 404 提示' })
  const reloadText = await bodyText()
  report.check('A5 重试后刷新仍显示原 operationId', reloadText.includes('op_pending_001') && (await hasPending()), reloadText.includes('op_pending_001') ? '仍显示' : '已丢失')
  report.check('A6 刷新不新增启动 POST', posts().length === 2, `POST=${posts().length}`)

  double.state.runGet = '200'
  await clickBtn('按保存的 ID 恢复')
  await waitFor(() => ev(`document.body.innerText.includes('等待审批')`), { timeout: 8000, label: 'Run 确认' })
  const savedA2 = await stored()
  report.check('A7 确认后清除尝试与操作号', savedA2?.attempt === null, JSON.stringify(savedA2?.attempt))
  report.check('A8 确认后待查横幅消失', !(await hasPending()))
  report.check('A9 全程 POST 计数为 2（首次 + 显式重试）', posts().length === 2, `POST=${posts().length}`)

  // ---- 案例 B：202 → 同参数重试 409 → 明确丢弃，横幅与尝试一起清除 ----
  await ev('localStorage.clear()')
  double.state.runGet = '404'
  await cdp.send('Page.reload', { ignoreCache: true })
  await mounted()
  await setInput('runTaskId', TASK_ID)
  await setInput('runId', RUN_B)
  const postsBeforeB = posts().length
  await clickBtn('启动 Run')
  await waitFor(() => ev(`!!document.querySelector('.banner-pending')`), { label: 'B 首次 202 待查横幅' })

  double.state.startQueue.push({ status: 409 })
  await clickBtn('按原参数重试')
  await waitFor(() => ev(`document.body.innerText.includes('IDEMPOTENCY_CONFLICT')`), { label: '重试 409 冲突' })
  const savedB = await stored()
  report.check('B1 409 后丢弃未确认尝试', savedB?.attempt === null, JSON.stringify(savedB?.attempt))
  report.check('B2 409 后不残留待查横幅', !(await hasPending()))
  report.check('B3 409 后主按钮回到“启动 Run”', (await ev(`[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === '启动 Run')`)) === true)
  report.check('B4 409 请求体与首次一致', posts().length === postsBeforeB + 2 && posts()[postsBeforeB].postData === posts()[postsBeforeB + 1].postData, posts().slice(postsBeforeB).map((p) => p.postData).join(' | '))
  report.check('无 JS 异常', exceptions.length === 0, exceptions.join(' | '))

  // ---- 案例 C：兼容上一版把操作号单独存放的本地记录（升级后刷新不丢原操作号） ----
  double.state.runGet = '404' // 保持待查：Run 仍查不到，尝试不会被确认清除
  await ev(`localStorage.setItem('chainpermit.supervisor.session.v1', JSON.stringify({ attempt: { runId: 'run_legacy', taskId: 'task_retry' }, attemptOperationId: 'op_pending_001', confirmed: null, taskId: null, planId: null }))`)
  await cdp.send('Page.reload', { ignoreCache: true })
  await mounted()
  await waitFor(() => ev(`!!document.querySelector('.banner-pending')`), { timeout: 8000, label: '旧格式恢复横幅' })
  const savedC = await stored()
  const bannerOps = await ev(`[...document.querySelectorAll('.banner-pending .pending-op')].map((n) => n.textContent.trim())`)
  report.check('C1 旧格式操作号并入尝试（横幅展示原 ID 与操作号）', bannerOps.includes('run_legacy') && bannerOps.includes('op_pending_001'), JSON.stringify(bannerOps))
  await cdp.send('Page.reload', { ignoreCache: true })
  await mounted()
  await waitFor(() => ev(`!!document.querySelector('.banner-pending')`), { timeout: 8000, label: '旧格式二次刷新横幅' })
  report.check('C2 旧格式二次刷新仍显示原 operationId', (await bodyText()).includes('op_pending_001'))
} catch (err) {
  report.check('场景执行完成', false, err.message)
} finally {
  const ok = report.summary('场景 3（重试保留操作号 / 409 清理）')
  edge.kill()
  await staticSrv.close()
  await double.close()
  process.exitCode = ok ? 0 : 1
}
