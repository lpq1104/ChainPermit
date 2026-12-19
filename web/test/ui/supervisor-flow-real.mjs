// 场景：real 模式 + HTTP 替身，主管主流程：
// Task → Grant（canonicalIdentity）→ Run → Plan → 审批与发证分离 → 发证后刷新 Run →
// GET /executions/:executionId 取 orderId → GET /orders/:orderId；含 503 错误反馈与刷新零新增 POST。
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DIST_DIR, TEST_AGENT_IDENTITY, TEST_TOKENS, createSupervisorDoubleState, startStatic, startSupervisorDouble } from './servers.mjs'
import { launchEdge, makeEval, makeReport, waitFor, resolveEdge } from './cdp.mjs'

const DIST = DIST_DIR
const EDGE = resolveEdge()
const PAGE = 'http://127.0.0.1:4186/supervisor'
const TASK_ID = 'task_flow_01'
const GRANT_ID = 'grant_flow_01'
const RUN_ID = 'run_flow_01'
const APPROVAL_ID = 'appr_flow_01'

const report = makeReport()
const staticSrv = await startStatic(DIST, 4186)
const sharedState = createSupervisorDoubleState()
const procurement = await startSupervisorDouble(4198, sharedState)
const agent = await startSupervisorDouble(4199, sharedState)
const userDataDir = await mkdtemp(join(tmpdir(), 'cp-edge-flow-'))
const edge = await launchEdge({ port: 9338, userDataDir, edgePath: EDGE })
const { cdp } = edge
const ev = makeEval(cdp)

await cdp.send('Runtime.enable')
await cdp.send('Page.enable')
await cdp.send('Network.enable')
const exceptions = []
cdp.on('Runtime.exceptionThrown', (p) => exceptions.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text))
const consoleErrors = []
cdp.on('Runtime.consoleAPICalled', (p) => { if (p.type === 'error') consoleErrors.push(p.args.map((a) => a.value ?? a.description).join(' ')) })

const bodyText = () => ev('document.body.innerText')
const setInput = (name, value) => ev(`(() => { const el = document.querySelector('input[name="${name}"]'); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); return el.value })()`)
const inputValue = (name) => ev(`document.querySelector('input[name="${name}"]')?.value ?? ''`)
const clickBtn = (label) => ev(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(label)}); if (!b) return 'MISSING'; if (b.disabled) return 'DISABLED'; b.click(); return 'OK' })()`)
const stored = () => ev(`(() => { const raw = localStorage.getItem('chainpermit.supervisor.session.v1'); return raw ? JSON.parse(raw) : null })()`)
const mounted = () => waitFor(() => ev(`!!document.querySelector('input[name="runTaskId"]')`), { label: '主管页挂载' })
const postCount = (path) => sharedState.posts.filter((p) => p.path === path).length
const getCount = (path) => sharedState.gets.filter((g) => g.path === path).length

try {
  await cdp.send('Page.navigate', { url: PAGE })
  await mounted()
  report.check('页面加载 real 模式徽标', (await bodyText()).includes('real 模式'))

  // 1. Task
  await setInput('taskId', TASK_ID)
  await setInput('grantId', GRANT_ID)
  report.check('创建 Task 按钮存在', (await clickBtn('创建 Task')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('任务信息')`), { label: 'Task 卡片' })
  report.check('Grant 表单沿用 Task 的 grantId 与预算', (await inputValue('grantBoundId')) === GRANT_ID && (await inputValue('grantBudget')).includes('2000.00 元（200000 分）'))
  report.check('Grant agentIdentity 来自本地 canonicalIdentity 配置', (await inputValue('grantAgentIdentity')) === TEST_AGENT_IDENTITY)

  // 2. Grant
  report.check('创建 Grant 按钮存在', (await clickBtn('创建 Grant')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('Grant 信息')`), { label: 'Grant 结果' })
  const grantPost = sharedState.posts.find((p) => p.path === '/api/v1/grants')
  const grantBody = grantPost?.parsed ?? {}
  report.check('Grant 绑定当前 Task 且 agentIdentity 为 canonicalIdentity', grantBody.taskId === TASK_ID && grantBody.grantId === GRANT_ID && grantBody.budgetLimit === 200000 && grantBody.agentIdentity === TEST_AGENT_IDENTITY, JSON.stringify(grantBody))
  report.check('Grant allowedActions/policyVersion 符合契约', JSON.stringify(grantBody.allowedActions) === JSON.stringify(['CREATE_ORDER']) && grantBody.policyVersion === 'v1' && JSON.stringify(grantBody.allowedSuppliers) === JSON.stringify(['supplier_01']))
  const grantText = await bodyText()
  report.check('Grant 业务状态与交易状态分开展示', grantText.includes('Grant 信息') && grantText.includes('Active') && grantText.includes('交易状态') && grantText.includes('VALID'))

  // 3. Run + Plan
  await setInput('runTaskId', TASK_ID)
  await setInput('runId', RUN_ID)
  report.check('启动 Run 按钮存在', (await clickBtn('启动 Run')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('等待审批')`), { timeout: 8000, label: 'Run 等待审批' })
  report.check('Run 返回 planId', (await bodyText()).includes('plan_flow_01'))
  report.check('查看方案按钮存在', (await clickBtn('查看方案')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('PendingApproval')`), { timeout: 8000, label: 'Plan 卡片' })
  report.check('Plan 只读展示方案', (await bodyText()).includes('1900.00 元（190000 分）'))

  // 4. 人工审批：只发 POST /approvals，不发证
  await setInput('approvalId', APPROVAL_ID)
  const permitBeforeApproval = postCount(`/api/v1/approvals/${APPROVAL_ID}/permit`)
  report.check('提交审批按钮存在', (await clickBtn('提交审批')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('审批结果（Approval）')`), { timeout: 8000, label: '审批结果' })
  await waitFor(() => ev(`document.body.innerText.includes('Approved')`), { timeout: 8000, label: 'Plan 同步 Approved' })
  const approvalPost = sharedState.posts.find((p) => p.path === '/api/v1/approvals')
  report.check('审批请求体为 approvalId/planId', approvalPost?.parsed?.approvalId === APPROVAL_ID && approvalPost?.parsed?.planId === 'plan_flow_01', JSON.stringify(approvalPost?.parsed))
  report.check('审批成功不触发发证 POST', postCount('/api/v1/approvals') === 1 && postCount(`/api/v1/approvals/${APPROVAL_ID}/permit`) === permitBeforeApproval, `approval=${postCount('/api/v1/approvals')} permit=${postCount(`/api/v1/approvals/${APPROVAL_ID}/permit`)}`)
  const afterApproval = await bodyText()
  report.check('审批结果独立展示且无 Permit 结果', afterApproval.includes('审批结果（Approval）') && afterApproval.includes('交易状态') && !afterApproval.includes('凭证结果（Permit）'))
  report.check('审批后 Run 仍等待审批', afterApproval.includes('等待审批'))

  // 5. 显式发证：先 503 错误反馈，再显式点击成功
  sharedState.queues.permit.push({ status: 503 })
  report.check('显式发证按钮存在', (await clickBtn('显式发证')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('DEPENDENCY_UNAVAILABLE')`), { timeout: 8000, label: '发证 503 错误' })
  report.check('503 明确报错且不保留待查占位', postCount(`/api/v1/approvals/${APPROVAL_ID}/permit`) === 1 && (await stored())?.write === null && !(await bodyText()).includes('凭证结果（Permit）'))
  const runGetsBeforePermit = getCount(`/api/v1/runs/${RUN_ID}`)
  report.check('503 后显式发证按钮仍可用', (await clickBtn('显式发证')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('凭证结果（Permit）')`), { timeout: 8000, label: 'Permit 结果' })
  await waitFor(() => ev(`document.body.innerText.includes('已完成') && document.body.innerText.includes('执行结果（Execution）')`), { timeout: 10000, label: '发证后刷新 Run 并查询执行' })
  report.check('发证请求独立提交', postCount(`/api/v1/approvals/${APPROVAL_ID}/permit`) === 2)
  report.check('发证确认后刷新原 Run（GET）', getCount(`/api/v1/runs/${RUN_ID}`) > runGetsBeforePermit, `新增 run GET=${getCount(`/api/v1/runs/${RUN_ID}`) - runGetsBeforePermit}`)
  report.check('主管通过 GET /executions/:executionId 取得 orderId', getCount(`/api/v1/executions/${sharedState.execution.executionId}`) >= 1 && (await inputValue('orderId')) === sharedState.order.orderId, `orderId input=${await inputValue('orderId')}`)
  const afterPermit = await bodyText()
  report.check('Permit 业务状态与交易状态分栏', afterPermit.includes('凭证结果（Permit）') && afterPermit.includes('Consumed') && afterPermit.includes('交易状态'))

  // 6. 查询订单
  report.check('查询订单按钮存在', (await clickBtn('查询订单')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('订单结果（Order）')`), { timeout: 8000, label: '订单结果' })
  const orderText = await bodyText()
  report.check('订单业务状态与交易状态分栏', orderText.includes('待供应商确认（PendingSupplier）') && orderText.includes('创建交易') && orderText.includes('尚未由供应商确认'))
  report.check('订单 GET 使用主管会话', sharedState.gets.some((g) => g.path === `/api/v1/orders/${sharedState.order.orderId}` && g.authorization === `Bearer ${TEST_TOKENS.supervisor}`))

  // 7. 刷新：只发 GET，不新增任何 POST，按原 ID 恢复
  const postsBeforeReload = sharedState.posts.length
  const getsBeforeReload = sharedState.gets.length
  await cdp.send('Page.reload', { ignoreCache: true })
  await mounted()
  await waitFor(() => ev(`document.body.innerText.includes('任务信息') && document.body.innerText.includes('Grant 信息') && document.body.innerText.includes('订单结果（Order）')`), { timeout: 12000, label: '刷新后恢复主流程' })
  report.check('刷新零新增 POST', sharedState.posts.length === postsBeforeReload, `新增 POST=${sharedState.posts.length - postsBeforeReload}`)
  report.check('刷新按原 ID 发 GET 恢复', sharedState.gets.length > getsBeforeReload)
  const finalStored = await stored()
  report.check('刷新后会话保留原业务 ID', finalStored?.taskId === TASK_ID && finalStored?.grantId === GRANT_ID && finalStored?.confirmed?.runId === RUN_ID && finalStored?.planId === 'plan_flow_01' && finalStored?.approvalId === APPROVAL_ID && finalStored?.executionId === sharedState.execution.executionId && finalStored?.orderId === sharedState.order.orderId, JSON.stringify(finalStored))
  report.check('所有采购请求携带主管会话令牌', sharedState.posts.every((p) => p.authorization === `Bearer ${TEST_TOKENS.supervisor}`) && sharedState.gets.every((g) => g.authorization === `Bearer ${TEST_TOKENS.supervisor}`))
  report.check('无 JS 异常', exceptions.length === 0, exceptions.join(' | '))
  report.check('无 console.error', consoleErrors.length === 0, consoleErrors.join(' | '))
} catch (err) {
  report.check('场景执行完成', false, err.message)
} finally {
  const ok = report.summary('real 模式主管主流程（HTTP 替身）')
  edge.kill()
  await staticSrv.close()
  await procurement.close()
  await agent.close()
  process.exitCode = ok ? 0 : 1
}
