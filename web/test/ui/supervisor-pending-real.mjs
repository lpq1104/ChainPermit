// 场景：real 模式 + HTTP 替身，主管采购写操作待查与 INVALID：
// 202 保留原 operationId/业务编号/参数并拦截重复写入；刷新零新增 POST，查询主管 Operation，
// VALID 后回读业务对象；INVALID 展示 validationCode，回读后才允许人工同参重试。
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DIST_DIR, TEST_TOKENS, createSupervisorDoubleState, startStatic, startSupervisorDouble } from './servers.mjs'
import { launchEdge, makeEval, makeReport, waitFor, resolveEdge } from './cdp.mjs'

const DIST = DIST_DIR
const EDGE = resolveEdge()
const PAGE = 'http://127.0.0.1:4187/supervisor'
const TASK_ID = 'task_flow_01'
const GRANT_ID = 'grant_flow_01'

const report = makeReport()
const staticSrv = await startStatic(DIST, 4187)
const sharedState = createSupervisorDoubleState()
const procurement = await startSupervisorDouble(4198, sharedState)
const agent = await startSupervisorDouble(4199, sharedState)
const userDataDir = await mkdtemp(join(tmpdir(), 'cp-edge-pending-'))
const edge = await launchEdge({ port: 9339, userDataDir, edgePath: EDGE })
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
const clickBtn = (label) => ev(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(label)}); if (!b) return 'MISSING'; if (b.disabled) return 'DISABLED'; b.click(); return 'OK' })()`)
const buttonDisabled = (label) => ev(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(label)}); return !b || b.disabled })()`)
const stored = () => ev(`(() => { const raw = localStorage.getItem('chainpermit.supervisor.session.v1'); return raw ? JSON.parse(raw) : null })()`)
const mounted = () => waitFor(() => ev(`!!document.querySelector('input[name="runTaskId"]')`), { label: '主管页挂载' })
const postCount = (path) => sharedState.posts.filter((p) => p.path === path).length
const getCount = (path) => sharedState.gets.filter((g) => g.path === path).length

async function preparePlan(approvalId, runId) {
  await setInput('taskId', TASK_ID)
  await setInput('grantId', GRANT_ID)
  await clickBtn('创建 Task')
  await waitFor(() => ev(`document.body.innerText.includes('任务信息')`), { label: 'Task 卡片' })
  await setInput('runTaskId', TASK_ID)
  await setInput('runId', runId)
  await clickBtn('启动 Run')
  await waitFor(() => ev(`document.body.innerText.includes('等待审批')`), { timeout: 8000, label: 'Run 等待审批' })
  await clickBtn('查看方案')
  await waitFor(() => ev(`document.body.innerText.includes('PendingApproval')`), { timeout: 8000, label: 'Plan 卡片' })
  await setInput('approvalId', approvalId)
}

try {
  await cdp.send('Page.navigate', { url: PAGE })
  await mounted()

  // ---- 1. 202 待查：保存原操作号/业务编号/参数，拦截重复写入 ----
  await preparePlan('appr_202_01', 'run_202_01')
  sharedState.queues.approval.push({ status: 202, operationId: 'op_appr_202' })
  report.check('提交审批按钮存在', (await clickBtn('提交审批')) === 'OK')
  await waitFor(() => ev(`!!document.querySelector('.banner-pending') && document.body.innerText.includes('op_appr_202')`), { timeout: 8000, label: '采购待查横幅' })
  const pendingText = await bodyText()
  report.check('202 展示原 operationId 与业务编号', pendingText.includes('op_appr_202') && pendingText.includes('appr_202_01') && pendingText.includes('UNKNOWN / 待查'))
  const saved202 = await stored()
  report.check('待查记录保存原操作号、业务编号与原参数', saved202?.write?.kind === 'approval' && saved202?.write?.key === 'appr_202_01' && saved202?.write?.operationId === 'op_appr_202' && saved202?.write?.params?.approvalId === 'appr_202_01' && saved202?.write?.params?.planId === 'plan_flow_01' && saved202?.write?.status === 'pending', JSON.stringify(saved202?.write))
  report.check('待查时提交审批按钮禁用', await buttonDisabled('提交审批'))
  report.check('待查时显式发证按钮禁用', await buttonDisabled('显式发证'))
  const approvalPostsAfter202 = postCount('/api/v1/approvals')
  report.check('202 后只发 1 次审批 POST', approvalPostsAfter202 === 1, `POST=${approvalPostsAfter202}`)
  const postsBeforeReload = sharedState.posts.length
  const opGetsBefore = getCount('/api/v1/operations/op_appr_202')

  // 刷新：零新增 POST，GET 原 Operation，UNKNOWN 保持待查
  await cdp.send('Page.reload', { ignoreCache: true })
  await mounted()
  await waitFor(() => ev(`document.body.innerText.includes('op_appr_202') && document.body.innerText.includes('UNKNOWN / 待查')`), { timeout: 10000, label: '刷新后待查横幅' })
  report.check('刷新恢复零新增 POST', sharedState.posts.length === postsBeforeReload, `新增 POST=${sharedState.posts.length - postsBeforeReload}`)
  report.check('刷新后按主管会话查询原 Operation', getCount('/api/v1/operations/op_appr_202') > opGetsBefore && sharedState.gets.some((g) => g.path === '/api/v1/operations/op_appr_202' && g.authorization === `Bearer ${TEST_TOKENS.supervisor}`))
  report.check('UNKNOWN 状态保留待查且不重发', (await stored())?.write?.operationId === 'op_appr_202' && postCount('/api/v1/approvals') === 1)

  // Operation 转 VALID：点击查询 → 回读 Approval → 清待查并刷新 Plan
  sharedState.setOperation('op_appr_202', { status: 'VALID', txId: 'a'.repeat(64), validationCode: 'VALID' })
  sharedState.markApproval('appr_202_01')
  const approvalReadbackBefore = getCount('/api/v1/approvals/appr_202_01')
  report.check('查询原 Operation 按钮存在', (await clickBtn('查询原 Operation 并回读')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('审批结果（Approval）')`), { timeout: 10000, label: 'VALID 后回读审批' })
  await waitFor(() => ev(`!document.querySelector('.banner-pending')`), { timeout: 8000, label: '待查横幅消失' })
  const afterValid = await bodyText()
  report.check('VALID 后回读业务对象并展示交易状态', afterValid.includes('appr_202_01') && afterValid.includes('VALID') && afterValid.includes('交易状态'))
  report.check('VALID 回读不新增 POST', postCount('/api/v1/approvals') === 1, `POST=${postCount('/api/v1/approvals')}`)
  report.check('VALID 后已回读 Approval', getCount('/api/v1/approvals/appr_202_01') > approvalReadbackBefore)
  report.check('VALID 后清除待查记录', (await stored())?.write === null && (await stored())?.approvalId === 'appr_202_01')

  // ---- 2. INVALID：展示 validationCode，回读后人工同参重试 ----
  sharedState.plan.status = 'PendingApproval'
  delete sharedState.plan.approvalId
  delete sharedState.plan.permitId
  sharedState.approval = null
  sharedState.permit = null
  sharedState.execution = null
  sharedState.order = null
  sharedState.runStatus = 'WaitingApproval'
  await clickBtn('查询方案')
  await waitFor(() => ev(`document.body.innerText.includes('PendingApproval')`), { timeout: 8000, label: 'Plan 重新 PendingApproval' })
  await setInput('approvalId', 'appr_invalid_01')
  sharedState.queues.approval.push({ status: 409, code: 'COMMIT_INVALID', operationId: 'op_appr_invalid', validationCode: 'MVCC_READ_CONFLICT' })
  const approvalPostsBeforeInvalid = postCount('/api/v1/approvals')
  report.check('再次提交审批按钮可用', (await clickBtn('提交审批')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('COMMIT_INVALID') && document.body.innerText.includes('validationCode=MVCC_READ_CONFLICT')`), { timeout: 10000, label: 'INVALID 展示 validationCode' })
  await waitFor(async () => (await stored())?.write?.readbackOk === true, { timeout: 8000, label: 'INVALID 回读业务对象' })
  const invalidStored = await stored()
  report.check('INVALID 保存原操作号与原参数', invalidStored?.write?.status === 'invalid' && invalidStored?.write?.operationId === 'op_appr_invalid' && invalidStored?.write?.validationCode === 'MVCC_READ_CONFLICT' && invalidStored?.write?.params?.approvalId === 'appr_invalid_01', JSON.stringify(invalidStored?.write))
  report.check('INVALID 回读后才允许重试', invalidStored?.write?.readbackOk === true && !(await buttonDisabled('按原参数重试')))
  report.check('INVALID 不自动重试', postCount('/api/v1/approvals') === approvalPostsBeforeInvalid + 1, `POST=${postCount('/api/v1/approvals')}`)
  const firstInvalidPost = sharedState.posts.filter((p) => p.path === '/api/v1/approvals').at(-1)

  // 人工显式重试：原参数一致，成功后清待查
  sharedState.queues.approval.push({ status: 200 })
  report.check('按原参数重试按钮存在', (await clickBtn('按原参数重试')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('审批结果（Approval）') && !document.querySelector('.banner-pending')`), { timeout: 10000, label: '重试后审批成功' })
  const retryPost = sharedState.posts.filter((p) => p.path === '/api/v1/approvals').at(-1)
  report.check('人工重试复用原参数', firstInvalidPost?.body === retryPost?.body && retryPost?.parsed?.approvalId === 'appr_invalid_01' && retryPost?.parsed?.planId === 'plan_flow_01', `${firstInvalidPost?.body} vs ${retryPost?.body}`)
  report.check('重试成功后清除待查记录', (await stored())?.write === null && (await stored())?.approvalId === 'appr_invalid_01')

  // 错误反馈：400 明确拒绝清待查并展示错误
  sharedState.plan.status = 'PendingApproval'
  delete sharedState.plan.approvalId
  sharedState.approval = null
  await clickBtn('查询方案')
  await waitFor(() => ev(`document.body.innerText.includes('PendingApproval')`), { timeout: 8000, label: 'Plan 再次 PendingApproval' })
  await setInput('approvalId', 'appr_error_01')
  sharedState.queues.approval.push({ status: 400, code: 'INVALID_ARGUMENT', message: '替身明确拒绝' })
  report.check('错误反馈场景提交按钮可用', (await clickBtn('提交审批')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('INVALID_ARGUMENT')`), { timeout: 8000, label: '400 错误反馈' })
  report.check('400 明确拒绝后不保留待查', (await stored())?.write === null && !(await ev(`!!document.querySelector('.banner-pending')`)))

  report.check('所有采购请求携带主管会话令牌', sharedState.posts.every((p) => p.authorization === `Bearer ${TEST_TOKENS.supervisor}`) && sharedState.gets.every((g) => g.authorization === `Bearer ${TEST_TOKENS.supervisor}`))
  report.check('无 JS 异常', exceptions.length === 0, exceptions.join(' | '))
  report.check('无 console.error', consoleErrors.length === 0, consoleErrors.join(' | '))
} catch (err) {
  report.check('场景执行完成', false, err.message)
} finally {
  const ok = report.summary('real 模式主管采购待查与 INVALID（HTTP 替身）')
  edge.kill()
  await staticSrv.close()
  await procurement.close()
  await agent.close()
  process.exitCode = ok ? 0 : 1
}
