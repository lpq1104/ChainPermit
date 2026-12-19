// 场景 5：real 模式下的供应商确认与审计核验（本机 HTTP 替身，不连真实服务）。
// 重点：确认只发一次、刷新与恢复都不重发、切单不误确认、审计证据与核验不串单。
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DIST_DIR, TEST_TOKENS, startStatic, startSupplierAuditDouble } from './servers.mjs'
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
const netFinished = new Set()
cdp.on('Network.requestWillBeSent', (p) => reqs.push({
  requestId: p.requestId, method: p.request.method, url: p.request.url,
}))
cdp.on('Network.loadingFinished', (p) => netFinished.add(p.requestId))
const exceptions = []
cdp.on('Runtime.exceptionThrown', (p) => exceptions.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text))

const confirmPosts = () => reqs.filter((r) => r.method === 'POST' && r.url.endsWith('/confirm'))
const lastRequestId = (match) => [...reqs].reverse().find(match)?.requestId ?? ''
/** 等浏览器确实收完某个响应（CDP loadingFinished），用于证明“旧响应在切单之后才到达”。 */
const waitResponseDone = (requestId, label) => waitFor(() => netFinished.has(requestId), { label })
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
  const supplierBearer = `Bearer ${TEST_TOKENS.supplier}`
  report.check('R12 按原操作号查询后恢复为已确认', opsGets.length === 1 && !(await hasPending()))
  report.check('R13 恢复过程不重发确认 POST', double.confirmPosts() === postsAfterPending, `server=${double.confirmPosts()}`)
  report.check(
    'R13a 供应商订单/确认/Operation 请求都用供应商会话令牌',
    double.stats.posts.every((p) => p.authorization === supplierBearer)
      && opsGets.every((g) => g.authorization === supplierBearer)
      && double.stats.gets.filter((g) => g.path.startsWith('/api/v1/orders/')).every((g) => g.authorization === supplierBearer),
    `post=${double.stats.posts[0]?.authorization ?? ''} op=${opsGets[0]?.authorization ?? ''}`,
  )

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

  // ---- P：待查阻断与恢复边界（P = pending）----
  const ORDER_E = 'o_real_e'
  const ORDER_F = 'o_real_f'
  const ORDER_G = 'o_real_g'
  const ORDER_H = 'o_real_h'
  const ORDER_I = 'o_real_i'
  const pendingBanner = () => ev(`[...document.querySelectorAll('.banner-pending')].some((el) => el.textContent.includes('确认结果待查'))`)
  const hasPendingOp = () => ev(`!!document.querySelector('.banner-pending .pending-op')`)
  /**
   * 待查横幅在 POST 发出前就会出现（“确认请求在途”），不能当作响应已处理的信号。
   * 只有请求结束（成功/失败/断连）后横幅才不再显示在途文案。
   */
  const pendingSettled = () => ev(`(() => { const el = [...document.querySelectorAll('.banner-pending')].find((x) => x.textContent.includes('确认结果待查')); return !!el && !el.textContent.includes('确认请求在途') })()`)
  /** 待查时“查询订单”仍可用，但不能用 waitConfirmReady（确认本就被禁用）。 */
  const querySupplierWhilePending = async (orderId) => {
    await setInput('supplierOrderId', orderId)
    await mustClick('查询订单')
    await contains(`e_${sha(`exec:${orderId}`)}`)
  }

  report.check('P1 待查时确认按钮禁用', (await btnDisabled('确认接单')) === true)
  const postsBeforeBlocked = double.confirmPosts()
  report.check(
    'P2 待查时点击确认不发请求',
    (await clickBtn('确认接单')) === 'DISABLED' && double.confirmPosts() === postsBeforeBlocked,
  )

  await querySupplierWhilePending(ORDER_E)
  report.check('P3 查询其他订单不丢待查记录', (await pendingOp()) === `op_confirm_${ORDER_D}`, await pendingOp())
  report.check('P4 其他订单加载后确认仍禁用', (await btnDisabled('确认接单')) === true)

  // D 的操作后来确认 VALID：按原操作号恢复后清除待查记录
  double.setOperationStatus(`op_confirm_${ORDER_D}`, 'VALID')
  double.markConfirmed(ORDER_D)
  await mustClick('查询确认结果')
  await contains('订单已确认并刷新')
  report.check('P5 待查后来 VALID 时按原操作号恢复', !(await pendingBanner()))

  // VALID 但订单回读失败：保留原操作号
  double.state.confirmQueue.push({ status: '202', operation: 'VALID' })
  await querySupplier(ORDER_E)
  await mustClick('确认接单')
  await waitFor(pendingSettled, { label: 'E 202 响应已处理' })
  // 待查横幅先出现（请求在途），操作号要等 202 响应才出现，避免读到空值。
  await waitFor(hasPendingOp, { label: 'E 操作号展示' })
  report.check('P6 202 后展示原 operationId', (await pendingOp()) === `op_confirm_${ORDER_E}`, await pendingOp())
  double.state.orderGetStatus = '503'
  await mustClick('查询确认结果')
  await contains('订单回读失败')
  report.check(
    'P7 Operation 成功但订单回读失败时保留待查',
    (await pendingBanner()) && (await pendingOp()) === `op_confirm_${ORDER_E}`,
  )
  double.state.orderGetStatus = '200'
  await mustClick('查询确认结果')
  await contains('订单已确认并刷新')
  report.check('P8 回读成功后清除待查记录', !(await pendingBanner()))

  // INVALID：回读成功后才清除，并允许人工重新确认
  double.state.confirmQueue.push({ status: '202', operation: 'INVALID' })
  await querySupplier(ORDER_F)
  await mustClick('确认接单')
  await waitFor(pendingSettled, { label: 'F 202 响应已处理' })
  await waitFor(hasPendingOp, { label: 'F 操作号展示' })
  const postsBeforeInvalid = double.confirmPosts()
  await mustClick('查询确认结果')
  await contains('为 INVALID')
  report.check('P9 INVALID 后清除待查并展示校验码', !(await pendingBanner()) && (await bodyText()).includes('MVLS_INVALID'))
  report.check('P10 INVALID 且回读成功后允许重新确认', (await btnDisabled('确认接单')) === false)
  report.check('P11 INVALID 分支不重发确认', double.confirmPosts() === postsBeforeInvalid)

  // VALID 但业务状态仍待确认：保留原操作号继续核对
  double.state.confirmQueue.push({ status: '202', operation: 'VALID', commit: false })
  await querySupplier(ORDER_I)
  await mustClick('确认接单')
  await waitFor(pendingSettled, { label: 'I 202 响应已处理' })
  await waitFor(hasPendingOp, { label: 'I 操作号展示' })
  const postsBeforeValidPending = double.confirmPosts()
  await mustClick('查询确认结果')
  await contains('但订单仍为待确认')
  report.check('P12 VALID 但业务仍待确认时保留原操作号', (await pendingOp()) === `op_confirm_${ORDER_I}`)
  report.check('P13 该分支不重发确认', double.confirmPosts() === postsBeforeValidPending)

  // 请求在途时刷新：保留原订单号且不重复确认
  double.setOperationStatus(`op_confirm_${ORDER_I}`, 'INVALID')
  await mustClick('查询确认结果')
  await contains('为 INVALID')
  double.state.confirmQueue.push('hold')
  await querySupplier(ORDER_G)
  await mustClick('确认接单')
  await waitFor(() => double.heldConfirmCount() === 1, { label: 'G 确认请求在途' })
  const postsBeforeFlight = double.confirmPosts()
  report.check('P14 请求在途时显示原订单号待查', (await bodyText()).includes(`订单 ${ORDER_G}`))
  await cdp.send('Page.reload', { ignoreCache: true })
  await mounted('supplierOrderId')
  await waitFor(pendingBanner, { label: '刷新后待查横幅' })
  report.check(
    'P15 请求在途刷新保留原订单号',
    (await inputValue('supplierOrderId')) === ORDER_G && (await bodyText()).includes(`订单 ${ORDER_G}`),
  )
  report.check('P16 请求在途刷新不新增 POST', double.confirmPosts() === postsBeforeFlight, `server=${double.confirmPosts()}`)
  double.releaseConfirm()

  // 断连无操作号：按原订单号核对，记录保留
  double.markConfirmed(ORDER_G)
  await mustClick('查询确认结果')
  await contains('已按原订单号刷新')
  // 断连无操作号：浏览器会重试被中断的 POST，替身需持续拒绝直到页面进入待查。
  double.state.resetConfirmAll = true
  await querySupplier(ORDER_H)
  const postsBeforeReset = double.confirmPosts()
  await mustClick('确认接单')
  // 等确认请求真正结束（横幅不再显示“请求在途”），再记录基线并点恢复。
  await waitFor(pendingSettled, { label: 'H 断连待查已稳定' })
  double.state.resetConfirmAll = false
  const resetDelta = double.confirmPosts() - postsBeforeReset
  report.check(
    'P17 断连后保留原订单号且无操作号',
    (await hasPendingOp()) === false && (await bodyText()).includes(`订单 ${ORDER_H}`),
    `POST 增量=${resetDelta}`,
  )
  const hOrderGets = () => double.stats.gets.filter((g) => g.path === `/api/v1/orders/${ORDER_H}`).length
  const getsBeforeResolve = hOrderGets()
  const postsAtSettle = double.confirmPosts()
  await mustClick('查询确认结果')
  await contains('订单仍为待确认')
  report.check(
    'P18 无操作号时按原订单号查询并保留记录且不新增 POST',
    (await pendingBanner()) && hOrderGets() === getsBeforeResolve + 1 && double.confirmPosts() === postsAtSettle,
    `order GET=${hOrderGets()} POST=${double.confirmPosts()}`,
  )
  // 后续用例需要能再次确认：按原订单号核对到已确认后清掉 H 的待查记录。
  double.markConfirmed(ORDER_H)
  await mustClick('查询确认结果')
  await contains('已按原订单号刷新')

  // ---- Q：恢复时的归属核对与失败语义 ----
  const ORDER_J = 'o_real_j'
  const ORDER_K = 'o_real_k'
  const ORDER_L = 'o_real_l'
  const ORDER_M = 'o_real_m'
  const ORDER_N = 'o_real_n'
  const ORDER_O = 'o_real_o'
  const ORDER_P = 'o_real_p'
  const ORDER_Q = 'o_real_q'
  const ORDER_R = 'o_real_r'
  const ORDER_S = 'o_real_s'
  const ORDER_T = 'o_real_t'
  const ORDER_U = 'o_real_u'
  const ORDER_V = 'o_real_v'
  const ORDER_W = 'o_real_w'
  const ORDER_X = 'o_real_x'
  const ORDER_Y = 'o_real_y'
  const ORDER_Z = 'o_real_z'
  const ORDER_AA = 'o_real_aa'
  const ORDER_AB = 'o_real_ab'
  const ORDER_AC = 'o_real_ac'
  /** 制造一次 202 待查（不落业务状态），等页面处理完响应并展示操作号。 */
  const startPending202 = async (orderId, operation = 'VALID') => {
    double.state.confirmQueue.push({ status: '202', operation, commit: false })
    await querySupplier(orderId)
    await mustClick('确认接单')
    await waitFor(pendingSettled, { label: `${orderId} 202 响应已处理` })
    await waitFor(hasPendingOp, { label: `${orderId} 操作号展示` })
  }

  // 返回的操作号不是原操作号：不当作本单结果
  await startPending202(ORDER_J)
  const opJ = `op_confirm_${ORDER_J}`
  double.setOperationFields(opJ, { operationId: 'op_forged_other' })
  await mustClick('查询确认结果')
  await contains('与原操作号')
  report.check(
    'Q1 返回的操作号与原操作号不一致时保留待查',
    (await pendingBanner()) && (await pendingOp()) === opJ,
  )
  double.setOperationFields(opJ, { operationId: opJ })
  double.setOperationStatus(opJ, 'VALID')
  double.markConfirmed(ORDER_J)
  await mustClick('查询确认结果')
  await contains('订单已确认并刷新')
  report.check('Q2 归属核对通过后按原操作号恢复', !(await pendingBanner()))

  // resourceId 指向其他订单：不更新订单、不解锁确认
  await startPending202(ORDER_K)
  const opK = `op_confirm_${ORDER_K}`
  double.setOperationFields(opK, { resourceId: 'o_other_order' })
  await mustClick('查询确认结果')
  await contains('与待查订单')
  report.check(
    'Q3 resourceId 与待查订单不一致时保留待查且不更新订单',
    (await pendingBanner()) && (await pendingOp()) === opK && (await bodyText()).includes('待供应商确认'),
  )
  double.setOperationFields(opK, { resourceId: ORDER_K })
  double.setOperationStatus(opK, 'VALID')
  double.markConfirmed(ORDER_K)
  await mustClick('查询确认结果')
  await contains('订单已确认并刷新')

  // resourceType 不是 Order：不当作订单确认结果
  await startPending202(ORDER_L)
  const opL = `op_confirm_${ORDER_L}`
  double.setOperationFields(opL, { resourceType: 'Evidence' })
  await mustClick('查询确认结果')
  await contains('不是订单确认')
  report.check(
    'Q4 resourceType 不是 Order 时保留待查',
    (await pendingBanner()) && (await pendingOp()) === opL,
  )
  double.setOperationFields(opL, { resourceType: 'Order' })
  double.setOperationStatus(opL, 'VALID')
  double.markConfirmed(ORDER_L)
  await mustClick('查询确认结果')
  await contains('订单已确认并刷新')

  // requestId 与订单号无关：省略 resourceId 后，requestId 不同也不构成归属冲突
  await startPending202(ORDER_M)
  const opM = `op_confirm_${ORDER_M}`
  double.setOperationFields(opM, { requestId: 'req_some_other_request', resourceId: undefined })
  double.setOperationStatus(opM, 'VALID')
  double.markConfirmed(ORDER_M)
  await mustClick('查询确认结果')
  await contains('订单已确认并刷新')
  report.check('Q5 requestId 不同不作为归属冲突', !(await pendingBanner()))

  // 503 DEPENDENCY_UNAVAILABLE：确定未提交，清除占位并允许重新确认
  double.state.confirmQueue.push({ status: 503 })
  await querySupplier(ORDER_N)
  await mustClick('确认接单')
  await contains('DEPENDENCY_UNAVAILABLE')
  report.check(
    'Q6 503 确定未提交时清除待查占位',
    !(await pendingBanner()) && (await btnDisabled('确认接单')) === false,
  )

  // 无契约错误码的 503（代理返回非 JSON）：不能证明未提交，保留待查
  double.state.confirmQueue.push({ status: 'bare503' })
  await querySupplier(ORDER_S)
  await mustClick('确认接单')
  await waitFor(pendingSettled, { label: 'S 裸 503 待查' })
  report.check(
    'Q6a 无契约错误码的 503 不解除待查',
    (await pendingBanner()) && (await btnDisabled('确认接单')) === true,
  )
  double.markConfirmed(ORDER_S)
  await mustClick('查询确认结果')
  await contains('已按原订单号刷新')

  // 契约内的 409 + COMMIT_INVALID：先回读原订单（仍待确认）后才重新开放确认
  double.state.confirmQueue.push({ status: 409, code: 'COMMIT_INVALID', validationCode: 'MVLS_INVALID' })
  await querySupplier(ORDER_X)
  const postsBeforeX = double.confirmPosts()
  await mustClick('确认接单')
  await contains('COMMIT_INVALID')
  await waitConfirmReady()
  report.check(
    'Q6b 409 COMMIT_INVALID 回读成功后清除待查占位',
    !(await pendingBanner()) && (await btnDisabled('确认接单')) === false
      && double.confirmPosts() === postsBeforeX + 1,
    `POST=${double.confirmPosts()}`,
  )

  // 409 COMMIT_INVALID 但订单回读失败：保留待查、不解锁确认
  double.state.confirmQueue.push({ status: 409, code: 'COMMIT_INVALID' })
  await querySupplier(ORDER_AC)
  double.state.orderGetStatus = '503'
  await mustClick('确认接单')
  await waitFor(pendingSettled, { label: 'AC 409 后回读失败待查' })
  double.state.orderGetStatus = '200'
  report.check(
    'Q6e 409 后订单回读失败时保留待查且不解锁',
    (await pendingBanner()) && (await btnDisabled('确认接单')) === true,
  )
  double.markConfirmed(ORDER_AC)
  await mustClick('查询确认结果')
  await contains('已按原订单号刷新')

  // 状态码与错误码不匹配（500 + COMMIT_INVALID）：不能证明未生效，保留待查
  double.state.confirmQueue.push({ status: 500, code: 'COMMIT_INVALID' })
  await querySupplier(ORDER_Y)
  await mustClick('确认接单')
  await waitFor(pendingSettled, { label: 'Y 500+COMMIT_INVALID 待查' })
  report.check(
    'Q6c 500 配 COMMIT_INVALID 不解除待查',
    (await pendingBanner()) && (await hasPendingOp()) === false && (await btnDisabled('确认接单')) === true,
  )
  double.markConfirmed(ORDER_Y)
  await mustClick('查询确认结果')
  await contains('已按原订单号刷新')

  // 409 COMMIT_INVALID 但交易状态为 VALID：判定冲突，保留待查
  double.state.confirmQueue.push({ status: 409, code: 'COMMIT_INVALID', transaction: 'VALID' })
  await querySupplier(ORDER_Z)
  await mustClick('确认接单')
  await waitFor(pendingSettled, { label: 'Z 409+VALID 待查' })
  report.check(
    'Q6d COMMIT_INVALID 与 transaction.status=VALID 冲突时保留待查',
    (await pendingBanner()) && (await btnDisabled('确认接单')) === true,
  )
  double.markConfirmed(ORDER_Z)
  await mustClick('查询确认结果')
  await contains('已按原订单号刷新')

  // 500 未分类错误：结果未知，保留待查
  double.state.confirmQueue.push({ status: 500 })
  await querySupplier(ORDER_O)
  await mustClick('确认接单')
  await waitFor(pendingSettled, { label: 'O 500 待查' })
  report.check('Q7 500 未分类错误按结果未知保留待查', (await pendingBanner()) && (await hasPendingOp()) === false)
  await mustClick('查询确认结果')
  await contains('订单仍为待确认')
  double.markConfirmed(ORDER_O)
  await mustClick('查询确认结果')
  await contains('已按原订单号刷新')
  report.check('Q8 按原订单号核对到已确认后清除待查', !(await pendingBanner()))

  // 500 且 transaction.status=UNKNOWN：保留待查
  double.state.confirmQueue.push({ status: 500, transaction: 'UNKNOWN' })
  await querySupplier(ORDER_P)
  await mustClick('确认接单')
  await waitFor(pendingSettled, { label: 'P 500+UNKNOWN 待查' })
  report.check('Q9 500 且 transaction.status=UNKNOWN 保留待查', await pendingBanner())
  double.markConfirmed(ORDER_P)
  await mustClick('查询确认结果')
  await contains('已按原订单号刷新')

  // 200 但响应体不可解析：响应丢失，按结果未知保留
  double.state.confirmQueue.push({ status: 'badbody' })
  await querySupplier(ORDER_Q)
  await mustClick('确认接单')
  await waitFor(pendingSettled, { label: 'Q 坏响应体待查' })
  report.check('Q10 确认响应体不可解析时按结果未知保留', (await pendingBanner()) && (await hasPendingOp()) === false)
  double.markConfirmed(ORDER_Q)
  await mustClick('查询确认结果')
  await contains('已按原订单号刷新')

  // 200 但返回其他订单：不当作本单成功
  double.state.confirmQueue.push({ status: 'mismatch' })
  await querySupplier(ORDER_R)
  await mustClick('确认接单')
  await waitFor(pendingSettled, { label: 'R 错订单响应待查' })
  report.check(
    'Q11 确认返回其他订单时不当作本单成功',
    (await pendingBanner()) && (await bodyText()).includes('不一致'),
  )
  double.markConfirmed(ORDER_R)
  await mustClick('查询确认结果')
  await contains('已按原订单号刷新')
  report.check('Q12 归属异常核对后清除待查记录', !(await pendingBanner()))

  // 200 ok:true 但缺少 data：不当作成功，也不清除待查
  double.state.confirmQueue.push({ status: 'nodata' })
  await querySupplier(ORDER_T)
  await mustClick('确认接单')
  await waitFor(pendingSettled, { label: 'T 缺 data 待查' })
  report.check(
    'Q13 成功响应缺 data 时不当作成功且保留待查',
    (await pendingBanner()) && !(await bodyText()).includes('确认成功'),
  )
  double.markConfirmed(ORDER_T)
  await mustClick('查询确认结果')
  await contains('已按原订单号刷新')

  // 回读返回其他订单（已确认的 A）：不得当作本单结果，也不得更新页面
  await startPending202(ORDER_U)
  const opU = `op_confirm_${ORDER_U}`
  double.setOrderGetAlias(ORDER_U, ORDER_A)
  await mustClick('查询确认结果')
  await contains('与原订单')
  report.check(
    'Q14 回读返回其他订单时保留待查且不展示错单',
    (await pendingBanner()) && (await pendingOp()) === opU
      && !(await bodyText()).includes(`e_${sha(`exec:${ORDER_A}`)}`),
  )
  double.setOrderGetAlias(ORDER_U, '')
  double.setOperationStatus(opU, 'VALID')
  double.markConfirmed(ORDER_U)
  await mustClick('查询确认结果')
  await contains('订单已确认并刷新')

  // 刷新时遇到错单响应：待查记录保留，页面不展示错单
  await startPending202(ORDER_V)
  const opV = `op_confirm_${ORDER_V}`
  const postsBeforeReloadV = double.confirmPosts()
  double.setOrderGetAlias(ORDER_V, ORDER_A)
  await cdp.send('Page.reload', { ignoreCache: true })
  await mounted('supplierOrderId')
  // 待查横幅可从本地会话先恢复，必须等错单响应真正被处理（页面显示 RESPONSE_MISMATCH）。
  await contains('RESPONSE_MISMATCH')
  report.check(
    'Q15 刷新遇到错单响应时保留待查且不展示错单',
    (await pendingOp()) === opV && (await bodyText()).includes('与原订单')
      && !(await bodyText()).includes(`e_${sha(`exec:${ORDER_A}`)}`)
      && double.confirmPosts() === postsBeforeReloadV,
    `POST=${double.confirmPosts()}`,
  )
  double.setOrderGetAlias(ORDER_V, '')
  double.markConfirmed(ORDER_V)
  await mustClick('查询确认结果')
  await contains('订单已确认并刷新')

  // 操作状态不在契约取值内：不当作 VALID/INVALID 处理
  await startPending202(ORDER_W)
  const opW = `op_confirm_${ORDER_W}`
  double.setOperationFields(opW, { status: 'WEIRD' })
  await mustClick('查询确认结果')
  await contains('不在契约取值内')
  report.check('Q16 操作状态不在契约取值内时保留待查', (await pendingBanner()) && (await pendingOp()) === opW)
  double.setOperationFields(opW, { status: 'VALID' })
  double.markConfirmed(ORDER_W)
  await mustClick('查询确认结果')
  await contains('订单已确认并刷新')

  // 待查在 AA 单，查询并保存 AB 单后刷新：AB 的 GET 错返已确认的 AA（订单号不同），不得清掉 AA 的待查记录
  await startPending202(ORDER_AA)
  const opAA = `op_confirm_${ORDER_AA}`
  await querySupplierWhilePending(ORDER_AB)
  const postsBeforeReloadAA = double.confirmPosts()
  double.markConfirmed(ORDER_AA)
  double.setOrderGetAlias(ORDER_AB, ORDER_AA)
  await cdp.send('Page.reload', { ignoreCache: true })
  await mounted('supplierOrderId')
  await contains('RESPONSE_MISMATCH')
  report.check(
    'Q17 待查期间切单后刷新遇错单不清掉原待查',
    (await pendingOp()) === opAA && (await inputValue('supplierOrderId')) === ORDER_AB
      && !(await bodyText()).includes(`e_${sha(`exec:${ORDER_AA}`)}`)
      && !(await bodyText()).includes('已确认接单')
      && double.confirmPosts() === postsBeforeReloadAA,
    `POST=${double.confirmPosts()}`,
  )
  double.setOrderGetAlias(ORDER_AB, '')
  await mustClick('查询确认结果')
  await contains('订单已确认并刷新')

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
  const auditGets = double.stats.gets.filter((g) => g.path === `/api/v1/audit/orders/${ORDER_A}`)
  report.check(
    'R17a 审计查询使用审计会话令牌',
    auditGets.length > 0 && auditGets.every((g) => g.authorization === `Bearer ${TEST_TOKENS.auditor}`),
    auditGets[0]?.authorization ?? '',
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

  // ---- V：切单后旧核验响应与旧文件读取不得污染新订单 ----
  await queryAudit(ORDER_A)
  await setInput('auditEvidenceContent', b64(REGISTERED))
  double.state.holdNextVerify = true
  await mustClick('核验文件')
  await waitFor(() => double.heldVerifyCount() === 1, { label: 'A 核验响应挂起' })
  const heldVerifyReq = lastRequestId((r) => r.method === 'POST' && r.url.endsWith('/verify-evidence'))
  await queryAudit(ORDER_B)
  double.releaseVerify()
  // 等浏览器确实收完 A 的核验响应（此时页面已切到 B），再检查是否被写回。
  await waitResponseDone(heldVerifyReq, 'A 核验响应已送达页面')
  await settle()
  await settle()
  const afterLateVerify = await bodyText()
  report.check(
    'V1 切单后旧核验结果不写回',
    !afterLateVerify.includes('摘要一致') && !afterLateVerify.includes('摘要不一致'),
  )
  report.check('V2 切单后核验按钮未卡在禁用', (await btnDisabled('核验文件')) === false)
  await setInput('auditEvidenceContent', b64(REGISTERED))
  await mustClick('核验文件')
  await contains('摘要一致')
  report.check('V3 新订单仍可正常核验', (await bodyText()).includes('摘要一致'))

  // 选择文件后立即切单：用可控 FileReader 让旧读取在切单之后才完成，证明内容不残留。
  const holdFileRead = () => ev(`(() => {
    if (window.__cpOrigFR) return 'ALREADY'
    const Orig = window.FileReader
    window.__cpOrigFR = Orig
    window.__cpReads = []
    window.FileReader = class extends Orig {
      readAsDataURL(file) {
        window.__cpReads.push(() => Orig.prototype.readAsDataURL.call(this, file))
        window.__cpReader = this
      }
    }
    return 'OK'
  })()`)
  const releaseFileRead = () => ev(`(() => { const fn = (window.__cpReads || []).shift(); if (!fn) return 'NONE'; fn(); return 'RELEASED' })()`)
  const restoreFileReader = () => ev(`(() => { if (window.__cpOrigFR) { window.FileReader = window.__cpOrigFR; delete window.__cpOrigFR } return 'OK' })()`)
  await queryAudit(ORDER_A)
  report.check('V4a 可控 FileReader 已就位', (await holdFileRead()) === 'OK')
  const lateFile = join(filesDir, 'late.bin')
  await writeFile(lateFile, Buffer.alloc(4 * 1024 * 1024, 7))
  await setFileInput(cdp, 'input[name="auditEvidenceFile"]', lateFile)
  await waitFor(() => ev(`(window.__cpReads || []).length === 1`), { label: 'A 文件读取挂起' })
  report.check('V4b 文件读取期间核验按钮禁用', (await btnDisabled('核验文件')) === true)
  await queryAudit(ORDER_B)
  const releasedRead = await releaseFileRead()
  // 等 FileReader 真正完成（readyState=DONE），证明旧 onload 在切单之后才执行。
  await waitFor(
    () => ev(`!!window.__cpReader && window.__cpReader.readyState === 2`),
    { label: 'A 文件读取已触发完成' },
  )
  await settle()
  await settle()
  report.check(
    'V4 切单后旧文件读取不写回内容',
    releasedRead === 'RELEASED' && (await inputValue('auditEvidenceContent')) === '',
    releasedRead,
  )
  report.check('V5 切单后文件读取状态复位，新订单可核验', (await btnDisabled('核验文件')) === false)
  await restoreFileReader()
  await setInput('auditEvidenceContent', b64(REGISTERED))
  await mustClick('核验文件')
  await contains('摘要一致')
  report.check(
    'V6 新订单在旧读取完成后仍可正常核验',
    (await bodyText()).includes('摘要一致') && double.verifyCalls().at(-1)?.orderId === ORDER_B,
    `orderId=${double.verifyCalls().at(-1)?.orderId ?? ''}`,
  )

  // ---- F：切单后旧订单的证据响应不得写回 ----
  await queryAudit(ORDER_A)
  double.state.holdNextEvidence = true
  await mustClick('刷新证据清单')
  await waitFor(() => double.heldEvidenceCount() === 1, { label: 'A 证据响应挂起' })
  const heldEvidenceReq = lastRequestId((r) => r.method === 'GET' && r.url.endsWith(`/orders/${ORDER_A}/evidence`))
  // 关联查询只受 loading 限制，证据请求在途时仍可切单。
  await queryAudit(ORDER_B)
  double.releaseEvidence()
  await waitResponseDone(heldEvidenceReq, 'A 证据响应已送达页面')
  await settle()
  await settle()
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
