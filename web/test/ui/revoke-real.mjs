// 场景：real 模式 + HTTP 替身，主管 Grant / Permit 撤销：
// 确认框展示完整编号、取消不发 POST；成功（200 VALID）后必须 GET 回读原对象才展示 Revoked；
// 202/UNKNOWN 保存原 operationId，刷新后按主管会话查原 Operation 且待查期间拦截重复提交；
// INVALID 展示 validationCode；回读失败/404 不允许重试，回读仍 Active 后先确认目标再同参重试；
// 回读发现已不可撤销时不允许重试；Consumed Permit 撤销返回 409 INVALID_STATE。
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DIST_DIR, TEST_TOKENS, createSupervisorDoubleState, startStatic, startSupervisorDouble } from './servers.mjs'
import { launchEdge, makeEval, makeReport, waitFor, resolveEdge } from './cdp.mjs'

const DIST = DIST_DIR
const EDGE = resolveEdge()
const PAGE = 'http://127.0.0.1:4189/supervisor'
const TASK_ID = 'task_flow_01'
const GRANT_ID = 'grant_flow_01'
const APPROVAL_ID = 'appr_revoke_flow_01'

const report = makeReport()
const staticSrv = await startStatic(DIST, 4189)
const sharedState = createSupervisorDoubleState()
const procurement = await startSupervisorDouble(4198, sharedState)
const agent = await startSupervisorDouble(4199, sharedState)
const userDataDir = await mkdtemp(join(tmpdir(), 'cp-edge-revoke-real-'))
const edge = await launchEdge({ port: 9341, userDataDir, edgePath: EDGE })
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
const confirmText = () => ev(`document.querySelector('.confirm-box')?.innerText ?? ''`)
const stored = () => ev(`(() => { const raw = localStorage.getItem('chainpermit.supervisor.session.v1'); return raw ? JSON.parse(raw) : null })()`)
const seedWrite = (write) => ev(`(() => { const key = 'chainpermit.supervisor.session.v1'; const raw = localStorage.getItem(key); const s = raw ? JSON.parse(raw) : {}; s.write = ${JSON.stringify(write)}; localStorage.setItem(key, JSON.stringify(s)); })()`)
const mounted = () => waitFor(() => ev(`!!document.querySelector('input[name="runTaskId"]')`), { label: '主管页挂载' })
const grantCardText = () => ev(`(() => { const c = [...document.querySelectorAll('.card')].find((x) => x.querySelector('h2')?.textContent?.includes('创建 / 查询 Grant')); return c?.innerText ?? '' })()`)
const grantStatus = () => ev(`(() => { const h = [...document.querySelectorAll('h3')].find((x) => x.textContent.trim() === 'Grant 信息'); return h?.parentElement?.querySelector('.badge')?.textContent?.trim() ?? '' })()`)
const permitResultText = () => ev(`(() => { const card = [...document.querySelectorAll('.card')].find((c) => c.querySelector('h2')?.textContent?.includes('人工审批与显式发证')); return [...(card?.querySelectorAll('.section-block') ?? [])].filter((b) => b.querySelector('h3')?.textContent?.includes('凭证结果（Permit）')).map((b) => b.innerText).join(' | ') })()`)
const permitStatus = () => ev(`(() => { const h = [...document.querySelectorAll('h3')].find((x) => x.textContent.trim() === '凭证结果（Permit）'); return h?.parentElement?.querySelector('.badge')?.textContent?.trim() ?? '' })()`)
const postCount = (path) => sharedState.posts.filter((p) => p.path === path).length
const getCount = (path) => sharedState.gets.filter((g) => g.path === path).length
const lastPost = (path) => sharedState.posts.filter((p) => p.path === path).at(-1)

async function openGrantConfirm() {
  report.check('点击撤销 Grant 打开确认框', (await clickBtn('撤销 Grant')) === 'OK')
  await waitFor(async () => (await confirmText()).includes(GRANT_ID), { timeout: 5000, label: 'Grant 确认框展示完整编号' })
}

async function resetGrantActive() {
  sharedState.grant = { ...sharedState.grant, status: 'Active' }
  delete sharedState.grant.lastTxId
  report.check('查询 Grant 按钮可用', (await clickBtn('查询 Grant')) === 'OK')
  await waitFor(async () => (await grantStatus()) === 'Active', { timeout: 8000, label: 'Grant 重新加载为 Active' })
}

async function resetPermitActive(permitId) {
  sharedState.permit = { ...sharedState.permit, status: 'Active', executionId: '' }
  delete sharedState.permit.lastTxId
  report.check('查询凭证按钮可用', (await clickBtn('查询凭证（只读 GET）')) === 'OK')
  await waitFor(async () => (await permitStatus()) === 'Active' && (await permitResultText()).includes(permitId), { timeout: 8000, label: 'Permit 重新加载为 Active' })
}

try {
  await cdp.send('Page.navigate', { url: PAGE })
  await mounted()
  report.check('页面加载 real 模式徽标', (await bodyText()).includes('real 模式'))

  // ---- 准备 Task / Grant ----
  await setInput('taskId', TASK_ID)
  await setInput('grantId', GRANT_ID)
  report.check('创建 Task 按钮可用', (await clickBtn('创建 Task')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('任务信息')`), { label: 'Task 卡片' })
  report.check('创建 Grant 按钮可用', (await clickBtn('创建 Grant')) === 'OK')
  await waitFor(async () => (await grantStatus()) === 'Active', { timeout: 8000, label: 'Grant Active 已加载' })

  // ---- 1. Grant 撤销：取消不发 POST；确认后 POST {} 并 GET 回读 ----
  const grantRevokePath = `/api/v1/grants/${GRANT_ID}/revoke`
  await openGrantConfirm()
  report.check('Grant 确认框包含确认与取消按钮', (await confirmText()).includes('确认撤销 Grant') && (await confirmText()).includes('取消'))
  report.check('取消撤销 Grant 按钮可用', (await clickBtn('取消')) === 'OK')
  await waitFor(async () => !(await ev(`!!document.querySelector('.confirm-box')`)), { timeout: 5000, label: '取消后 Grant 确认框关闭' })
  report.check('取消不发撤销 POST 且不产生待查记录', postCount(grantRevokePath) === 0 && (await stored())?.write === null && (await grantStatus()) === 'Active')

  await openGrantConfirm()
  const grantGetsBeforeSuccess = getCount(`/api/v1/grants/${GRANT_ID}`)
  report.check('确认撤销 Grant 按钮可用', (await clickBtn('确认撤销 Grant')) === 'OK')
  await waitFor(async () => (await grantStatus()) === 'Revoked' && !(await ev(`!!document.querySelector('.confirm-box')`)), { timeout: 10000, label: 'Grant 撤销后回读 Revoked' })
  const grantPost = lastPost(grantRevokePath)
  report.check('Grant 撤销 POST 路径/请求体/主管令牌正确', postCount(grantRevokePath) === 1 && grantPost?.body === '{}' && grantPost?.authorization === `Bearer ${TEST_TOKENS.supervisor}`, JSON.stringify(grantPost))
  report.check('Grant 成功后按原 grantId 回读原对象', getCount(`/api/v1/grants/${GRANT_ID}`) > grantGetsBeforeSuccess)
  report.check('Grant 撤销成功后展示交易状态并清除待查记录', (await grantCardText()).includes('VALID') && (await stored())?.write === null)
  report.check('已撤销 Grant 不开放重复撤销', await buttonDisabled('撤销 Grant') && (await clickBtn('撤销 Grant')) === 'DISABLED')

  // ---- 1b. Grant 撤销返回 200 VALID 但回读失败：不提前展示 Revoked，不重发；恢复后按原 operationId 回读 ----
  await resetGrantActive()
  sharedState.grantGetStatus = '503'
  await openGrantConfirm()
  report.check('回读失败场景确认撤销 Grant 可用', (await clickBtn('确认撤销 Grant')) === 'OK')
  await waitFor(async () => (await stored())?.write?.operationId === `op_revoke_grant_${GRANT_ID}` && (await bodyText()).includes('回读业务对象失败'), { timeout: 10000, label: 'Grant 成功但回读失败保留待查' })
  const grantReadbackFailed = await stored()
  report.check('Grant 回读失败保留原 operationId 且不展示 Revoked', grantReadbackFailed?.write?.status === 'pending' && grantReadbackFailed?.write?.operationId === `op_revoke_grant_${GRANT_ID}` && (await grantStatus()) === 'Active' && await buttonDisabled('撤销 Grant'), JSON.stringify(grantReadbackFailed?.write))
  report.check('Grant 回读失败不重发撤销 POST', postCount(grantRevokePath) === 2, `POST=${postCount(grantRevokePath)}`)

  sharedState.grantGetStatus = '200'
  const grantGetsBeforeRecover = getCount(`/api/v1/grants/${GRANT_ID}`)
  report.check('Grant 回读失败后查询原 Operation 按钮可用', (await clickBtn('查询原 Operation 并回读')) === 'OK')
  await waitFor(async () => (await grantStatus()) === 'Revoked' && !(await ev(`!!document.querySelector('.banner-pending')`)), { timeout: 10000, label: 'Grant 回读恢复后展示 Revoked' })
  report.check('Grant 回读恢复后按原 operationId 查询并回读', getCount('/api/v1/operations/op_revoke_grant_grant_flow_01') >= 1 && getCount(`/api/v1/grants/${GRANT_ID}`) > grantGetsBeforeRecover && (await stored())?.write === null && postCount(grantRevokePath) === 2)

  // ---- 2. Grant 撤销 202/UNKNOWN：保存原 operationId，刷新查原操作，待查拦截重复提交 ----
  await resetGrantActive()
  sharedState.queues.grantRevoke.push({ status: 202, operationId: 'op_revoke_grant_202' })
  await openGrantConfirm()
  report.check('202 场景确认撤销 Grant 可用', (await clickBtn('确认撤销 Grant')) === 'OK')
  await waitFor(() => ev(`!!document.querySelector('.banner-pending') && document.body.innerText.includes('op_revoke_grant_202')`), { timeout: 8000, label: 'Grant 撤销待查横幅' })
  const grantPending = await stored()
  report.check('Grant 202 保存原操作号/目标编号/原参数', grantPending?.write?.kind === 'grant_revoke' && grantPending?.write?.key === GRANT_ID && grantPending?.write?.operationId === 'op_revoke_grant_202' && JSON.stringify(grantPending?.write?.params) === '{}' && grantPending?.write?.status === 'pending', JSON.stringify(grantPending?.write))
  report.check('Grant 待查期间只发 1 次撤销 POST', postCount(grantRevokePath) === 3, `POST=${postCount(grantRevokePath)}`)
  report.check('Grant 待查期间拦截重复撤销与创建 Grant', await buttonDisabled('撤销 Grant') && await buttonDisabled('创建 Grant') && await buttonDisabled('提交审批'))

  const postsBeforeGrantReload = sharedState.posts.length
  const grantOpGetsBefore = getCount('/api/v1/operations/op_revoke_grant_202')
  await cdp.send('Page.reload', { ignoreCache: true })
  await mounted()
  await waitFor(() => ev(`document.body.innerText.includes('op_revoke_grant_202') && document.body.innerText.includes('UNKNOWN / 待查')`), { timeout: 10000, label: '刷新后 Grant 待查横幅' })
  report.check('Grant 刷新恢复零新增 POST', sharedState.posts.length === postsBeforeGrantReload, `新增 POST=${sharedState.posts.length - postsBeforeGrantReload}`)
  report.check('刷新后按主管会话查询原 Grant Operation', getCount('/api/v1/operations/op_revoke_grant_202') > grantOpGetsBefore && sharedState.gets.some((g) => g.path === '/api/v1/operations/op_revoke_grant_202' && g.authorization === `Bearer ${TEST_TOKENS.supervisor}`))
  report.check('Grant UNKNOWN 保持待查且撤销按钮禁用', (await stored())?.write?.operationId === 'op_revoke_grant_202' && (await stored())?.write?.status === 'pending' && await buttonDisabled('撤销 Grant'))

  sharedState.setOperation('op_revoke_grant_202', {
    status: 'VALID', resourceType: 'Grant', resourceId: GRANT_ID, txId: 'a'.repeat(64), validationCode: 'VALID',
  })
  sharedState.grant = { ...sharedState.grant, status: 'Revoked', lastTxId: 'b'.repeat(64) }
  const grantGetsBeforeValid = getCount(`/api/v1/grants/${GRANT_ID}`)
  report.check('查询原 Grant Operation 按钮可用', (await clickBtn('查询原 Operation 并回读')) === 'OK')
  await waitFor(async () => (await grantStatus()) === 'Revoked' && !(await ev(`!!document.querySelector('.banner-pending')`)), { timeout: 10000, label: 'Grant Operation VALID 后回读' })
  report.check('Grant VALID 回读不新增 POST', postCount(grantRevokePath) === 3, `POST=${postCount(grantRevokePath)}`)
  report.check('Grant VALID 后回读原对象并清除待查', getCount(`/api/v1/grants/${GRANT_ID}`) > grantGetsBeforeValid && (await stored())?.write === null && await buttonDisabled('撤销 Grant'))

  // ---- 3. Grant 撤销 INVALID：展示校验码；回读失败/404 不允许重试；回读 Active 后人工确认同参重试 ----
  await resetGrantActive()
  sharedState.grantGetStatus = '503'
  sharedState.queues.grantRevoke.push({
    status: 409, code: 'COMMIT_INVALID', operationId: 'op_revoke_grant_invalid', validationCode: 'MVCC_READ_CONFLICT',
  })
  await openGrantConfirm()
  report.check('INVALID 场景确认撤销 Grant 可用', (await clickBtn('确认撤销 Grant')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('COMMIT_INVALID') && document.body.innerText.includes('validationCode=MVCC_READ_CONFLICT')`), { timeout: 10000, label: 'Grant INVALID 展示 validationCode' })
  await waitFor(async () => (await stored())?.write?.status === 'invalid', { timeout: 8000, label: 'Grant INVALID 待查记录' })
  const grantInvalidStored = await stored()
  report.check('Grant INVALID 保存原操作号与原参数', grantInvalidStored?.write?.kind === 'grant_revoke' && grantInvalidStored?.write?.operationId === 'op_revoke_grant_invalid' && grantInvalidStored?.write?.validationCode === 'MVCC_READ_CONFLICT' && JSON.stringify(grantInvalidStored?.write?.params) === '{}', JSON.stringify(grantInvalidStored?.write))
  report.check('Grant INVALID 回读失败时不允许重试', grantInvalidStored?.write?.readbackOk !== true && await buttonDisabled('按原参数重试') && (await bodyText()).includes('回读失败'))
  report.check('Grant INVALID 不自动重试', postCount(grantRevokePath) === 4, `POST=${postCount(grantRevokePath)}`)

  sharedState.grantGetStatus = '404'
  report.check('Grant 回读 404 按钮可用', (await clickBtn('回读业务对象')) === 'OK')
  await waitFor(async () => {
    const w = (await stored())?.write
    return w?.readbackOk === true && w?.retryAllowed === false
  }, { timeout: 10000, label: 'Grant INVALID 回读 404 完成' })
  const grantNotFoundReadback = await stored()
  report.check('Grant 回读 404 不允许重试且可放弃', grantNotFoundReadback?.write?.retryAllowed === false && await buttonDisabled('按原参数重试') && !(await buttonDisabled('放弃本次尝试')) && (await bodyText()).includes('无法确认对象仍为 Active'), JSON.stringify(grantNotFoundReadback?.write))
  report.check('Grant 回读 404 不新增 POST', postCount(grantRevokePath) === 4, `POST=${postCount(grantRevokePath)}`)

  sharedState.grantGetStatus = '200'
  report.check('Grant 回读业务对象按钮可用', (await clickBtn('回读业务对象')) === 'OK')
  await waitFor(async () => {
    const w = (await stored())?.write
    return w?.readbackOk === true && w?.retryAllowed === true
  }, { timeout: 10000, label: 'Grant INVALID 回读 Active 完成' })
  const grantInvalidReadback = await stored()
  report.check('Grant 回读对象仍 Active 后才允许人工重试', grantInvalidReadback?.write?.retryAllowed === true && !(await buttonDisabled('按原参数重试')) && (await grantStatus()) === 'Active' && (await bodyText()).includes('仍为 Active'))
  report.check('Grant 回读完成不新增 POST', postCount(grantRevokePath) === 4, `POST=${postCount(grantRevokePath)}`)
  const grantInvalidPost = lastPost(grantRevokePath)

  // 重试必须先按待查目标确认；确认框不采用查询输入框，取消不发 POST 且保留待查。
  await setInput('grantIdQuery', 'grant_other_9999')
  report.check('Grant 按原参数重试只打开确认框', (await clickBtn('按原参数重试')) === 'OK')
  await waitFor(async () => (await confirmText()).includes(GRANT_ID) && (await confirmText()).includes('按原参数重试'), { timeout: 5000, label: 'Grant 重试确认框展示原目标' })
  report.check('Grant 重试确认框使用待查目标而非查询输入', (await confirmText()).includes(GRANT_ID) && !(await confirmText()).includes('grant_other_9999') && postCount(grantRevokePath) === 4, await confirmText())
  report.check('Grant 重试确认框取消按钮可用', (await clickBtn('取消')) === 'OK')
  await waitFor(async () => !(await ev(`!!document.querySelector('.confirm-box')`)), { timeout: 5000, label: 'Grant 重试确认框取消关闭' })
  report.check('Grant 取消重试不新增 POST 且保留待查记录', postCount(grantRevokePath) === 4 && (await stored())?.write?.kind === 'grant_revoke' && (await stored())?.write?.status === 'invalid')

  await setInput('grantIdQuery', GRANT_ID)
  report.check('Grant 再次按原参数重试打开确认框', (await clickBtn('按原参数重试')) === 'OK')
  await waitFor(async () => (await confirmText()).includes(GRANT_ID), { timeout: 5000, label: 'Grant 再次重试确认框' })
  report.check('Grant 确认重试撤销按钮可用', (await clickBtn('确认重试撤销')) === 'OK')
  await waitFor(async () => (await grantStatus()) === 'Revoked' && !(await ev(`!!document.querySelector('.banner-pending')`)), { timeout: 10000, label: 'Grant 人工重试成功' })
  const grantRetryPost = lastPost(grantRevokePath)
  report.check('Grant 人工重试只新增一次 POST 并复用原请求体', postCount(grantRevokePath) === 5 && grantRetryPost?.body === grantInvalidPost?.body && grantRetryPost?.body === '{}', `POST=${postCount(grantRevokePath)} body=${grantRetryPost?.body}`)
  report.check('Grant 重试成功后清除待查记录', (await stored())?.write === null && await buttonDisabled('撤销 Grant'))

  // ---- 4. Grant 撤销 INVALID 回读发现已 Revoked：不开放重试，可放弃本次尝试 ----
  await resetGrantActive()
  sharedState.queues.grantRevoke.push({
    status: 409, code: 'COMMIT_INVALID', operationId: 'op_revoke_grant_invalid_revoked', validationCode: 'MVCC_READ_CONFLICT',
  })
  await openGrantConfirm()
  sharedState.grant = { ...sharedState.grant, status: 'Revoked' }
  report.check('已撤销回读场景确认撤销 Grant 可用', (await clickBtn('确认撤销 Grant')) === 'OK')
  await waitFor(async () => (await stored())?.write?.readbackOk === true && (await grantStatus()) === 'Revoked', { timeout: 10000, label: 'INVALID 回读发现已 Revoked' })
  const grantAlreadyRevoked = await stored()
  report.check('回读对象已不可撤销时禁用重试并允许放弃', grantAlreadyRevoked?.write?.status === 'invalid' && grantAlreadyRevoked?.write?.readbackOk === true && grantAlreadyRevoked?.write?.retryAllowed === false && await buttonDisabled('按原参数重试') && !(await buttonDisabled('放弃本次尝试')))
  report.check('回读已 Revoked 时提示无需重试', (await bodyText()).includes('已不可撤销，无需重试'))
  const grantPostsBeforeDiscard = postCount(grantRevokePath)
  report.check('放弃本次尝试按钮可用', (await clickBtn('放弃本次尝试')) === 'OK')
  await waitFor(async () => (await stored())?.write === null && !(await ev(`!!document.querySelector('.banner-pending')`)), { timeout: 8000, label: '放弃 Grant INVALID 尝试' })
  report.check('放弃尝试不新增 POST 且保留已回读 Revoked', postCount(grantRevokePath) === grantPostsBeforeDiscard && (await grantStatus()) === 'Revoked')

  // ---- 4b. Grant 旧待查记录刷新恢复：先清旧重试许可；Operation 暂不可核对时重试禁用且零 POST ----
  sharedState.grant = { ...sharedState.grant, status: 'Active' }
  const grantLegacyOp = 'op_revoke_grant_legacy'
  await seedWrite({
    kind: 'grant_revoke', key: GRANT_ID, params: {}, operationId: grantLegacyOp,
    status: 'invalid', validationCode: 'MVCC_READ_CONFLICT', readbackOk: true, retryAllowed: true,
  })
  const grantPostsBeforeLegacyReload = postCount(grantRevokePath)
  await cdp.send('Page.reload', { ignoreCache: true })
  await mounted()
  await waitFor(() => ev(`document.body.innerText.includes(${JSON.stringify(grantLegacyOp)}) && document.body.innerText.includes('当前未查到')`), { timeout: 10000, label: 'Grant 旧记录恢复遇到 Operation 未查到' })
  const grantLegacyStored = await stored()
  report.check('Grant 刷新恢复清除旧重试许可', grantLegacyStored?.write?.operationId === grantLegacyOp && grantLegacyStored?.write?.readbackOk === true && grantLegacyStored?.write?.retryAllowed === false && await buttonDisabled('按原参数重试'), JSON.stringify(grantLegacyStored?.write))
  report.check('Grant 旧记录恢复未核对前零新增 POST', postCount(grantRevokePath) === grantPostsBeforeLegacyReload, `POST=${postCount(grantRevokePath)}`)

  sharedState.setOperation(grantLegacyOp, {
    status: 'INVALID', resourceType: 'Grant', resourceId: GRANT_ID, validationCode: 'MVCC_READ_CONFLICT',
  })
  report.check('Grant 旧记录回读按钮可用', (await clickBtn('回读业务对象')) === 'OK')
  await waitFor(async () => {
    const w = (await stored())?.write
    return w?.readbackOk === true && w?.retryAllowed === true
  }, { timeout: 10000, label: 'Grant 旧记录本页回读 Active 完成' })
  report.check('Grant 旧记录本页回读 Active 后才开放重试', (await grantStatus()) === 'Active' && !(await buttonDisabled('按原参数重试')))
  report.check('Grant 旧记录按原参数重试只打开确认框', (await clickBtn('按原参数重试')) === 'OK')
  await waitFor(async () => (await confirmText()).includes(GRANT_ID), { timeout: 5000, label: 'Grant 旧记录重试确认框' })
  report.check('Grant 旧记录确认框展示期间不新增 POST', postCount(grantRevokePath) === grantPostsBeforeLegacyReload, `POST=${postCount(grantRevokePath)}`)
  report.check('Grant 旧记录确认重试撤销按钮可用', (await clickBtn('确认重试撤销')) === 'OK')
  await waitFor(async () => (await grantStatus()) === 'Revoked' && !(await ev(`!!document.querySelector('.banner-pending')`)), { timeout: 10000, label: 'Grant 旧记录确认后重试成功' })
  report.check('Grant 旧记录确认后仅新增一次 POST', postCount(grantRevokePath) === grantPostsBeforeLegacyReload + 1 && (await stored())?.write === null)

  // ---- 5. 准备 Approval 与未消费 Active Permit ----
  sharedState.grant = { ...sharedState.grant, status: 'Active' }
  sharedState.plan.status = 'PendingApproval'
  delete sharedState.plan.approvalId
  delete sharedState.plan.permitId
  sharedState.approval = null
  sharedState.permit = null
  sharedState.execution = null
  sharedState.order = null
  sharedState.runStatus = 'WaitingApproval'
  await setInput('runTaskId', TASK_ID)
  await setInput('runId', 'run_revoke_flow_01')
  report.check('启动 Run 按钮可用', (await clickBtn('启动 Run')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('等待审批')`), { timeout: 8000, label: 'Run 等待审批' })
  report.check('查看方案按钮可用', (await clickBtn('查看方案')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('PendingApproval')`), { timeout: 8000, label: 'Plan 卡片' })
  await setInput('approvalId', APPROVAL_ID)
  report.check('提交审批按钮可用', (await clickBtn('提交审批')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('审批结果（Approval）') && document.body.innerText.includes('Approved')`), { timeout: 10000, label: 'Approval Approved' })
  sharedState.queues.permit.push({ status: 200, consume: false })
  report.check('显式发证按钮可用', (await clickBtn('显式发证')) === 'OK')
  await waitFor(async () => (await permitStatus()) === 'Active' && (await permitResultText()).includes('permit_flow_'), { timeout: 10000, label: 'Active Permit 已加载' })
  const permitId = sharedState.permit.permitId
  report.check('未消费 Permit 为 Active', sharedState.permit.status === 'Active' && (await permitResultText()).includes(permitId))

  // ---- 6. Permit 撤销：取消不发 POST；确认后 POST {} 并 GET /permits/:permitId 回读 ----
  const permitRevokePath = `/api/v1/permits/${permitId}/revoke`
  const permitReadbackPath = `/api/v1/permits/${permitId}`
  report.check('点击撤销 Permit 打开确认框', (await clickBtn('撤销 Permit')) === 'OK')
  await waitFor(async () => (await confirmText()).includes(permitId), { timeout: 5000, label: 'Permit 确认框展示完整编号' })
  report.check('Permit 确认框包含确认与取消按钮', (await confirmText()).includes('确认撤销 Permit') && (await confirmText()).includes('取消'))
  report.check('取消撤销 Permit 按钮可用', (await clickBtn('取消')) === 'OK')
  await waitFor(async () => !(await ev(`!!document.querySelector('.confirm-box')`)), { timeout: 5000, label: '取消后 Permit 确认框关闭' })
  report.check('取消不发撤销 POST 且不产生待查记录', postCount(permitRevokePath) === 0 && (await stored())?.write === null && (await permitStatus()) === 'Active')

  report.check('再次点击撤销 Permit 打开确认框', (await clickBtn('撤销 Permit')) === 'OK')
  await waitFor(async () => (await confirmText()).includes(permitId), { timeout: 5000, label: 'Permit 再次确认框' })
  const permitGetsBeforeSuccess = getCount(permitReadbackPath)
  report.check('确认撤销 Permit 按钮可用', (await clickBtn('确认撤销 Permit')) === 'OK')
  await waitFor(async () => (await permitStatus()) === 'Revoked' && !(await ev(`!!document.querySelector('.confirm-box')`)), { timeout: 10000, label: 'Permit 撤销后回读 Revoked' })
  const permitPost = lastPost(permitRevokePath)
  report.check('Permit 撤销 POST 路径/请求体/主管令牌正确', postCount(permitRevokePath) === 1 && permitPost?.body === '{}' && permitPost?.authorization === `Bearer ${TEST_TOKENS.supervisor}`, JSON.stringify(permitPost))
  report.check('Permit 成功后按 permitId 回读原对象', getCount(permitReadbackPath) > permitGetsBeforeSuccess)
  report.check('Permit 撤销成功后展示交易状态并清除待查记录', (await permitResultText()).includes('VALID') && (await stored())?.write === null)
  report.check('已撤销 Permit 不开放重复撤销', await buttonDisabled('撤销 Permit') && (await clickBtn('撤销 Permit')) === 'DISABLED')

  // ---- 7. Permit 撤销 202/UNKNOWN：保存原 operationId，刷新查原操作，待查拦截重复提交与普通凭证查询 ----
  await resetPermitActive(permitId)
  sharedState.queues.permitRevoke.push({ status: 202, operationId: 'op_revoke_permit_202' })
  report.check('202 场景打开 Permit 确认框', (await clickBtn('撤销 Permit')) === 'OK')
  await waitFor(async () => (await confirmText()).includes(permitId), { timeout: 5000, label: '202 场景 Permit 确认框' })
  report.check('202 场景确认撤销 Permit 可用', (await clickBtn('确认撤销 Permit')) === 'OK')
  await waitFor(() => ev(`!!document.querySelector('.banner-pending') && document.body.innerText.includes('op_revoke_permit_202')`), { timeout: 8000, label: 'Permit 撤销待查横幅' })
  const permitPending = await stored()
  report.check('Permit 202 保存原操作号/目标编号/原参数', permitPending?.write?.kind === 'permit_revoke' && permitPending?.write?.key === permitId && permitPending?.write?.operationId === 'op_revoke_permit_202' && JSON.stringify(permitPending?.write?.params) === '{}' && permitPending?.write?.status === 'pending', JSON.stringify(permitPending?.write))
  report.check('Permit 待查期间只发 1 次撤销 POST', postCount(permitRevokePath) === 2, `POST=${postCount(permitRevokePath)}`)
  report.check('Permit 待查期间拦截撤销、发证与普通凭证查询', await buttonDisabled('撤销 Permit') && await buttonDisabled('显式发证') && await buttonDisabled('查询凭证（只读 GET）') && await buttonDisabled('创建 Grant') && await buttonDisabled('提交审批'))

  const postsBeforePermitReload = sharedState.posts.length
  const permitOpGetsBefore = getCount('/api/v1/operations/op_revoke_permit_202')
  await cdp.send('Page.reload', { ignoreCache: true })
  await mounted()
  await waitFor(() => ev(`document.body.innerText.includes('op_revoke_permit_202') && document.body.innerText.includes('UNKNOWN / 待查')`), { timeout: 10000, label: '刷新后 Permit 待查横幅' })
  report.check('Permit 刷新恢复零新增 POST', sharedState.posts.length === postsBeforePermitReload, `新增 POST=${sharedState.posts.length - postsBeforePermitReload}`)
  report.check('刷新后按主管会话查询原 Permit Operation', getCount('/api/v1/operations/op_revoke_permit_202') > permitOpGetsBefore && sharedState.gets.some((g) => g.path === '/api/v1/operations/op_revoke_permit_202' && g.authorization === `Bearer ${TEST_TOKENS.supervisor}`))
  report.check('Permit UNKNOWN 保持待查且普通查询不得绕过', (await stored())?.write?.operationId === 'op_revoke_permit_202' && (await stored())?.write?.status === 'pending' && !(await permitResultText()).includes(permitId) && await buttonDisabled('查询凭证（只读 GET）'))

  sharedState.setOperation('op_revoke_permit_202', {
    status: 'VALID', resourceType: 'Permit', resourceId: permitId, txId: 'c'.repeat(64), validationCode: 'VALID',
  })
  sharedState.permit = { ...sharedState.permit, status: 'Revoked', lastTxId: 'd'.repeat(64) }
  const permitGetsBeforeValid = getCount(permitReadbackPath)
  report.check('查询原 Permit Operation 按钮可用', (await clickBtn('查询原 Operation 并回读')) === 'OK')
  await waitFor(async () => (await permitStatus()) === 'Revoked' && !(await ev(`!!document.querySelector('.banner-pending')`)), { timeout: 10000, label: 'Permit Operation VALID 后回读' })
  report.check('Permit VALID 回读不新增 POST', postCount(permitRevokePath) === 2, `POST=${postCount(permitRevokePath)}`)
  report.check('Permit VALID 后回读原对象并清除待查', getCount(permitReadbackPath) > permitGetsBeforeValid && (await stored())?.write === null && await buttonDisabled('撤销 Permit'))

  // ---- 8. Permit 撤销 INVALID：展示校验码；回读失败/404 不允许重试；回读 Active 后人工确认同参重试 ----
  await resetPermitActive(permitId)
  sharedState.permitGetStatus = '503'
  sharedState.queues.permitRevoke.push({
    status: 409, code: 'COMMIT_INVALID', operationId: 'op_revoke_permit_invalid', validationCode: 'MVCC_READ_CONFLICT',
  })
  report.check('INVALID 场景打开 Permit 确认框', (await clickBtn('撤销 Permit')) === 'OK')
  await waitFor(async () => (await confirmText()).includes(permitId), { timeout: 5000, label: 'INVALID 场景 Permit 确认框' })
  report.check('INVALID 场景确认撤销 Permit 可用', (await clickBtn('确认撤销 Permit')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('COMMIT_INVALID') && document.body.innerText.includes('validationCode=MVCC_READ_CONFLICT')`), { timeout: 10000, label: 'Permit INVALID 展示 validationCode' })
  await waitFor(async () => (await stored())?.write?.status === 'invalid', { timeout: 8000, label: 'Permit INVALID 待查记录' })
  const permitInvalidStored = await stored()
  report.check('Permit INVALID 保存原操作号与原参数', permitInvalidStored?.write?.kind === 'permit_revoke' && permitInvalidStored?.write?.operationId === 'op_revoke_permit_invalid' && permitInvalidStored?.write?.validationCode === 'MVCC_READ_CONFLICT' && JSON.stringify(permitInvalidStored?.write?.params) === '{}', JSON.stringify(permitInvalidStored?.write))
  report.check('Permit INVALID 回读失败时不允许重试', permitInvalidStored?.write?.readbackOk !== true && await buttonDisabled('按原参数重试') && (await bodyText()).includes('回读失败'))
  report.check('Permit INVALID 不自动重试', postCount(permitRevokePath) === 3, `POST=${postCount(permitRevokePath)}`)

  sharedState.permitGetStatus = '404'
  report.check('Permit 回读 404 按钮可用', (await clickBtn('回读业务对象')) === 'OK')
  await waitFor(async () => {
    const w = (await stored())?.write
    return w?.readbackOk === true && w?.retryAllowed === false
  }, { timeout: 10000, label: 'Permit INVALID 回读 404 完成' })
  const permitNotFoundReadback = await stored()
  report.check('Permit 回读 404 不允许重试且可放弃', permitNotFoundReadback?.write?.retryAllowed === false && await buttonDisabled('按原参数重试') && !(await buttonDisabled('放弃本次尝试')) && (await bodyText()).includes('无法确认对象仍为 Active'), JSON.stringify(permitNotFoundReadback?.write))
  report.check('Permit 回读 404 不新增 POST', postCount(permitRevokePath) === 3, `POST=${postCount(permitRevokePath)}`)

  sharedState.permitGetStatus = '200'
  report.check('Permit 回读业务对象按钮可用', (await clickBtn('回读业务对象')) === 'OK')
  await waitFor(async () => {
    const w = (await stored())?.write
    return w?.readbackOk === true && w?.retryAllowed === true
  }, { timeout: 10000, label: 'Permit INVALID 回读 Active 完成' })
  const permitInvalidReadback = await stored()
  report.check('Permit 回读对象仍 Active 后才允许人工重试', permitInvalidReadback?.write?.retryAllowed === true && !(await buttonDisabled('按原参数重试')) && (await permitStatus()) === 'Active' && (await bodyText()).includes('仍为 Active'))
  report.check('Permit 回读完成不新增 POST', postCount(permitRevokePath) === 3, `POST=${postCount(permitRevokePath)}`)
  const permitInvalidPost = lastPost(permitRevokePath)

  await setInput('approvalId', 'appr_other_9999')
  report.check('Permit 按原参数重试只打开确认框', (await clickBtn('按原参数重试')) === 'OK')
  await waitFor(async () => (await confirmText()).includes(permitId) && (await confirmText()).includes('按原参数重试'), { timeout: 5000, label: 'Permit 重试确认框展示原目标' })
  report.check('Permit 重试确认框使用待查目标而非审批输入', (await confirmText()).includes(permitId) && !(await confirmText()).includes('appr_other_9999') && postCount(permitRevokePath) === 3, await confirmText())
  report.check('Permit 重试确认框取消按钮可用', (await clickBtn('取消')) === 'OK')
  await waitFor(async () => !(await ev(`!!document.querySelector('.confirm-box')`)), { timeout: 5000, label: 'Permit 重试确认框取消关闭' })
  report.check('Permit 取消重试不新增 POST 且保留待查记录', postCount(permitRevokePath) === 3 && (await stored())?.write?.kind === 'permit_revoke' && (await stored())?.write?.status === 'invalid')

  await setInput('approvalId', APPROVAL_ID)
  report.check('Permit 再次按原参数重试打开确认框', (await clickBtn('按原参数重试')) === 'OK')
  await waitFor(async () => (await confirmText()).includes(permitId), { timeout: 5000, label: 'Permit 再次重试确认框' })
  report.check('Permit 确认重试撤销按钮可用', (await clickBtn('确认重试撤销')) === 'OK')
  await waitFor(async () => (await permitStatus()) === 'Revoked' && !(await ev(`!!document.querySelector('.banner-pending')`)), { timeout: 10000, label: 'Permit 人工重试成功' })
  const permitRetryPost = lastPost(permitRevokePath)
  report.check('Permit 人工重试只新增一次 POST 并复用原请求体', postCount(permitRevokePath) === 4 && permitRetryPost?.body === permitInvalidPost?.body && permitRetryPost?.body === '{}', `POST=${postCount(permitRevokePath)} body=${permitRetryPost?.body}`)
  report.check('Permit 重试成功后清除待查记录', (await stored())?.write === null && await buttonDisabled('撤销 Permit'))

  // ---- 8b. Permit 旧待查记录刷新恢复：先清旧重试许可；Operation 暂不可核对时重试禁用且零 POST ----
  sharedState.permit = { ...sharedState.permit, status: 'Active', executionId: '' }
  const permitLegacyOp = 'op_revoke_permit_legacy'
  await seedWrite({
    kind: 'permit_revoke', key: permitId, params: {}, operationId: permitLegacyOp,
    status: 'invalid', validationCode: 'MVCC_READ_CONFLICT', readbackOk: true, retryAllowed: true,
  })
  const permitPostsBeforeLegacyReload = postCount(permitRevokePath)
  await cdp.send('Page.reload', { ignoreCache: true })
  await mounted()
  await waitFor(() => ev(`document.body.innerText.includes(${JSON.stringify(permitLegacyOp)}) && document.body.innerText.includes('当前未查到')`), { timeout: 10000, label: 'Permit 旧记录恢复遇到 Operation 未查到' })
  const permitLegacyStored = await stored()
  report.check('Permit 刷新恢复清除旧重试许可', permitLegacyStored?.write?.operationId === permitLegacyOp && permitLegacyStored?.write?.readbackOk === true && permitLegacyStored?.write?.retryAllowed === false && await buttonDisabled('按原参数重试'), JSON.stringify(permitLegacyStored?.write))
  report.check('Permit 旧记录恢复未核对前零新增 POST', postCount(permitRevokePath) === permitPostsBeforeLegacyReload, `POST=${postCount(permitRevokePath)}`)

  sharedState.setOperation(permitLegacyOp, {
    status: 'INVALID', resourceType: 'Permit', resourceId: permitId, validationCode: 'MVCC_READ_CONFLICT',
  })
  report.check('Permit 旧记录回读按钮可用', (await clickBtn('回读业务对象')) === 'OK')
  await waitFor(async () => {
    const w = (await stored())?.write
    return w?.readbackOk === true && w?.retryAllowed === true
  }, { timeout: 10000, label: 'Permit 旧记录本页回读 Active 完成' })
  report.check('Permit 旧记录本页回读 Active 后才开放重试', (await permitStatus()) === 'Active' && !(await buttonDisabled('按原参数重试')))
  report.check('Permit 旧记录按原参数重试只打开确认框', (await clickBtn('按原参数重试')) === 'OK')
  await waitFor(async () => (await confirmText()).includes(permitId), { timeout: 5000, label: 'Permit 旧记录重试确认框' })
  report.check('Permit 旧记录确认框展示期间不新增 POST', postCount(permitRevokePath) === permitPostsBeforeLegacyReload, `POST=${postCount(permitRevokePath)}`)
  report.check('Permit 旧记录确认重试撤销按钮可用', (await clickBtn('确认重试撤销')) === 'OK')
  await waitFor(async () => (await permitStatus()) === 'Revoked' && !(await ev(`!!document.querySelector('.banner-pending')`)), { timeout: 10000, label: 'Permit 旧记录确认后重试成功' })
  report.check('Permit 旧记录确认后仅新增一次 POST', postCount(permitRevokePath) === permitPostsBeforeLegacyReload + 1 && (await stored())?.write === null)

  // ---- 9. Permit 错误反馈：Consumed 撤销返回 409 INVALID_STATE，不保留待查、不伪装成功 ----
  await resetPermitActive(permitId)
  sharedState.permit = { ...sharedState.permit, status: 'Consumed', executionId: 'exec_consumed_dummy' }
  report.check('Consumed 错误场景打开 Permit 确认框', (await clickBtn('撤销 Permit')) === 'OK')
  await waitFor(async () => (await confirmText()).includes(permitId), { timeout: 5000, label: 'Consumed 错误场景确认框' })
  const permitPostsBeforeConsumed = postCount(permitRevokePath)
  report.check('Consumed 错误场景确认撤销 Permit 可用', (await clickBtn('确认撤销 Permit')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('INVALID_STATE（HTTP 409）') && document.body.innerText.includes('Consumed Permit 不可撤销')`), { timeout: 8000, label: 'Permit INVALID_STATE 错误反馈' })
  report.check('INVALID_STATE 后不保留待查记录且不伪装 Revoked', (await stored())?.write === null && postCount(permitRevokePath) === permitPostsBeforeConsumed + 1 && (await permitStatus()) !== 'Revoked')
  report.check('刷新凭证按钮可用', (await clickBtn('查询凭证（只读 GET）')) === 'OK')
  await waitFor(async () => (await permitStatus()) === 'Consumed', { timeout: 8000, label: 'Permit 刷新为 Consumed' })
  report.check('服务端 Consumed 后撤销按钮禁用', await buttonDisabled('撤销 Permit'))

  report.check('所有采购请求携带主管会话令牌', sharedState.posts.every((p) => p.authorization === `Bearer ${TEST_TOKENS.supervisor}`) && sharedState.gets.every((g) => g.authorization === `Bearer ${TEST_TOKENS.supervisor}`))
  report.check('全程无 JS 异常', exceptions.length === 0, exceptions.join(' | '))
  report.check('全程无 console.error', consoleErrors.length === 0, consoleErrors.join(' | '))
} catch (err) {
  report.check('场景执行完成', false, err.message)
} finally {
  const ok = report.summary('real 模式主管 Grant / Permit 撤销（HTTP 替身）')
  edge.kill()
  await staticSrv.close()
  await procurement.close()
  await agent.close()
  process.exitCode = ok ? 0 : 1
}
