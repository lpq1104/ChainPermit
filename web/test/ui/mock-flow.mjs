// 场景 2：默认 mock 模式，Task → Run → 只读 Plan，刷新按原 ID 恢复且零 /api/v1 请求。
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DIST_DIR, startStatic } from './servers.mjs'
import { launchEdge, makeEval, makeReport, waitFor, resolveEdge } from './cdp.mjs'

const DIST = DIST_DIR
const EDGE = resolveEdge()
const PAGE = 'http://127.0.0.1:4181/supervisor'

const report = makeReport()
const staticSrv = await startStatic(DIST, 4181)
const userDataDir = await mkdtemp(join(tmpdir(), 'cp-edge-mock-'))
const edge = await launchEdge({ port: 9334, userDataDir, edgePath: EDGE })
const { cdp } = edge
const ev = makeEval(cdp)

await cdp.send('Runtime.enable')
await cdp.send('Page.enable')
await cdp.send('Network.enable')
const reqs = []
cdp.on('Network.requestWillBeSent', (p) => reqs.push({ method: p.request.method, url: p.request.url }))
const exceptions = []
cdp.on('Runtime.exceptionThrown', (p) => exceptions.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text))
const consoleErrors = []
cdp.on('Runtime.consoleAPICalled', (p) => { if (p.type === 'error') consoleErrors.push(p.args.map((a) => a.value ?? a.description).join(' ')) })

const apiReqs = () => reqs.filter((r) => r.url.includes('/api/v1/'))
const bodyText = () => ev('document.body.innerText')
const setInput = (name, value) => ev(`(() => { const el = document.querySelector('input[name="${name}"]'); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); return el.value })()`)
const clickBtn = (label) => ev(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(label)}); if (!b) return 'MISSING'; b.click(); return 'OK' })()`)
const stored = () => ev(`(() => { const raw = localStorage.getItem('chainpermit.supervisor.session.v1'); return raw ? JSON.parse(raw) : null })()`)
const mounted = () => waitFor(() => ev(`!!document.querySelector('input[name="runTaskId"]')`), { label: '主管页挂载' })

try {
  await cdp.send('Page.navigate', { url: PAGE })
  await mounted()
  report.check('mock 模式徽标', (await bodyText()).includes('mock 模式'))

  report.check('创建 Task 按钮存在', (await clickBtn('创建 Task')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('任务信息')`), { label: 'Task 卡片' })
  const taskText = await bodyText()
  report.check('Task 金额按分展示', taskText.includes('2000.00 元（200000 分）'), taskText.match(/\d+\.\d\d 元（\d+ 分）/)?.[0])
  report.check('taskId 带入 Run 表单', (await ev(`document.querySelector('input[name="runTaskId"]').value`)) === 'demo01_task')

  await setInput('runId', 'run_ui_flow_01')
  report.check('启动 Run 按钮存在', (await clickBtn('启动 Run')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('等待审批')`), { timeout: 12000, label: 'mock Run 进入等待审批' })
  report.check('Run 返回 planId', (await bodyText()).includes('planId'))

  report.check('查看方案按钮存在', (await clickBtn('查看方案')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('PendingApproval')`), { timeout: 8000, label: 'Plan 卡片' })
  const planText = await bodyText()
  report.check('Plan 金额与报价正确', planText.includes('1900.00 元（190000 分）') && planText.includes('quote_C'), planText.match(/quote_C[^\n]*/)?.[0])
  report.check('Plan 状态为 PendingApproval', planText.includes('PendingApproval'))
  report.check('planHash 与共享 fixture 一致', /da255b[0-9a-f]{8}/.test(planText), planText.match(/da255b[0-9a-f]{8}/)?.[0])

  const savedBefore = await stored()
  report.check('本地保存 taskId/runId/planId', savedBefore?.taskId === 'demo01_task' && savedBefore?.confirmed?.runId === 'run_ui_flow_01' && !!savedBefore?.planId, JSON.stringify(savedBefore))

  // 刷新：只按原 ID 恢复，不应产生任何 /api/v1 请求
  const apiBeforeReload = apiReqs().length
  await cdp.send('Page.reload', { ignoreCache: true })
  await mounted()
  await waitFor(() => ev(`document.body.innerText.includes('任务信息') && document.body.innerText.includes('等待审批') && document.body.innerText.includes('PendingApproval')`), { timeout: 10000, label: '刷新后三段恢复' })
  const afterReload = await bodyText()
  report.check('刷新后恢复 Task', afterReload.includes('2000.00 元（200000 分）'))
  report.check('刷新后恢复 Run', afterReload.includes('run_ui_flow_01'))
  report.check('刷新后恢复 Plan', afterReload.includes('1900.00 元（190000 分）'))
  report.check('mock 模式刷新不产生 /api/v1 请求', apiReqs().length === apiBeforeReload, `新增=${apiReqs().length - apiBeforeReload}`)
  report.check('无 JS 异常', exceptions.length === 0, exceptions.join(' | '))
  report.check('无 console.error', consoleErrors.length === 0, consoleErrors.join(' | '))
} catch (err) {
  report.check('场景执行完成', false, err.message)
} finally {
  const ok = report.summary('场景 2（mock 模式 Task → Run → Plan）')
  edge.kill()
  await staticSrv.close()
  process.exitCode = ok ? 0 : 1
}
