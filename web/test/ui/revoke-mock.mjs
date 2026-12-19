// 场景：mock 模式，主管 Grant / Permit 撤销：
// 确认框展示完整目标编号，取消不发请求；成功后回读并展示 Revoked；已撤销/已消费对象不开放撤销；
// mock 错误反馈（Grant 404、Consumed Permit 409 INVALID_STATE）展示服务错误码，不伪装成功。
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DIST_DIR, startStatic } from './servers.mjs'
import { launchEdge, makeEval, makeReport, waitFor, resolveEdge } from './cdp.mjs'

const DIST = DIST_DIR
const EDGE = resolveEdge()
const PAGE = 'http://127.0.0.1:4188/supervisor'

const report = makeReport()
const staticSrv = await startStatic(DIST, 4188)
const userDataDir = await mkdtemp(join(tmpdir(), 'cp-edge-revoke-mock-'))
const edge = await launchEdge({ port: 9340, userDataDir, edgePath: EDGE })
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
const mockStore = () => ev(`(() => { const raw = localStorage.getItem('chainpermit.mock.procurement.v1'); return raw ? JSON.parse(raw) : null })()`)
const confirmText = () => ev(`document.querySelector('.confirm-box')?.innerText ?? ''`)
const mounted = () => waitFor(() => ev(`!!document.querySelector('input[name="runTaskId"]')`), { label: '主管页挂载' })
const cardText = (title) => ev(`(() => { const c = [...document.querySelectorAll('.card')].find((x) => x.querySelector('h2')?.textContent?.includes(${JSON.stringify(title)})); return c?.innerText ?? '' })()`)
const permitResultText = () => ev(`(() => { const card = [...document.querySelectorAll('.card')].find((c) => c.querySelector('h2')?.textContent?.includes('人工审批与显式发证')); return [...(card?.querySelectorAll('.section-block') ?? [])].filter((b) => b.querySelector('h3')?.textContent?.includes('凭证结果（Permit）')).map((b) => b.innerText).join(' | ') })()`)
const permitStatus = () => ev(`(() => { const h = [...document.querySelectorAll('h3')].find((x) => x.textContent.trim() === '凭证结果（Permit）'); return h?.parentElement?.querySelector('.badge')?.textContent?.trim() ?? '' })()`)

async function createTaskAndGrant(taskId, grantId) {
  await setInput('taskId', taskId)
  await setInput('grantId', grantId)
  await clickBtn('创建 Task')
  await waitFor(() => ev(`document.body.innerText.includes(${JSON.stringify(taskId)}) && document.body.innerText.includes('任务信息')`), { label: 'Task 卡片' })
  await clickBtn('创建 Grant')
  await waitFor(() => ev(`document.body.innerText.includes(${JSON.stringify(grantId)}) && document.body.innerText.includes('Grant 信息')`), { label: 'Grant 卡片' })
}

try {
  await cdp.send('Page.navigate', { url: PAGE })
  await mounted()
  report.check('mock 模式徽标', (await bodyText()).includes('mock 模式'))

  // ---- 1. Grant 撤销：确认/取消、成功回读、已撤销禁用 ----
  await createTaskAndGrant('demo01_task', 'demo01_grant')
  report.check('Grant 初始为 Active', (await cardText('创建 / 查询 Grant')).includes('Active') && !(await buttonDisabled('撤销 Grant')))
  report.check('点击撤销 Grant 打开确认框', (await clickBtn('撤销 Grant')) === 'OK')
  await waitFor(async () => (await confirmText()).includes('demo01_grant'), { timeout: 5000, label: 'Grant 确认框展示完整编号' })
  report.check('确认框包含确认与取消按钮', (await confirmText()).includes('确认撤销 Grant') && (await confirmText()).includes('取消'))
  report.check('取消撤销 Grant 按钮可用', (await clickBtn('取消')) === 'OK')
  await waitFor(async () => !(await ev(`!!document.querySelector('.confirm-box')`)), { timeout: 5000, label: '取消后确认框关闭' })
  report.check('取消不发请求且不产生待查记录', (await stored())?.write === null && (await cardText('创建 / 查询 Grant')).includes('Active') && !(await buttonDisabled('撤销 Grant')))

  report.check('再次点击撤销 Grant 打开确认框', (await clickBtn('撤销 Grant')) === 'OK')
  await waitFor(async () => (await confirmText()).includes('demo01_grant'), { timeout: 5000, label: 'Grant 再次确认框' })
  report.check('确认撤销 Grant 按钮可用', (await clickBtn('确认撤销 Grant')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('Grant 已在本地 mock 撤销') && !document.querySelector('.confirm-box')`), { timeout: 8000, label: 'Grant 撤销成功回读' })
  const grantRevokedText = await cardText('创建 / 查询 Grant')
  const storeAfterGrant = await mockStore()
  report.check('Grant 成功后回读并展示 Revoked', grantRevokedText.includes('Revoked') && grantRevokedText.includes('mock 本地结果（无链上交易，不代表 VALID）'))
  report.check('Grant mock 状态已持久化为 Revoked', storeAfterGrant?.grants?.demo01_grant?.status === 'Revoked' && storeAfterGrant.grants.demo01_grant.lastTxId === 'mock_revoke_grant_demo01_grant')
  report.check('Grant 撤销成功后清除待查记录', (await stored())?.write === null)
  report.check('已撤销 Grant 不开放重复撤销', await buttonDisabled('撤销 Grant') && (await clickBtn('撤销 Grant')) === 'DISABLED')

  await cdp.send('Page.reload', { ignoreCache: true })
  await mounted()
  await waitFor(() => ev(`document.body.innerText.includes('Grant 信息') && document.body.innerText.includes('Revoked')`), { timeout: 10000, label: '刷新后恢复已撤销 Grant' })
  report.check('刷新后已撤销 Grant 仍不开放撤销', await buttonDisabled('撤销 Grant'))

  // ---- 2. Grant 错误反馈：mock 返回 404 NOT_FOUND，不伪装成功 ----
  await createTaskAndGrant('revoke_task_02', 'revoke_grant_02')
  await ev(`(() => { const raw = localStorage.getItem('chainpermit.mock.procurement.v1'); const s = JSON.parse(raw); delete s.grants.revoke_grant_02; localStorage.setItem('chainpermit.mock.procurement.v1', JSON.stringify(s)); })()`)
  report.check('404 场景打开 Grant 确认框', (await clickBtn('撤销 Grant')) === 'OK')
  await waitFor(async () => (await confirmText()).includes('revoke_grant_02'), { timeout: 5000, label: '404 场景确认框' })
  report.check('404 场景确认按钮可用', (await clickBtn('确认撤销 Grant')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('NOT_FOUND（HTTP 404）') && document.body.innerText.includes('未查到该 Grant')`), { timeout: 8000, label: 'Grant 404 错误反馈' })
  report.check('Grant 404 错误反馈后不保留待查记录', (await stored())?.write === null && !(await ev(`!!document.querySelector('.confirm-box')`)))
  report.check('Grant 404 不把页面对象伪装为 Revoked', (await cardText('创建 / 查询 Grant')).includes('Active'))

  // ---- 3. Permit 撤销：种子 Active Permit，确认/取消、成功回读、已撤销禁用 ----
  await setInput('taskId', 'revoke_task_03')
  await setInput('grantId', 'revoke_grant_03')
  await clickBtn('创建 Task')
  await waitFor(() => ev(`document.body.innerText.includes('revoke_task_03') && document.body.innerText.includes('任务信息')`), { label: 'Permit 场景 Task 卡片' })
  await setInput('runTaskId', 'revoke_task_03')
  await setInput('runId', 'run_revoke_03')
  await clickBtn('启动 Run')
  await waitFor(() => ev(`document.body.innerText.includes('等待审批')`), { timeout: 12000, label: 'Run 等待审批' })
  await clickBtn('查看方案')
  await waitFor(() => ev(`document.body.innerText.includes('PendingApproval')`), { timeout: 8000, label: 'Plan 卡片' })
  await setInput('approvalId', 'appr_revoke_03')
  await clickBtn('提交审批')
  await waitFor(() => ev(`document.body.innerText.includes('审批结果（Approval）') && document.body.innerText.includes('Approved')`), { timeout: 10000, label: 'Approval Approved' })

  await ev(`(() => {
    const raw = localStorage.getItem('chainpermit.mock.procurement.v1');
    const s = JSON.parse(raw);
    const plan = Object.values(s.plans).find((p) => p.approvalId === 'appr_revoke_03');
    const permitId = 'p_revoke_ui_03';
    s.permits[permitId] = {
      schemaVersion: 1, permitId, approvalId: 'appr_revoke_03', grantId: 'revoke_grant_03',
      planHash: plan.planHash, supplierId: 'supplier_01', amount: plan.planSnapshot.amount,
      action: 'CREATE_ORDER', agentIdentity: 'mock:orgp-agent-01', executionId: '',
      status: 'Active', createTxId: 'mock_permit_revoke_ui_03'
    };
    s.approvals.appr_revoke_03.permitId = permitId;
    plan.permitId = permitId;
    localStorage.setItem('chainpermit.mock.procurement.v1', JSON.stringify(s));
  })()`)
  report.check('查询凭证按钮可用', (await clickBtn('查询凭证（只读 GET）')) === 'OK')
  await waitFor(async () => (await permitResultText()).includes('p_revoke_ui_03') && (await permitStatus()) === 'Active', { timeout: 8000, label: 'Permit Active 已加载' })
  report.check('Active Permit 可打开撤销确认框', (await clickBtn('撤销 Permit')) === 'OK')
  await waitFor(async () => (await confirmText()).includes('p_revoke_ui_03'), { timeout: 5000, label: 'Permit 确认框展示完整编号' })
  report.check('Permit 确认框包含确认与取消按钮', (await confirmText()).includes('确认撤销 Permit') && (await confirmText()).includes('取消'))
  report.check('取消撤销 Permit 按钮可用', (await clickBtn('取消')) === 'OK')
  await waitFor(async () => !(await ev(`!!document.querySelector('.confirm-box')`)), { timeout: 5000, label: '取消后 Permit 确认框关闭' })
  report.check('取消不发请求且 Permit 仍 Active', (await stored())?.write === null && (await permitStatus()) === 'Active' && !(await buttonDisabled('撤销 Permit')))

  report.check('再次点击撤销 Permit 打开确认框', (await clickBtn('撤销 Permit')) === 'OK')
  await waitFor(async () => (await confirmText()).includes('p_revoke_ui_03'), { timeout: 5000, label: 'Permit 再次确认框' })
  report.check('确认撤销 Permit 按钮可用', (await clickBtn('确认撤销 Permit')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('Permit 已在本地 mock 撤销') && !document.querySelector('.confirm-box')`), { timeout: 8000, label: 'Permit 撤销成功回读' })
  const permitRevokedText = await permitResultText()
  const storeAfterPermit = await mockStore()
  report.check('Permit 成功后回读并展示 Revoked', (await permitStatus()) === 'Revoked' && (await cardText('人工审批与显式发证')).includes('mock 本地结果（无链上交易，不代表 VALID）'))
  report.check('Permit mock 状态已持久化为 Revoked', storeAfterPermit?.permits?.p_revoke_ui_03?.status === 'Revoked' && storeAfterPermit.permits.p_revoke_ui_03.lastTxId === 'mock_revoke_permit_p_revoke_ui_03')
  report.check('Permit 撤销成功后清除待查记录', (await stored())?.write === null)
  report.check('已撤销 Permit 不开放重复撤销', await buttonDisabled('撤销 Permit') && (await clickBtn('撤销 Permit')) === 'DISABLED')

  // ---- 4. Permit 错误反馈：服务端已 Consumed，撤销返回 409 INVALID_STATE ----
  await ev(`(() => {
    const raw = localStorage.getItem('chainpermit.mock.procurement.v1');
    const s = JSON.parse(raw);
    const plan = Object.values(s.plans).find((p) => p.approvalId === 'appr_revoke_03');
    const permitId = 'p_revoke_ui_04';
    s.permits[permitId] = {
      schemaVersion: 1, permitId, approvalId: 'appr_revoke_03', grantId: 'revoke_grant_03',
      planHash: plan.planHash, supplierId: 'supplier_01', amount: plan.planSnapshot.amount,
      action: 'CREATE_ORDER', agentIdentity: 'mock:orgp-agent-01', executionId: '',
      status: 'Active', createTxId: 'mock_permit_revoke_ui_04'
    };
    s.approvals.appr_revoke_03.permitId = permitId;
    plan.permitId = permitId;
    localStorage.setItem('chainpermit.mock.procurement.v1', JSON.stringify(s));
  })()`)
  const clickNewPermit = await clickBtn('查询凭证（只读 GET）')
  report.check('再次查询凭证加载新的 Active Permit', clickNewPermit === 'OK', `click=${clickNewPermit}, disabled=${await buttonDisabled('查询凭证（只读 GET）')}, write=${JSON.stringify((await stored())?.write)}`)
  await waitFor(async () => (await permitResultText()).includes('p_revoke_ui_04') && (await permitStatus()) === 'Active', { timeout: 8000, label: '第二个 Active Permit' })
  await ev(`(() => { const raw = localStorage.getItem('chainpermit.mock.procurement.v1'); const s = JSON.parse(raw); s.permits.p_revoke_ui_04.status = 'Consumed'; s.permits.p_revoke_ui_04.executionId = 'e_dummy_consumed'; localStorage.setItem('chainpermit.mock.procurement.v1', JSON.stringify(s)); })()`)
  report.check('Consumed 错误场景打开 Permit 确认框', (await clickBtn('撤销 Permit')) === 'OK')
  await waitFor(async () => (await confirmText()).includes('p_revoke_ui_04'), { timeout: 5000, label: 'Consumed 场景确认框' })
  report.check('Consumed 错误场景确认按钮可用', (await clickBtn('确认撤销 Permit')) === 'OK')
  await waitFor(() => ev(`document.body.innerText.includes('INVALID_STATE（HTTP 409）') && document.body.innerText.includes('Consumed Permit 不可撤销')`), { timeout: 8000, label: 'Permit INVALID_STATE 错误反馈' })
  report.check('INVALID_STATE 后不保留待查记录且不伪装 Revoked', (await stored())?.write === null && (await permitStatus()) !== 'Revoked', `write=${JSON.stringify((await stored())?.write)}, status=${await permitStatus()}`)
  report.check('刷新凭证按钮可用', (await clickBtn('查询凭证（只读 GET）')) === 'OK')
  await waitFor(async () => (await permitStatus()) === 'Consumed', { timeout: 8000, label: 'Permit 刷新为 Consumed' })
  report.check('服务端 Consumed 后撤销按钮禁用', await buttonDisabled('撤销 Permit'), `status=${await permitStatus()}, disabled=${await buttonDisabled('撤销 Permit')}`)

  await cdp.send('Page.reload', { ignoreCache: true })
  await mounted()
  await waitFor(async () => (await permitStatus()) === 'Consumed', { timeout: 12000, label: '刷新后恢复 Consumed Permit' })
  report.check('刷新后 Consumed Permit 仍不开放撤销', await buttonDisabled('撤销 Permit'))
  report.check('全程无 JS 异常', exceptions.length === 0, exceptions.join(' | '))
  report.check('全程无 console.error', consoleErrors.length === 0, consoleErrors.join(' | '))
} catch (err) {
  report.check('场景执行完成', false, err.message)
} finally {
  const ok = report.summary('mock 模式主管 Grant / Permit 撤销')
  edge.kill()
  await staticSrv.close()
  process.exitCode = ok ? 0 : 1
}
