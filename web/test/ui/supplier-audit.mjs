// 场景 4：供应商订单核验/确认与审计关联/证据核验（mock 模式）。
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DIST_DIR, startStatic } from './servers.mjs'
import { launchEdge, makeEval, makeReport, waitFor, resolveEdge } from './cdp.mjs'

const DIST = DIST_DIR
const EDGE = resolveEdge()
const BASE = 'http://127.0.0.1:4184'
const SHORTCUT = 'demo01_order'
const FULL_ORDER_ID = 'o_fd35f3ef7f13bb909d1afea05593cb6e0d0a4c5ec9d99bece2f754b505bb7cb4'

const report = makeReport()
const staticSrv = await startStatic(DIST, 4184)
const userDataDir = await mkdtemp(join(tmpdir(), 'cp-edge-supplier-'))
const edge = await launchEdge({ port: 9336, userDataDir, edgePath: EDGE })
const { cdp } = edge
const ev = makeEval(cdp)

await cdp.send('Runtime.enable')
await cdp.send('Page.enable')
const exceptions = []
cdp.on('Runtime.exceptionThrown', (p) => exceptions.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text))

const bodyText = () => ev('document.body.innerText')
const setInput = (name, value) => ev(`(() => { const el = document.querySelector('[name="${name}"]'); if (!el) return 'MISSING'; el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); return el.value })()`)
const setCheckbox = (name, checked) => ev(`(() => { const el = document.querySelector('[name="${name}"]'); if (!el) return 'MISSING'; el.checked = ${checked}; el.dispatchEvent(new Event('change', { bubbles: true })); return el.checked })()`)
const clickBtn = (label) => ev(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(label)}); if (!b) return 'MISSING'; b.click(); return 'OK' })()`)
const btnDisabled = (label) => ev(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(label)}); return b ? b.disabled : null })()`)
const inputValue = (name) => ev(`(() => { const el = document.querySelector('[name="${name}"]'); return el ? el.value : null })()`)
const mounted = (name) => waitFor(() => ev(`!!document.querySelector('[name="${name}"]')`), { label: `页面挂载 ${name}` })
const contains = (text) => waitFor(() => ev(`document.body.innerText.includes(${JSON.stringify(text)})`), { label: `页面出现：${text}` })
const b64 = (text) => ev(`btoa(${JSON.stringify(text)})`)

try {
  // ---- 供应商：查询 → 确认 → 刷新恢复 ----
  await cdp.send('Page.navigate', { url: `${BASE}/supplier` })
  await mounted('supplierOrderId')
  report.check('S1 供应商页标注 mock 数据', (await bodyText()).includes('mock 数据'))
  report.check('S2 未查询时提示空状态', (await bodyText()).includes('尚未查询'))

  await setInput('supplierOrderId', SHORTCUT)
  report.check('S3 查询订单按钮可点击', (await clickBtn('查询订单')) === 'OK')
  await contains('待供应商确认')
  const supplierText = await bodyText()
  report.check(
    'S4 展示业务状态与金额（分）',
    supplierText.includes('待供应商确认') && supplierText.includes('1900.00 元（190000 分）'),
    supplierText.match(/\d+\.\d\d 元（\d+ 分）/)?.[0],
  )
  report.check('S5 展示 OrgS 核验来源', supplierText.includes('OrgS'))
  report.check('S6 未确认时确认按钮可用', (await btnDisabled('确认接单')) === false)

  report.check('S7 确认接单按钮可点击', (await clickBtn('确认接单')) === 'OK')
  await contains('确认成功')
  const confirmedText = await bodyText()
  report.check('S8 确认后业务状态为已确认', confirmedText.includes('已确认接单'))
  const confirmationId = (confirmedText.match(/c_[a-f0-9]{64}/) ?? [])[0] ?? ''
  report.check(
    'S9 展示 confirmationId 与确认交易',
    confirmationId.startsWith('c_') && confirmedText.includes('mock_confirm_tx'),
    confirmationId.slice(0, 12),
  )

  await cdp.send('Page.reload', { ignoreCache: true })
  await mounted('supplierOrderId')
  await contains('已确认接单')
  report.check('S10 刷新按原 ID 恢复订单', (await inputValue('supplierOrderId')) === FULL_ORDER_ID, await inputValue('supplierOrderId'))
  report.check('S11 刷新不重复确认', !(await bodyText()).includes('确认成功'))

  await setInput('supplierOrderId', 'order_not_exist')
  await clickBtn('查询订单')
  await contains('NOT_FOUND')
  report.check('S12 未知订单显示 NOT_FOUND', (await bodyText()).includes('NOT_FOUND'))


  // ---- 审计：关联查询 → 证据核验 → 刷新恢复 → 缺失关联 ----
  await cdp.send('Page.navigate', { url: `${BASE}/audit` })
  await mounted('auditOrderId')
  report.check('A1 审计页标注 mock 数据', (await bodyText()).includes('mock 数据'))

  await setInput('auditOrderId', SHORTCUT)
  await clickBtn('查询关联')
  await contains('demo01_grant')
  const auditText = await bodyText()
  report.check(
    'A2 关联对象齐全',
    auditText.includes('demo01_grant')
      && auditText.includes('demo01_approval')
      && auditText.includes('p_0ea6dfa817a604c06a60ee56c903cd76dfb3d266e5f5333659bd52a3af0fa7f6')
      && auditText.includes('e_785863373cab6eedf90f6ad1a0bd3d9e9b89870c92ae757709280f939d688077'),
  )
  report.check(
    'A3 订单状态与金额',
    auditText.includes('已确认接单') && auditText.includes('1900.00 元（190000 分）'),
  )
  const historyCount = (auditText.match(/ 条/g) ?? []).length
  report.check('A4 历史记录五类', historyCount === 5, `条数=${historyCount}`)
  report.check(
    'A5 证据清单三类',
    auditText.includes('QUOTE_SNAPSHOT')
      && auditText.includes('AGENT_TRACE')
      && auditText.includes('EXECUTION_LOG')
      && auditText.includes('已登记'),
  )

  await setInput('auditEvidenceContent', await b64('chainpermit evidence demo'))
  await clickBtn('核验文件')
  await contains('摘要一致')
  report.check('A6 相同内容核验为 MATCH', (await bodyText()).includes('摘要一致'))

  await setInput('auditEvidenceContent', await b64('tampered content'))
  await clickBtn('核验文件')
  await contains('摘要不一致')
  report.check('A7 不同内容核验为 MISMATCH', (await bodyText()).includes('摘要不一致'))

  await setCheckbox('auditOmitContent', true)
  await clickBtn('核验文件')
  await contains('CONTENT_NOT_PROVIDED')
  report.check('A8 不提供文件时为 MISSING', (await bodyText()).includes('CONTENT_NOT_PROVIDED'))

  await cdp.send('Page.reload', { ignoreCache: true })
  await mounted('auditOrderId')
  await contains('demo01_grant')
  report.check('A9 刷新按原 ID 恢复关联', (await inputValue('auditOrderId')) === FULL_ORDER_ID, await inputValue('auditOrderId'))

  await setInput('auditOrderId', `${SHORTCUT}_missing`)
  await clickBtn('查询关联')
  await contains('OrgA 未查到：Approval、history:Approval')
  report.check('A10 缺失关联单独提示', (await bodyText()).includes('缺失项不代表订单不存在'))

  await setInput('auditOrderId', 'order_not_exist')
  await clickBtn('查询关联')
  await contains('NOT_FOUND')
  report.check('A11 未知订单显示 NOT_FOUND', (await bodyText()).includes('NOT_FOUND'))
  report.check('无 JS 异常', exceptions.length === 0, exceptions.join(' | '))
} catch (err) {
  report.check('场景执行完成', false, err.message)
} finally {
  const ok = report.summary('场景 4（供应商确认 / 审计核验）')
  edge.kill()
  await staticSrv.close()
  process.exitCode = ok ? 0 : 1
}
