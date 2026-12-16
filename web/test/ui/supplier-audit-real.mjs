// 场景 5：real 模式下的供应商确认与审计核验（本机 HTTP 替身，不连真实服务）。
// 重点：确认只发一次、刷新与恢复都不重发、切单不误确认、审计证据与核验不串单。
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DIST_DIR, startStatic, startSupplierAuditDouble } from './servers.mjs'
import { launchEdge, makeEval, makeReport, setFileInput, waitFor, resolveEdge } from './cdp.mjs'

const DIST = DIST_DIR
const EDGE = resolveEdge()
const BASE = 'http://127.0.0.1:4185'
const ORDER_A = 'o_real_a'
const ORDER_B = 'o_real_b'
const ORDER_C = 'o_real_c'
const ORDER_D = 'o_real_d'
const REGISTERED = 'chainpermit evidence demo'
const MAX_BYTES = 5 * 1024 * 1024

const report = makeReport()
const staticSrv = await startStatic(DIST, 4185)
const double = await startSupplierAuditDouble(4197)
const userDataDir = await mkdtemp(join(tmpdir(), 'cp-edge-sa-real-'))
const filesDir = await mkdtemp(join(tmpdir(), 'cp-files-'))
const edge = await launchEdge({ port: 9337, userDataDir, edgePath: EDGE })
const { cdp } = edge
const ev = makeEval(cdp)

await cdp.send('Runtime.enable')
await cdp.send('Page.enable')
await cdp.send('Network.enable')
const reqs = []
cdp.on('Network.requestWillBeSent', (p) => reqs.push({ method: p.request.method, url: p.request.url }))
const exceptions = []
cdp.on('Runtime.exceptionThrown', (p) => exceptions.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text))

const confirmPosts = () => reqs.filter((r) => r.method === 'POST' && r.url.endsWith('/confirm'))
const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex')
const b64 = (text) => Buffer.from(text, 'utf8').toString('base64')
const bodyText = () => ev('document.body.innerText')
const setInput = (name, value) => ev(`(() => { const el = document.querySelector('[name="${name}"]'); if (!el) return 'MISSING'; el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); return el.value })()`)
const setCheckbox = (name, checked) => ev(`(() => { const el = document.querySelector('[name="${name}"]'); if (!el) return 'MISSING'; el.checked = ${checked}; el.dispatchEvent(new Event('change', { bubbles: true })); return el.checked })()`)
const clickBtn = (label) => ev(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(label)}); if (!b) return 'MISSING'; if (b.disabled) return 'DISABLED'; b.click(); return 'OK' })()`)
/** 显式点击并拒绝点到禁用按钮：否则后续断言会以“超时”掩盖真实原因。 */
const mustClick = async (label) => {
  const result = await clickBtn(label)
  if (result !== 'OK') throw new Error(`按钮「${label}」不可点击：${result}`)
}
const btnDisabled = (label) => ev(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(label)}); return b ? b.disabled : null })()`)
const inputValue = (name) => ev(`document.querySelector('[name="${name}"]')?.value ?? ''`)
const mounted = (name) => waitFor(() => ev(`!!document.querySelector('[name="${name}"]')`), { label: '页面挂载' })
const contains = (text, timeout = 8000) => waitFor(() => ev(`document.body.innerText.includes(${JSON.stringify(text)})`), { timeout, label: text })
const hasPending = () => ev(`!!document.querySelector('.banner-pending .pending-op')`)
const pendingOp = () => ev(`document.querySelector('.banner-pending .pending-op')?.textContent.trim() ?? ''`)
const confirmationId = async () => ((await bodyText()).match(/c_[a-f0-9]{64}/) ?? [])[0] ?? ''
const settle = () => ev('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))')
/** 等 Edge 真正退出后再删用户数据目录，否则 Windows 会因文件占用报 EBUSY。 */
const stopEdge = () => new Promise((resolve) => {
  let done = false
  const finish = () => { if (!done) { done = true; resolve() } }
  edge.proc.once('exit', finish)
  edge.kill()
  setTimeout(finish, 3000)
})
const removeDir = async (dir) => {
  for (let i = 0; i < 10; i += 1) {
    try {
      await rm(dir, { recursive: true, force: true })
      return
    } catch {
      await new Promise((r) => setTimeout(r, 200))
    }
  }
}
/** 确认按钮可用才说明当前订单已加载完成，避免旧视图让断言提前通过。 */
const waitConfirmReady = () => waitFor(async () => (await btnDisabled('确认接单')) === false, { label: '确认按钮可用' })
const querySupplier = async (orderId) => {
  await setInput('supplierOrderId', orderId)
  await mustClick('查询订单')
  await waitConfirmReady()
}
/** 证据编号自动带入说明该订单的证据清单已加载；先清空再查询，避免旧值让断言提前通过。 */
const evidenceReady = (orderId) => waitFor(
  () => ev(`document.querySelector('[name="auditEvidenceId"]')?.value === ${JSON.stringify(`ev_${orderId}`)}`),
  { label: `证据清单已加载 ${orderId}` },
)
const queryAudit = async (orderId) => {
  await setInput('auditEvidenceId', '')
  await setInput('auditOrderId', orderId)
  await mustClick('查询关联')
  await evidenceReady(orderId)
}

try {
  await cdp.send('Page.navigate', { url: `${BASE}/supplier` })
  await mounted('supplierOrderId')

  // ---- A：查询 → 切单时确认禁用 → 确认一次 → 刷新不重发 ----
  await setInput('supplierOrderId', ORDER_A)
  await clickBtn('查询订单')
  await contains('待供应商确认')
  await waitConfirmReady()
  const queryText = await bodyText()
  report.check(
    'R1 查询展示业务状态、金额与 OrgS 来源',
    queryText.includes('1900.00 元（190000 分）')
      && queryText.includes('peer-orgs-1')
      && queryText.includes(`e_${sha(`exec:${ORDER_A}`)}`),
  )

  await setInput('supplierOrderId', ORDER_B)
  await settle()
  report.check('R2 输入指向其他订单时确认禁用', (await btnDisabled('确认接单')) === true)

  await querySupplier(ORDER_A)
  await mustClick('确认接单')
  await contains('已确认接单')
  const firstConfirmation = await confirmationId()
  const postsAfterFirst = double.confirmPosts()
  report.check('R3 确认成功并展示 confirmationId', firstConfirmation === `c_${sha(ORDER_A)}`, firstConfirmation.slice(0, 12))
  report.check(
    'R4 首次确认只发一次 POST',
    postsAfterFirst === 1 && confirmPosts().length === 1,
    `server=${postsAfterFirst} cdp=${confirmPosts().length}`,
  )

  await cdp.send('Page.reload', { ignoreCache: true })
  await mounted('supplierOrderId')
  await contains('已确认接单')
  report.check(
    'R5 刷新按原 ID 恢复且 confirmationId 不变',
    (await inputValue('supplierOrderId')) === ORDER_A && (await confirmationId()) === firstConfirmation,
  )
  report.check(
    'R6 刷新不重发确认 POST',
    double.confirmPosts() === postsAfterFirst && confirmPosts().length === postsAfterFirst,
    `server=${double.confirmPosts()} cdp=${confirmPosts().length}`,
  )

  // ---- B：切到另一单后不得确认旧单 ----
  await querySupplier(ORDER_B)
  await setInput('supplierOrderId', ORDER_A)
  await settle()
  report.check('R7 输入回切到已确认旧单时确认禁用', (await btnDisabled('确认接单')) === true)
  await setInput('supplierOrderId', ORDER_B)
  await settle()
  report.check('R8 切单过程中未产生额外确认 POST', double.confirmPosts() === postsAfterFirst, `server=${double.confirmPosts()}`)

  // ---- C：202 待查 → 按原操作号查询 VALID → 恢复且不重发 ----
  double.state.confirmQueue.push({ status: '202', operation: 'VALID' })
  await querySupplier(ORDER_C)
  await mustClick('确认接单')
  await waitFor(hasPending, { label: 'C 待查横幅' })
  const postsAfterPending = double.confirmPosts()
  report.check('R9 202 展示原 operationId', (await pendingOp()) === `op_confirm_${ORDER_C}`, await pendingOp())
  report.check('R10 待查时不显示确认成功', !(await bodyText()).includes('确认成功'))
  report.check('R11 待查只发一次 POST', postsAfterPending === postsAfterFirst + 1, `server=${postsAfterPending}`)

  await mustClick('查询确认结果')
  await contains('订单已确认并刷新')
  await contains('已确认接单')
  const opsGets = double.stats.gets.filter((g) => g.path === `/api/v1/operations/op_confirm_${ORDER_C}`)
  report.check('R12 按原操作号查询后恢复为已确认', opsGets.length === 1 && !(await hasPending()))
  report.check('R13 恢复过程不重发确认 POST', double.confirmPosts() === postsAfterPending, `server=${double.confirmPosts()}`)

  // ---- D：202 UNKNOWN → 刷新保留原操作号 → 仍不重发 ----
  double.state.confirmQueue.push({ status: '202', operation: 'UNKNOWN' })
  await querySupplier(ORDER_D)
  await mustClick('确认接单')
  await waitFor(hasPending, { label: 'D 待查横幅' })
  const postsBeforeReload = double.confirmPosts()
  await cdp.send('Page.reload', { ignoreCache: true })
  await mounted('supplierOrderId')
  await waitFor(hasPending, { label: '刷新后待查横幅' })
  report.check(
    'R14 刷新保留原 operationId 与原订单号',
    (await pendingOp()) === `op_confirm_${ORDER_D}` && (await inputValue('supplierOrderId')) === ORDER_D,
  )
  report.check('R15 刷新不重发确认 POST', double.confirmPosts() === postsBeforeReload, `server=${double.confirmPosts()}`)
  await mustClick('查询确认结果')
  await contains('仍为 UNKNOWN')
  report.check('R16 UNKNOWN 不自动重发', double.confirmPosts() === postsBeforeReload, `server=${double.confirmPosts()}`)

  // ---- E：审计关联、证据核验与内容边界 ----
  await cdp.send('Page.navigate', { url: `${BASE}/audit` })
  await mounted('auditOrderId')
  await queryAudit(ORDER_A)
  const auditText = await bodyText()
  report.check(
    'R17 关联四类对象与五类历史',
    auditText.includes(`grant_${ORDER_A}`) && auditText.includes(`approval_${ORDER_A}`)
      && auditText.includes(`p_${sha(`permit:${ORDER_A}`)}`)
      && auditText.includes(`e_${sha(`exec:${ORDER_A}`)}`)
      && (auditText.match(/ 条/g) ?? []).length === 5,
  )

  await setInput('auditEvidenceContent', b64(REGISTERED))
  await mustClick('核验文件')
  await contains('摘要一致')
  report.check('R18 相同内容核验为 MATCH', (await bodyText()).includes('摘要一致'))

  await setInput('auditEvidenceContent', b64('tampered content'))
  await mustClick('核验文件')
  await contains('摘要不一致')
  report.check('R19 不同内容核验为 MISMATCH', (await bodyText()).includes('摘要不一致'))

  // 空串代表零字节文件：必须真的发送 contentBase64，不能当作缺文件
  await setInput('auditEvidenceContent', '')
  await mustClick('核验文件')
  await contains('摘要不一致')
  const zeroByte = double.verifyCalls().at(-1)
  report.check('R20 空串按零字节文件发送', zeroByte?.omitted === false && zeroByte?.chars === 0, JSON.stringify(zeroByte))

  await setCheckbox('auditOmitContent', true)
  await mustClick('核验文件')
  await contains('CONTENT_NOT_PROVIDED')
  report.check('R21 缺文件时省略 contentBase64', double.verifyCalls().at(-1)?.omitted === true)

  // 非法 base64 在发送前被拦下，服务端不应收到请求
  await setCheckbox('auditOmitContent', false)
  const callsBeforeInvalid = double.verifyCalls().length
  await setInput('auditEvidenceContent', 'not base64!')
  await mustClick('核验文件')
  await contains('INVALID_ARGUMENT')
  report.check('R22 非法 base64 预检拦截且不发请求', double.verifyCalls().length === callsBeforeInvalid)

  // 超过 5 MiB 的本地文件在读入内存前被拒绝
  const oversizeFile = join(filesDir, 'oversize.bin')
  await writeFile(oversizeFile, Buffer.alloc(MAX_BYTES + 1))
  const callsBeforeOversize = double.verifyCalls().length
  await setFileInput(cdp, 'input[name="auditEvidenceFile"]', oversizeFile)
  await contains('超过 5 MiB 上限')
  report.check(
    'R23 超限文件未读取也未发请求',
    double.verifyCalls().length === callsBeforeOversize && (await inputValue('auditEvidenceContent')) === '',
  )

  // 真实文件选择路径：读入内容后核验为一致
  const okFile = join(filesDir, 'evidence.txt')
  await writeFile(okFile, REGISTERED, 'utf8')
  await setFileInput(cdp, 'input[name="auditEvidenceFile"]', okFile)
  await waitFor(() => ev(`document.querySelector('[name="auditEvidenceContent"]').value.length > 0`), { label: '文件内容已读入' })
  await mustClick('核验文件')
  await contains('摘要一致')
  report.check('R24 选择本地文件后核验为 MATCH', (await bodyText()).includes('摘要一致'))

  // ---- F：切单后旧订单的证据响应不得写回 ----
  await queryAudit(ORDER_A)
  double.state.holdNextEvidence = true
  await mustClick('刷新证据清单')
  await waitFor(() => double.heldEvidenceCount() === 1, { label: 'A 证据响应挂起' })
  // 关联查询只受 loading 限制，证据请求在途时仍可切单。
  await queryAudit(ORDER_B)
  double.releaseEvidence()
  await ev('new Promise((r) => setTimeout(r, 500))')
  const afterSwitch = await bodyText()
  report.check(
    'R25 切单后旧订单证据不写回',
    afterSwitch.includes(`ev_${ORDER_B}`) && !afterSwitch.includes(`ev_${ORDER_A}`),
    afterSwitch.includes(`ev_${ORDER_A}`) ? '仍出现旧证据' : '',
  )

  // ---- G：跨订单证据核验、缺失关联与未知订单 ----
  await setInput('auditEvidenceId', `ev_${ORDER_A}`)
  await setInput('auditEvidenceContent', b64(REGISTERED))
  await mustClick('核验文件')
  await contains('EVIDENCE_NOT_FOUND')
  report.check('R26 跨订单证据核验返回 NOT_FOUND', (await bodyText()).includes('EVIDENCE_NOT_FOUND'))

  await setInput('auditOrderId', 'o_real_missing')
  await mustClick('查询关联')
  await contains('缺失项不代表订单不存在')
  report.check('R27 缺失关联单独提示', (await bodyText()).includes('OrgA 未查到：Approval、history:Approval'))

  await setInput('auditOrderId', 'missing_order_404')
  await mustClick('查询关联')
  await contains('NOT_FOUND')
  report.check('R28 未知订单显示 NOT_FOUND', (await bodyText()).includes('NOT_FOUND'))
  report.check('无 JS 异常', exceptions.length === 0, exceptions.join(' | '))
} catch (err) {
  report.check('场景执行完成', false, err.message)
} finally {
  const ok = report.summary('场景 5（real 供应商确认 / 审计核验）')
  await stopEdge()
  await staticSrv.close()
  await double.close()
  await removeDir(filesDir)
  await removeDir(userDataDir)
  process.exitCode = ok ? 0 : 1
}
