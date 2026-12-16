// 场景 1：real 模式 + HTTP 替身，202 → 回车只 GET → 刷新 → 原 Run 暂时 404 → 再查成功。
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DIST_DIR, startStatic, startDouble } from './servers.mjs'
import { launchEdge, makeEval, makeReport, waitFor, resolveEdge } from './cdp.mjs'

const DIST = DIST_DIR
const EDGE = resolveEdge()
const PAGE = 'http://127.0.0.1:4180/supervisor'
const RUN_ID = 'run_202_a'
const TASK_ID = 'task_202'

const report = makeReport()
const staticSrv = await startStatic(DIST, 4180)
const double = await startDouble(4199)
const userDataDir = await mkdtemp(join(tmpdir(), 'cp-edge-'))
const edge = await launchEdge({ port: 9333, userDataDir, edgePath: EDGE })
const { cdp } = edge
const ev = makeEval(cdp)

await cdp.send('Runtime.enable')
await cdp.send('Page.enable')
await cdp.send('Network.enable')
const reqs = []
cdp.on('Network.requestWillBeSent', (p) => reqs.push({ method: p.request.method, url: p.request.url, postData: p.request.postData }))
const exceptions = []
cdp.on('Runtime.exceptionThrown', (p) => exceptions.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text))
const consoleErrors = []
cdp.on('Runtime.consoleAPICalled', (p) => { if (p.type === 'error') consoleErrors.push(p.args.map((a) => a.value ?? a.description).join(' ')) })

const posts = () => reqs.filter((r) => r.method === 'POST' && r.url.endsWith('/api/v1/runs'))
const runGets = () => reqs.filter((r) => r.method === 'GET' && r.url.endsWith(`/api/v1/runs/${RUN_ID}`))
const bodyText = () => ev('document.body.innerText')
const setInput = (name, value) => ev(`(() => { const el = document.querySelector('input[name="${name}"]'); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); return el.value })()`)
const clickBtn = (label) => ev(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(label)}); if (!b) return 'MISSING'; b.click(); return 'OK' })()`)
const stored = () => ev(`(() => { const raw = localStorage.getItem('chainpermit.supervisor.session.v1'); return raw ? JSON.parse(raw) : null })()`)
const mounted = () => waitFor(() => ev(`!!document.querySelector('input[name="runTaskId"]')`), { label: '主管页挂载' })


try {
  await cdp.send('Page.navigate', { url: PAGE })
  await mounted()
  report.check('页面加载 real 模式徽标', (await bodyText()).includes('real 模式'))

  await setInput('runTaskId', TASK_ID)
  await setInput('runId', RUN_ID)
  report.check('启动 Run 按钮存在', (await clickBtn('启动 Run')) === 'OK')
  await waitFor(() => ev(`!!document.querySelector('.banner-pending')`), { label: '待查横幅' })

  const firstPost = posts()[0]
  report.check('首次启动只发 1 次 POST', posts().length === 1, `POST=${posts().length}`)
  report.check('启动请求体为原 runId/taskId', !!firstPost && JSON.parse(firstPost.postData).runId === RUN_ID && JSON.parse(firstPost.postData).taskId === TASK_ID, firstPost?.postData)
  const pendingText = await ev(`document.querySelector('.banner-pending').innerText`)
  report.check('202 展示 operationId', pendingText.includes('op_pending_001'), pendingText.replace(/\s+/g, ' '))
  const saved1 = await stored()
  report.check('启动前已持久化未确认尝试', saved1?.attempt?.runId === RUN_ID && saved1?.attempt?.taskId === TASK_ID, JSON.stringify(saved1?.attempt))
  report.check('202 后持久化原 operationId', saved1?.attempt?.operationId === 'op_pending_001', JSON.stringify(saved1?.attempt))

  // 待查时在输入框按真实 Enter：只应按原 ID 发 GET
  await ev(`document.querySelector('input[name="runId"]').focus()`)
  const getsBeforeEnter = runGets().length
  await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
  await cdp.send('Input.dispatchKeyEvent', { type: 'char', text: '\r', unmodifiedText: '\r', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 })
  await waitFor(() => runGets().length > getsBeforeEnter, { timeout: 6000, label: '回车后的原 ID 查询' }).catch(() => {})
  report.check('待查时回车只发原 ID GET', runGets().length > getsBeforeEnter, `GET=${runGets().length - getsBeforeEnter}`)
  report.check('待查时回车不重发 POST', posts().length === 1, `POST=${posts().length}`)

  // 刷新：按原 ID 自动恢复（此时替身仍 404）
  const getsBeforeReload = runGets().length
  await cdp.send('Page.reload', { ignoreCache: true })
  await mounted()
  await waitFor(() => ev(`document.body.innerText.includes('NOT_FOUND')`), { timeout: 8000, label: '刷新后 404 提示' })
  report.check('刷新后不重发启动 POST', posts().length === 1, `POST=${posts().length}`)
  const saved2 = await stored()
  report.check('刷新后保留未确认尝试', saved2?.attempt?.runId === RUN_ID && saved2?.attempt?.taskId === TASK_ID, JSON.stringify(saved2?.attempt))
  const afterReloadText = await bodyText()
  report.check('刷新后按原 runId 发 GET', runGets().length > getsBeforeReload, `新增 GET=${runGets().length - getsBeforeReload}`)
  report.check('刷新后仍显示原 runId 输入', (await ev(`document.querySelector('input[name="runId"]').value`)) === RUN_ID)
  report.check('刷新后恢复待查横幅与原 operationId', afterReloadText.includes('op_pending_001') && !!(await ev(`!!document.querySelector('.banner-pending')`)), afterReloadText.includes('op_pending_001') ? '仍显示' : '已丢失')

  // 替身恢复为 200：点“按保存的 ID 恢复”确认
  double.state.runGet = '200'
  report.check('恢复按钮存在', (await clickBtn('按保存的 ID 恢复')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('等待审批')`), { timeout: 8000, label: 'Run 恢复为等待审批' })
  const saved3 = await stored()
  report.check('确认后清除未确认尝试', saved3?.attempt === null, JSON.stringify(saved3?.attempt))
  report.check('确认后清除待查操作号', saved3?.attempt === null && saved3?.attempt?.operationId === undefined, JSON.stringify(saved3?.attempt))
  report.check('确认后记录已确认 Run', saved3?.confirmed?.runId === RUN_ID && saved3?.confirmed?.taskId === TASK_ID, JSON.stringify(saved3?.confirmed))
  report.check('确认后待查横幅消失', !(await ev(`!!document.querySelector('.banner-pending')`)))
  report.check('全程启动 POST 仍为 1 次', posts().length === 1, `POST=${posts().length}`)
  report.check('无 JS 异常', exceptions.length === 0, exceptions.join(' | '))
  report.check('无 console.error', consoleErrors.length === 0, consoleErrors.join(' | '))
} catch (err) {
  report.check('场景执行完成', false, err.message)
} finally {
  const ok = report.summary('场景 1（real 模式 202 待查恢复）')
  edge.kill()
  await staticSrv.close()
  await double.close()
  process.exitCode = ok ? 0 : 1
}
