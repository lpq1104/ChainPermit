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
const approvalTxText = () => ev(`(() => { const card = [...document.querySelectorAll('.card')].find((c) => c.querySelector('h2')?.textContent?.includes('人工审批与显式发证')); return card?.querySelector('.tx-box')?.innerText ?? '' })()`)
const permitResultText = () => ev(`(() => { const card = [...document.querySelectorAll('.card')].find((c) => c.querySelector('h2')?.textContent?.includes('人工审批与显式发证')); return [...(card?.querySelectorAll('.section-block') ?? [])].filter((b) => b.querySelector('h3')?.textContent?.includes('凭证结果（Permit）')).map((b) => b.innerText).join(' | ') })()`)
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

  // ---- 3. 发证 Operation VALID 但 resourceId 与回读 Permit 不一致：保留待查且不展示成功 ----
  sharedState.plan.status = 'PendingApproval'
  delete sharedState.plan.approvalId
  delete sharedState.plan.permitId
  sharedState.approval = null
  sharedState.permit = null
  sharedState.execution = null
  sharedState.order = null
  sharedState.runStatus = 'WaitingApproval'
  await clickBtn('查询方案')
  await waitFor(() => ev(`document.body.innerText.includes('PendingApproval')`), { timeout: 8000, label: 'Plan 为发证场景重置' })
  await setInput('approvalId', 'appr_permit_01')
  sharedState.queues.approval.push({ status: 200 })
  report.check('发证场景提交审批按钮可用', (await clickBtn('提交审批')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('appr_permit_01') && document.body.innerText.includes('审批结果（Approval）') && document.body.innerText.includes('Approved')`), { timeout: 10000, label: '发证前审批结果' })
  sharedState.queues.permit.push({ status: 202, operationId: 'op_permit_mismatch', resourceId: 'permit_other_9999' })
  report.check('待查发证按钮可用', (await clickBtn('显式发证')) === 'OK')
  await waitFor(() => ev(`!!document.querySelector('.banner-pending') && document.body.innerText.includes('op_permit_mismatch')`), { timeout: 8000, label: '发证 202 待查横幅' })
  const permitPending = await stored()
  report.check('发证 202 保存原操作号与审批编号', permitPending?.write?.kind === 'permit' && permitPending?.write?.key === 'appr_permit_01' && permitPending?.write?.operationId === 'op_permit_mismatch' && permitPending?.write?.status === 'pending', JSON.stringify(permitPending?.write))
  sharedState.markPermit('appr_permit_01')
  const actualPermitId = sharedState.permit.permitId
  sharedState.setOperation('op_permit_mismatch', {
    status: 'VALID', resourceType: 'Permit', resourceId: 'permit_other_9999', txId: 'b'.repeat(64), validationCode: 'VALID',
  })
  const permitPostsBeforeMismatch = postCount('/api/v1/approvals/appr_permit_01/permit')
  report.check('发证场景查询原 Operation 按钮可用', (await clickBtn('查询原 Operation 并回读')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('permit_other_9999') && document.body.innerText.includes(${JSON.stringify(actualPermitId)}) && document.body.innerText.includes('不一致')`), { timeout: 10000, label: '发证资源不一致提示' })
  const mismatchText = await bodyText()
  const mismatchStored = await stored()
  report.check('发证 resourceId 不一致保留待查且不展示凭证成功', mismatchStored?.write?.operationId === 'op_permit_mismatch' && mismatchStored?.write?.status === 'pending' && !mismatchText.includes('凭证结果（Permit）') && postCount('/api/v1/approvals/appr_permit_01/permit') === permitPostsBeforeMismatch, JSON.stringify(mismatchStored?.write))
  // 刷新时 Plan 已带 permitId：普通 Plan/Approval 恢复不得绕过发证待查展示 Permit
  const postsBeforePermitReload = sharedState.posts.length
  await cdp.send('Page.reload', { ignoreCache: true })
  await mounted()
  await waitFor(() => ev(`!!document.querySelector('.banner-pending') && document.body.innerText.includes('permit_other_9999') && document.body.innerText.includes(${JSON.stringify(actualPermitId)}) && document.body.innerText.includes('不一致')`), { timeout: 12000, label: '刷新后发证资源不一致保留待查' })
  const reloadMismatchText = await bodyText()
  const reloadMismatchStored = await stored()
  report.check('刷新后发证待查不被普通 Permit 查询绕过', reloadMismatchStored?.write?.operationId === 'op_permit_mismatch' && reloadMismatchStored?.write?.status === 'pending' && !reloadMismatchText.includes('凭证结果（Permit）') && sharedState.posts.length === postsBeforePermitReload, JSON.stringify({ stored: reloadMismatchStored?.write, posts: sharedState.posts.length - postsBeforePermitReload }))
  sharedState.setOperation('op_permit_mismatch', { resourceId: actualPermitId })
  report.check('修正 resourceId 后可再次查询原 Operation', (await clickBtn('查询原 Operation 并回读')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('凭证结果（Permit）') && !document.querySelector('.banner-pending')`), { timeout: 10000, label: '发证资源匹配后回读' })
  report.check('发证资源匹配后清除待查且不新增 POST', (await stored())?.write === null && postCount('/api/v1/approvals/appr_permit_01/permit') === permitPostsBeforeMismatch)

  // ---- 4. 矛盾错误封套：500 + COMMIT_INVALID 不按 INVALID 解锁 ----
  sharedState.plan.status = 'PendingApproval'
  delete sharedState.plan.approvalId
  delete sharedState.plan.permitId
  sharedState.approval = null
  sharedState.permit = null
  sharedState.execution = null
  sharedState.order = null
  sharedState.runStatus = 'WaitingApproval'
  await clickBtn('查询方案')
  await waitFor(() => ev(`document.body.innerText.includes('PendingApproval')`), { timeout: 8000, label: 'Plan 为矛盾封套重置' })
  await setInput('approvalId', 'appr_conflict_01')
  sharedState.queues.approval.push({
    status: 500, code: 'COMMIT_INVALID', operationId: 'op_appr_conflict', message: '状态码与错误码冲突',
    transaction: { status: 'INVALID', validationCode: 'MVCC_READ_CONFLICT' },
  })
  const conflictPostsBefore = postCount('/api/v1/approvals')
  report.check('矛盾封套场景提交按钮可用', (await clickBtn('提交审批')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('op_appr_conflict') && document.body.innerText.includes('无法确认')`), { timeout: 10000, label: '500 + COMMIT_INVALID 保留待查' })
  const conflictStored = await stored()
  report.check('500 + COMMIT_INVALID 不按 INVALID 解锁', conflictStored?.write?.operationId === 'op_appr_conflict' && conflictStored?.write?.status === 'pending' && conflictStored?.write?.readbackOk !== true && await buttonDisabled('按原参数重试'), JSON.stringify(conflictStored?.write))
  const conflictTxText = await approvalTxText()
  report.check('矛盾响应交易栏显示 UNKNOWN 而非未核实 VALID', conflictTxText.includes('UNKNOWN') && !conflictTxText.includes('VALID'), conflictTxText)
  report.check('500 + COMMIT_INVALID 不新增 POST', postCount('/api/v1/approvals') === conflictPostsBefore + 1, `POST=${postCount('/api/v1/approvals')}`)

  // 矛盾封套后仍可按原 Operation 恢复
  sharedState.setOperation('op_appr_conflict', {
    status: 'VALID', resourceType: 'Approval', resourceId: 'appr_conflict_01', txId: 'd'.repeat(64), validationCode: 'VALID',
  })
  sharedState.markApproval('appr_conflict_01')
  report.check('矛盾封套后查询原 Operation 按钮可用', (await clickBtn('查询原 Operation 并回读')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('appr_conflict_01') && document.body.innerText.includes('审批结果（Approval）') && !document.querySelector('.banner-pending')`), { timeout: 10000, label: '矛盾封套后恢复 VALID' })
  report.check('矛盾封套后 VALID 回读清除待查', (await stored())?.write === null)

  // ---- 5. 409 + COMMIT_INVALID 但 transaction.status=VALID：不按 INVALID 解锁 ----
  sharedState.plan.status = 'PendingApproval'
  delete sharedState.plan.approvalId
  sharedState.approval = null
  await clickBtn('查询方案')
  await waitFor(() => ev(`document.body.innerText.includes('PendingApproval')`), { timeout: 8000, label: 'Plan 为交易状态冲突重置' })
  await setInput('approvalId', 'appr_conflict_02')
  sharedState.queues.approval.push({
    status: 409, code: 'COMMIT_INVALID', operationId: 'op_appr_conflict_02',
    transaction: { txId: 'c'.repeat(64), status: 'VALID' },
  })
  report.check('交易状态冲突场景提交按钮可用', (await clickBtn('提交审批')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('op_appr_conflict_02') && document.body.innerText.includes('无法确认')`), { timeout: 10000, label: '409 COMMIT_INVALID + VALID 保留待查' })
  const conflictTxStored = await stored()
  report.check('409 COMMIT_INVALID + VALID 不按 INVALID 解锁', conflictTxStored?.write?.operationId === 'op_appr_conflict_02' && conflictTxStored?.write?.status === 'pending' && conflictTxStored?.write?.readbackOk !== true && await buttonDisabled('按原参数重试'), JSON.stringify(conflictTxStored?.write))
  const conflictTxText2 = await approvalTxText()
  report.check('409 COMMIT_INVALID + VALID 交易栏显示 UNKNOWN', conflictTxText2.includes('UNKNOWN') && !conflictTxText2.includes('VALID'), conflictTxText2)

  // 恢复场景 5，继续验证带交易状态的 503 与未知交易状态
  sharedState.setOperation('op_appr_conflict_02', {
    status: 'VALID', resourceType: 'Approval', resourceId: 'appr_conflict_02', txId: 'e'.repeat(64), validationCode: 'VALID',
  })
  sharedState.markApproval('appr_conflict_02')
  report.check('交易状态冲突后查询原 Operation 按钮可用', (await clickBtn('查询原 Operation 并回读')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('appr_conflict_02') && document.body.innerText.includes('审批结果（Approval）') && !document.querySelector('.banner-pending')`), { timeout: 10000, label: '交易状态冲突后恢复 VALID' })
  report.check('交易状态冲突后 VALID 回读清除待查', (await stored())?.write === null)

  // ---- 6. 503 + DEPENDENCY_UNAVAILABLE 但带 transaction.status=INVALID：保留待查 ----
  sharedState.plan.status = 'PendingApproval'
  delete sharedState.plan.approvalId
  delete sharedState.plan.permitId
  sharedState.approval = null
  sharedState.permit = null
  sharedState.execution = null
  sharedState.order = null
  sharedState.runStatus = 'WaitingApproval'
  await clickBtn('查询方案')
  await waitFor(() => ev(`document.body.innerText.includes('PendingApproval')`), { timeout: 8000, label: 'Plan 为 503 矛盾场景重置' })
  await setInput('approvalId', 'appr_conflict_03')
  sharedState.queues.approval.push({
    status: 503, code: 'DEPENDENCY_UNAVAILABLE', operationId: 'op_appr_conflict_03',
    transaction: { txId: 'f'.repeat(64), status: 'INVALID', validationCode: 'MVCC_READ_CONFLICT' },
  })
  report.check('503 矛盾场景提交按钮可用', (await clickBtn('提交审批')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('op_appr_conflict_03') && document.body.innerText.includes('无法确认')`), { timeout: 10000, label: '503 + INVALID 保留待查' })
  const conflict503Stored = await stored()
  report.check('503 + DEPENDENCY_UNAVAILABLE + INVALID 不解除待查', conflict503Stored?.write?.operationId === 'op_appr_conflict_03' && conflict503Stored?.write?.status === 'pending' && conflict503Stored?.write?.readbackOk !== true && await buttonDisabled('按原参数重试'), JSON.stringify(conflict503Stored?.write))
  const conflict503TxText = await approvalTxText()
  report.check('503 矛盾响应交易栏显示 UNKNOWN', conflict503TxText.includes('UNKNOWN') && !conflict503TxText.includes('VALID'), conflict503TxText)

  // 恢复场景 6
  sharedState.setOperation('op_appr_conflict_03', {
    status: 'VALID', resourceType: 'Approval', resourceId: 'appr_conflict_03', txId: '1'.repeat(64), validationCode: 'VALID',
  })
  sharedState.markApproval('appr_conflict_03')
  report.check('503 矛盾后查询原 Operation 按钮可用', (await clickBtn('查询原 Operation 并回读')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('appr_conflict_03') && document.body.innerText.includes('审批结果（Approval）') && !document.querySelector('.banner-pending')`), { timeout: 10000, label: '503 矛盾后恢复 VALID' })
  report.check('503 矛盾后 VALID 回读清除待查', (await stored())?.write === null)

  // ---- 7. 白名单错误带未知交易状态：保留待查 ----
  sharedState.plan.status = 'PendingApproval'
  delete sharedState.plan.approvalId
  sharedState.approval = null
  await clickBtn('查询方案')
  await waitFor(() => ev(`document.body.innerText.includes('PendingApproval')`), { timeout: 8000, label: 'Plan 为未知交易状态重置' })
  await setInput('approvalId', 'appr_conflict_04')
  sharedState.queues.approval.push({
    status: 400, code: 'INVALID_ARGUMENT', operationId: 'op_appr_conflict_04', message: '未知交易状态',
    transaction: { txId: '2'.repeat(64), status: 'BOGUS' },
  })
  report.check('未知交易状态场景提交按钮可用', (await clickBtn('提交审批')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('op_appr_conflict_04') && document.body.innerText.includes('无法确认')`), { timeout: 10000, label: '400 + 未知交易状态保留待查' })
  const conflictUnknownStored = await stored()
  report.check('白名单错误带未知交易状态不解除待查', conflictUnknownStored?.write?.operationId === 'op_appr_conflict_04' && conflictUnknownStored?.write?.status === 'pending' && conflictUnknownStored?.write?.readbackOk !== true && await buttonDisabled('按原参数重试'), JSON.stringify(conflictUnknownStored?.write))
  const conflictUnknownTxText = await approvalTxText()
  report.check('未知交易状态响应交易栏显示 UNKNOWN', conflictUnknownTxText.includes('UNKNOWN') && !conflictUnknownTxText.includes('BOGUS'), conflictUnknownTxText)

  // 恢复场景 7，继续验证畸形 transaction 与在途 Permit GET
  sharedState.setOperation('op_appr_conflict_04', {
    status: 'VALID', resourceType: 'Approval', resourceId: 'appr_conflict_04', txId: '3'.repeat(64), validationCode: 'VALID',
  })
  sharedState.markApproval('appr_conflict_04')
  report.check('未知交易状态后查询原 Operation 按钮可用', (await clickBtn('查询原 Operation 并回读')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('appr_conflict_04') && document.body.innerText.includes('审批结果（Approval）') && !document.querySelector('.banner-pending')`), { timeout: 10000, label: '未知交易状态后恢复 VALID' })
  report.check('未知交易状态后 VALID 回读清除待查', (await stored())?.write === null)

  // ---- 8. 409 COMMIT_INVALID 但 transaction 字段存在而状态缺失：不按 INVALID 解锁 ----
  sharedState.plan.status = 'PendingApproval'
  delete sharedState.plan.approvalId
  sharedState.approval = null
  await clickBtn('查询方案')
  await waitFor(() => ev(`document.body.innerText.includes('PendingApproval')`), { timeout: 8000, label: 'Plan 为畸形 transaction 重置' })
  await setInput('approvalId', 'appr_conflict_05')
  sharedState.queues.approval.push({
    status: 409, code: 'COMMIT_INVALID', operationId: 'op_appr_conflict_05', transaction: {},
  })
  report.check('畸形 transaction 场景提交按钮可用', (await clickBtn('提交审批')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('op_appr_conflict_05') && document.body.innerText.includes('无法确认')`), { timeout: 10000, label: '409 COMMIT_INVALID + 空 transaction 保留待查' })
  const malformedStored = await stored()
  report.check('409 COMMIT_INVALID + 空 transaction 不按 INVALID 解锁', malformedStored?.write?.operationId === 'op_appr_conflict_05' && malformedStored?.write?.status === 'pending' && malformedStored?.write?.readbackOk !== true && await buttonDisabled('按原参数重试'), JSON.stringify(malformedStored?.write))
  const malformedTxText = await approvalTxText()
  report.check('空 transaction 交易栏显示 UNKNOWN', malformedTxText.includes('UNKNOWN') && !malformedTxText.includes('VALID'), malformedTxText)

  // 恢复场景 8
  sharedState.setOperation('op_appr_conflict_05', {
    status: 'VALID', resourceType: 'Approval', resourceId: 'appr_conflict_05', txId: '4'.repeat(64), validationCode: 'VALID',
  })
  sharedState.markApproval('appr_conflict_05')
  report.check('畸形 transaction 后查询原 Operation 按钮可用', (await clickBtn('查询原 Operation 并回读')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('appr_conflict_05') && document.body.innerText.includes('审批结果（Approval）') && !document.querySelector('.banner-pending')`), { timeout: 10000, label: '畸形 transaction 后恢复 VALID' })
  report.check('畸形 transaction 后 VALID 回读清除待查', (await stored())?.write === null)

  // ---- 9. 发证开始后，在途普通 Permit GET 晚到不得展示凭证 ----
  sharedState.plan.status = 'PendingApproval'
  delete sharedState.plan.approvalId
  delete sharedState.plan.permitId
  sharedState.approval = null
  sharedState.permit = null
  sharedState.execution = null
  sharedState.order = null
  sharedState.runStatus = 'WaitingApproval'
  await clickBtn('查询方案')
  await waitFor(() => ev(`document.body.innerText.includes('PendingApproval')`), { timeout: 8000, label: 'Plan 为在途 Permit GET 重置' })
  await setInput('approvalId', 'appr_permit_late_01')
  sharedState.queues.approval.push({ status: 200 })
  const planGetsBeforeLate = getCount('/api/v1/plans/plan_flow_01')
  report.check('在途 Permit 场景提交审批按钮可用', (await clickBtn('提交审批')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('appr_permit_late_01') && document.body.innerText.includes('审批结果（Approval）') && document.body.innerText.includes('Approved')`), { timeout: 10000, label: '在途 Permit 前审批结果' })
  await waitFor(() => getCount('/api/v1/plans/plan_flow_01') > planGetsBeforeLate, { timeout: 8000, label: '审批后 Plan 刷新完成' })
  await new Promise((resolve) => setTimeout(resolve, 200))
  sharedState.markPermit('appr_permit_late_01')
  const latePermitId = sharedState.permit.permitId
  sharedState.holdPermitGet = true
  report.check('在途 Permit 查询按钮可用', (await clickBtn('查询凭证（只读 GET）')) === 'OK')
  await waitFor(async () => sharedState.heldPermitGets.length === 1, { timeout: 8000, label: '挂起普通 Permit GET' })
  sharedState.queues.permit.push({ status: 202, operationId: 'op_permit_late', resourceId: latePermitId })
  const latePermitPostsBefore = postCount('/api/v1/approvals/appr_permit_late_01/permit')
  report.check('在途 Permit 场景显式发证按钮可用', (await clickBtn('显式发证')) === 'OK')
  await waitFor(() => ev(`!!document.querySelector('.banner-pending') && document.body.innerText.includes('op_permit_late')`), { timeout: 8000, label: '发证 202 待查横幅（在途 GET）' })
  sharedState.releasePermitGets()
  sharedState.holdPermitGet = false
  await new Promise((resolve) => setTimeout(resolve, 500))
  const latePermitText = await permitResultText()
  const latePermitStored = await stored()
  report.check('发证开始后在途 Permit GET 晚到不展示凭证', latePermitStored?.write?.operationId === 'op_permit_late' && latePermitStored?.write?.status === 'pending' && !latePermitText.includes(latePermitId) && !latePermitText.includes('appr_permit_late_01') && postCount('/api/v1/approvals/appr_permit_late_01/permit') === latePermitPostsBefore + 1, JSON.stringify({ stored: latePermitStored?.write, posts: postCount('/api/v1/approvals/appr_permit_late_01/permit') - latePermitPostsBefore, permit: latePermitText }))
  sharedState.setOperation('op_permit_late', {
    status: 'VALID', resourceType: 'Permit', resourceId: latePermitId, txId: '5'.repeat(64), validationCode: 'VALID',
  })
  report.check('在途 Permit 场景查询原 Operation 按钮可用', (await clickBtn('查询原 Operation 并回读')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('凭证结果（Permit）') && !document.querySelector('.banner-pending')`), { timeout: 10000, label: '在途 Permit 场景恢复 VALID' })
  report.check('在途 Permit 恢复后查询按钮不卡死', !(await buttonDisabled('查询凭证（只读 GET）')))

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
