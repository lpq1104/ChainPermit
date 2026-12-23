// v2 接单恢复、审计页面与真实网关归档器。上游、订单、账号及下载文件均为本轮隔离夹具。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer as createVite } from 'vite'
import { startArchiving } from '../../../services/gateway/archive.mjs'
import { createGateway } from '../../../services/gateway/server.mjs'
import { issueInvite, openStore, secret } from '../../../services/gateway/store.mjs'
import { launchEdge, makeEval, resolveEdge, setFileInput, waitFor } from './cdp.mjs'

const origin = 'http://127.0.0.1:5194'
const orderId = 'order_archive_v2_fixture'
const operationId = 'op_confirm_archive_v2_fixture'
const confirmPath = '/api/v1/orders/' + orderId + '/confirm'
const kinds = ['QUOTE_SNAPSHOT', 'AGENT_TRACE', 'EXECUTION_LOG']
const sha = value => createHash('sha256').update(value).digest('hex')
const jobs = kinds.map(kind => ({
  kind, orderId, evidenceId: 'auto_' + sha(orderId + '/' + kind),
  contentBase64: Buffer.from(JSON.stringify({ kind, orderId })).toString('base64'),
}))
const registered = new Map()
const writes = []
const verifies = []
const operationReads = []
let nextJob = 0
let confirmationReady = false
const source = { org: 'OrgA', peerAlias: 'peer-audit-fixture', checkedAt: new Date().toISOString() }
const order = {
  orderId, amount: 80000, supplierId: 'supplier_01', status: 'PendingSupplier',
  permitId: 'permit_fixture', executionId: 'execution_fixture', createTxId: 'tx_consume_fixture',
  planSnapshot: { productId: 'keyboard', quantity: 2, unitPrice: 40000, deliveryDays: 3, warrantyMonths: 24 },
}
const grant = { grantId: 'grant_fixture', createTxId: 'tx_grant_fixture', principalId: 'supervisor_fixture' }
const approval = { approvalId: 'approval_fixture', createTxId: 'tx_approval_fixture', approverIdentity: 'supervisor_fixture' }
const permit = { permitId: order.permitId, createTxId: 'tx_permit_fixture', agentIdentity: 'agent_fixture' }
const execution = { executionId: order.executionId, consumeTxId: order.createTxId, callerIdentity: 'agent_fixture' }
function auditOrder() {
  const history = [
    ['Grant', grant.grantId, [grant.createTxId]],
    ['Approval', approval.approvalId, [approval.createTxId]],
    ['Permit', permit.permitId, [permit.createTxId]],
    ['Execution', execution.executionId, [execution.consumeTxId]],
    ['Order', orderId, [order.createTxId, order.supplierConfirmation?.confirmTxId].filter(Boolean)],
  ].map(([type, id, txIds]) => ({ type, id, items: txIds.map(txId => ({ txId, isDelete: false })) }))
  const transactions = new Set(history.flatMap(row => row.items.map(item => item.txId)))
  const proofs = [...transactions].map(txId => ({
    txId, proposedAt: source.checkedAt, validation: 'VALID', endorsers: ['OrgPMSP', 'OrgSMSP'],
  }))
  return { grant, approval, permit, execution, order, history, proofs, missing: [], source }
}
const readback = job => ({
  evidenceId: job.evidenceId, contentBase64: job.contentBase64, sha256: sha(Buffer.from(job.contentBase64, 'base64')),
})
const orders = '/api/v1/audit/orders'
const upstream = createServer(async (req, res) => {
  function send(status, payload) {
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload))
  }
  const ok = data => send(200, { ok: true, data })
  const missing = () => send(404, { ok: false, error: { code: 'NOT_FOUND' } })
  const path = req.url
  if (req.method === 'GET') {
    if (path === '/api/v1/orders/' + orderId) {
      return ok({ order, verification: { ...source, sourceOrg: 'OrgS', peerAlias: 'peer-supplier-fixture' } })
    }
    if (path === '/api/v1/operations/' + operationId) {
      const status = confirmationReady ? 'VALID' : 'UNKNOWN'
      operationReads.push(status)
      if (confirmationReady) {
        order.status = 'Confirmed'
        order.supplierConfirmation = {
          confirmationId: 'confirmation_fixture', confirmTxId: 'tx_confirm_fixture', supplierIdentity: 'supplier_01_fixture',
        }
      }
      return ok({ status, operationId, resourceType: 'Order', resourceId: orderId })
    }
    if (path === orders + '/' + orderId) return ok(auditOrder())
    if (path === orders + '/' + orderId + '/evidence') {
      return ok({ orderId, source, items: jobs.map(job => registered.has(job.evidenceId)
        ? { kind: job.kind, result: 'REGISTERED', evidenceId: job.evidenceId, expectedHash: readback(job).sha256 }
        : { kind: job.kind, result: 'MISSING' }) })
    }
    if (path === '/api/v1/archives') return ok({ job: jobs[nextJob] ?? null })
    if (path === '/api/v1/archives/' + orderId) {
      return ok({ items: jobs.slice(nextJob).map(({ kind }, index) => ({
        kind, error: index === 0 ? 'COMMIT_PENDING' : null, nextAt: Date.now(),
      })) })
    }
    const material = /^\/api\/v1\/evidence\/([^/]+)\/content$/.exec(path)
    const saved = material && registered.get(material[1])
    return saved ? ok(saved) : missing()
  }
  let raw = ''
  for await (const chunk of req) raw += chunk
  const body = JSON.parse(raw)
  if (path === '/api/v1/audit/verify-evidence') {
    const saved = registered.get(body.evidenceId)
    if (!saved || body.orderId !== orderId) return missing()
    const actualHash = 'contentBase64' in body ? sha(Buffer.from(body.contentBase64, 'base64')) : undefined
    const result = !actualHash ? 'MISSING' : actualHash === saved.sha256 ? 'MATCH' : 'MISMATCH'
    verifies.push(result)
    return ok({
      evidenceId: body.evidenceId, expectedHash: saved.sha256, actualHash, result,
      ...(!actualHash ? { reason: 'CONTENT_NOT_PROVIDED' } : {}),
    })
  }
  writes.push(path)
  if (path === confirmPath) {
    return send(202, { ok: false, operationId, error: { code: 'COMMIT_TIMEOUT', message: 'PENDING' } })
  }
  if (path === '/api/v1/archives' && body.error === null && body.evidenceId === jobs[nextJob]?.evidenceId) {
    nextJob++
    return ok({})
  }
  if (path === '/api/v1/orders/' + orderId + '/evidence') {
    const job = jobs.find(item => item.evidenceId === body.evidenceId)
    if (!job || job.contentBase64 !== body.contentBase64 || job.kind !== body.kind) return missing()
    registered.set(job.evidenceId, readback(job))
    return ok({})
  }
  return missing()
})

async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'http://127.0.0.1:' + server.address().port
}

const dir = await mkdtemp(join(tmpdir(), 'cp-archive-v2-'))
const db = openStore(':memory:')
let vite, gateway, edge
try {
  const base = await listen(upstream)
  const upstreams = Object.fromEntries(['agent', 'procurement', 'audit', 'supplier'].map(service => [service, { base, token: secret() }]))
  gateway = createGateway({ db, origin, upstreams })
  const proxy = await listen(gateway)
  const passwords = { auditor: secret(), supplier: secret() }
  for (const [role, password] of Object.entries(passwords)) {
    const response = await fetch(proxy + '/auth/register', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: role + '_archive_fixture', password, invitation: issueInvite(db, role, 1) }),
    })
    assert.equal(response.status, 201)
  }
  vite = await createVite({
    root: 'web', mode: 'v2', define: { 'import.meta.env.VITE_USE_MOCK': 'false' },
    server: { host: '127.0.0.1', port: 5194, strictPort: true, proxy: { '/auth': proxy, '/gateway': proxy } },
  })
  await vite.listen()
  edge = await launchEdge({ port: 9398, userDataDir: join(dir, 'edge'), edgePath: resolveEdge() })
  const { cdp } = edge
  const ev = makeEval(cdp)
  const wait = (expression, label) => waitFor(() => ev(expression), { label })
  const contains = label => wait('document.body.innerText.includes(' + JSON.stringify(label) + ')', label)
  const click = label => wait(`(() => {
    const button = [...document.querySelectorAll('button')].find(b => !b.disabled && b.innerText.trim() === ${JSON.stringify(label)})
    if (!button) return false
    button.click()
    return true
  })()`, label)
  await cdp.send('Page.enable')
  await cdp.send('Page.navigate', { url: origin })
  async function login(role, path) {
    await wait("document.querySelectorAll('.account-form input').length === 2", '登录表单')
    await ev(`(() => {
      const fields = document.querySelectorAll('.account-form input')
      fields[0].value = ${JSON.stringify(role + '_archive_fixture')}
      fields[1].value = ${JSON.stringify(passwords[role])}
      for (const field of fields) field.dispatchEvent(new Event('input', { bubbles: true }))
      document.querySelector('.account-form').requestSubmit()
    })()`)
    await wait('location.pathname === ' + JSON.stringify(path), role + ' 工作台')
  }
  await login('supplier', '/supplier')
  await cdp.send('Page.navigate', { url: origin + '/supplier?view=pending&detail=1&order=' + orderId })
  await click('确认接单')
  await click('确认提交')
  await contains('有接单结果待核实')
  const supplierContext = db.prepare('SELECT value FROM context JOIN accounts ON accounts.id = context.account_id WHERE username = ?')
  await waitFor(() => supplierContext.get('supplier_archive_fixture')?.value.includes(operationId), { label: '原操作号已落盘' })
  await cdp.send('Page.reload')
  await contains('有接单结果待核实')
  assert.deepEqual(writes, [confirmPath])
  await click('查询原结果')
  await wait("document.querySelector('.order-page [role=status] details')?.textContent.includes('UNKNOWN')", '原操作仍为 UNKNOWN')
  confirmationReady = true
  await click('查询原结果')
  await contains('已确认接单')
  assert.deepEqual(operationReads, ['UNKNOWN', 'VALID'])
  assert.deepEqual(writes, [confirmPath])
  console.log('PASS supplier_01 隔离查询与确认，202 刷新后按原操作号从 UNKNOWN 查到 VALID，仅提交一次')
  await click('退出')
  await login('auditor', '/audit')
  await cdp.send('Page.navigate', { url: origin + '/audit?view=history&detail=1&order=' + orderId })
  await contains('已核对现有交易')
  assert.deepEqual(await ev("[...document.querySelectorAll('ol li summary b')].map(b=>b.innerText)"), [
    '采购主管授权', '主管批准方案', '签发一次性凭证', '智能体消费凭证并下单', '供应商确认接单',
  ])
  console.log('PASS 审计页面在同一测试订单展示五个交易环节（OrgA 响应由夹具提供）')
  await ev("document.querySelector('.switch-view').click()")
  await contains('等待重试 · COMMIT_PENDING')
  await contains('正在归档')
  assert.equal(await ev("document.querySelectorAll('.choices button:disabled').length"), 3)
  await click('重新读取')
  await contains('等待重试 · COMMIT_PENDING')
  assert.deepEqual(writes, [confirmPath])
  console.log('PASS 归档中和等待重试可重新读取，读取未增加业务写入')

  startArchiving(upstreams)
  await waitFor(() => nextJob === jobs.length, { label: '网关归档三份材料并回写结果' })
  assert.equal(registered.size, 3)
  await click('重新读取')
  await wait("[...document.querySelectorAll('.choices button')].filter(b => !b.disabled && b.innerText.includes('已登记')).length === 3", '三份材料已登记')
  await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dir })
  const labels = ['报价快照', '智能体过程记录', '下单执行日志']
  for (const [index, label] of labels.entries()) {
    await ev(`[...document.querySelectorAll('.choices button')].find(b => b.innerText.includes(${JSON.stringify(label)})).click()`)
    await click('下载归档原件')
    const file = join(dir, kinds[index] + '_' + orderId + '.json')
    const bytes = await waitFor(() => readFile(file), { label: '下载' + label })
    assert.deepEqual(bytes, Buffer.from(jobs[index].contentBase64, 'base64'))
  }
  console.log('PASS 三份自动登记材料的浏览器下载字节与原件一致')

  await click('核验材料')
  await wait("document.querySelector('.notice')?.innerText.includes('未提供')", '未提供文件结果')
  const original = join(dir, 'EXECUTION_LOG_' + orderId + '.json')
  const changed = join(dir, 'changed.json')
  await writeFile(changed, '{}')
  for (const [file, expected] of [[original, '内容一致'], [changed, '内容不一致']]) {
    await setFileInput(cdp, 'input[type=file]', file)
    await click('核验材料')
    const expectedResult = expected === '内容一致' ? 'MATCH' : 'MISMATCH'
    await waitFor(() => verifies.at(-1) === expectedResult, { label: expectedResult })
    await wait(`document.querySelector('.notice b')?.innerText === ${JSON.stringify(expected)}`, expected)
  }
  assert.deepEqual(verifies, ['MISSING', 'MATCH', 'MISMATCH'])
  assert.deepEqual(writes, [confirmPath, ...jobs.flatMap(() => ['/api/v1/orders/' + orderId + '/evidence', '/api/v1/archives'])])
  console.log('PASS 未提供文件、原件、改动副本显示各自结果，归档过程中未提交订单')
} finally {
  edge?.kill()
  await vite?.close()
  for (const server of [gateway, upstream]) {
    if (!server?.listening) continue
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
  db.close()
  await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 350 })
}
