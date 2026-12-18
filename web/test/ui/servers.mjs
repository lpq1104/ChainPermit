// 浏览器回归：静态服务 + HTTP 替身。不属于产品代码，仅用于前端验收复跑。
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { join, resolve, sep, extname } from 'node:path'
import { fileURLToPath } from 'node:url'

/** web/ 目录与测试构建产物目录：脚本位于 web/test/ui/。 */
export const WEB_ROOT = fileURLToPath(new URL('../../', import.meta.url))
export const DIST_DIR = process.env.CHAINPERMIT_UI_OUT || join(WEB_ROOT, 'dist')

/** 三角色各用不同的占位令牌：替身据此断言每个请求确实带的是对应角色的会话。 */
export const TEST_TOKENS = {
  supervisor: 'ui_regression_supervisor_0001',
  supplier: 'ui_regression_supplier_0002',
  auditor: 'ui_regression_auditor_0003',
}

/** 主管主流程 real + HTTP 替身使用的 canonicalIdentity 本地配置占位值。 */
export const TEST_AGENT_IDENTITY = 'x509::/O=OrgP/OU=client/CN=orgp-agent-01::/CN=ui-regression-ca'

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
}

export async function startStatic(dir, port) {
  const root = await realpath(resolve(dir)).catch(() => resolve(dir))
  const server = createServer(async (req, res) => {
    const deny = (code) => {
      res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end(String(code))
    }
    let pathname
    try {
      pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://ui.local').pathname)
    } catch {
      return deny(400)
    }
    if (pathname.includes('\0')) return deny(400)
    // 只提供构建产物：无扩展名的路径回退 index.html（history 路由），
    // 解析后的文件必须仍在 root 内，越界路径一律拒绝。
    const relative = extname(pathname) ? pathname : '/index.html'
    const file = resolve(root, '.' + relative)
    if (file !== root && !file.startsWith(root + sep)) return deny(403)
    // 解析链接后再校验一次：实际文件仍在 root 内才允许读取，避免经符号链接读到根外文件。
    let actual
    try {
      actual = await realpath(file)
    } catch {
      return deny(404)
    }
    if (actual !== root && !actual.startsWith(root + sep)) return deny(403)
    try {
      const s = await stat(actual)
      if (!s.isFile()) return deny(403)
    } catch {
      return deny(404)
    }
    try {
      const buf = await readFile(actual)
      res.writeHead(200, { 'Content-Type': TYPES[extname(actual)] || 'application/octet-stream', 'Cache-Control': 'no-store' })
      res.end(buf)
    } catch {
      deny(404)
    }
  })
  return new Promise((resolveListen) => server.listen(port, '127.0.0.1', () =>
    resolveListen({ server, close: () => new Promise((r) => server.close(r)) })))
}

// 采购 + AI 服务替身：启动返回 202，Run 查询先 404 后 200（可切换）。
export function startDouble(port) {
  const state = { runGet: '404', startStatus: 202, startQueue: [], held: [], resetAll: false, runs: new Map() }
  const stats = { posts: [], gets: [], other: [] }
  const now = '2026-12-16T10:00:00.000Z'
  const runOf = (runId, taskId) => ({
    runId, taskId, status: 'WaitingApproval', createdAt: now, updatedAt: now,
    traceRefs: ['trace_1'], planId: 'plan_202',
  })
  const taskOf = (taskId) => ({
    taskId, grantId: 'grant_202', requirementText: '回归用任务', productId: 'keyboard',
    quantity: 10, budgetLimit: 200000, maxDeliveryDays: 3, minWarrantyMonths: 24,
    preference: 'FASTEST_DELIVERY', schemaVersion: 1, createdAt: now,
  })
  const planOf = (planId) => ({
    planId,
    planSnapshot: {
      schemaVersion: 1, taskId: 'task_202', grantId: 'grant_202', quoteId: 'quote_C',
      quoteVersion: 'v1', supplierId: 'supplier_01', productId: 'keyboard', quantity: 10,
      unitPrice: 19000, amount: 190000, deliveryDays: 2, warrantyMonths: 24,
    },
    planHash: 'da255b0000000000000000000000000000000000000000000000000000000000',
    rationale: '回归替身方案', quoteRefs: [{ quoteId: 'quote_A', quoteVersion: 'v1' }],
    schemaVersion: 1, status: 'PendingApproval', createdAt: now,
  })

  const send = (res, status, body, origin) => {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': origin || '*',
      'Access-Control-Allow-Headers': 'authorization, content-type',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      Vary: 'Origin',
    })
    res.end(JSON.stringify(body))
  }
  const readBody = (req) => new Promise((resolve) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => resolve(raw))
  })

  const server = createServer(async (req, res) => {
    const origin = req.headers.origin
    const path = (req.url || '/').split('?')[0] || '/'
    if (req.method === 'OPTIONS') {
      stats.other.push({ method: 'OPTIONS', path })
      return send(res, 204, {}, origin)
    }
    if (req.method === 'POST' && path === '/api/v1/runs') {
      const raw = await readBody(req)
      stats.posts.push({ path, body: raw, authorization: req.headers.authorization })
      const body = JSON.parse(raw || '{}')
      // 记录 runId→taskId，使 GET 返回与启动请求一致的任务编号（确认需 runId+taskId 匹配）。
      if (body.runId && body.taskId) state.runs.set(body.runId, body.taskId)
      // 连接中断：模拟响应丢失（NETWORK_ERROR）。浏览器可能重试同一连接，故支持持续中断。
      if (state.resetAll) {
        res.destroy()
        return
      }
      const plan = state.startQueue.shift() ?? { status: state.startStatus }
      // 请求在途：保持连接不响应，用于验证“重试进行中刷新”的行为。
      if (plan.status === 'hold') {
        state.held.push(res)
        return
      }
      // 连接中断：模拟响应丢失（NETWORK_ERROR），用于验证原 ID 仍被保留。
      if (plan.status === 'reset') {
        res.destroy()
        return
      }
      if (plan.status === 503) {
        return send(res, 503, {
          ok: false,
          error: { code: 'DEPENDENCY_UNAVAILABLE', message: '供应商服务不可用', retryable: true },
          meta: { mode: 'real' },
        }, origin)
      }
      if (plan.status === 409) {
        return send(res, 409, {
          ok: false,
          error: { code: 'IDEMPOTENCY_CONFLICT', message: '编号已绑定不同输入', retryable: false },
          meta: { mode: 'real' },
        }, origin)
      }
      if (plan.status === 202) {
        return send(res, 202, {
          ok: false,
          error: { code: 'COMMIT_TIMEOUT', message: '提交结果待查', retryable: true },
          transaction: { status: 'UNKNOWN' },
          recovery: { operationId: plan.operationId ?? 'op_pending_001', requestId: body.runId },
          meta: { mode: 'real' },
        }, origin)
      }
      return send(res, 200, { ok: true, data: runOf(body.runId, body.taskId), meta: { mode: 'real' } }, origin)
    }
    if (req.method === 'GET') {
      stats.gets.push({ path })
      const runMatch = /^\/api\/v1\/runs\/([^/]+)$/.exec(path)
      if (runMatch) {
        const runId = decodeURIComponent(runMatch[1])
        if (state.runGet === '404') {
          return send(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '未查到该 Run', retryable: false }, meta: { mode: 'real' } }, origin)
        }
        return send(res, 200, { ok: true, data: runOf(runId, state.runs.get(runId) ?? 'task_202'), meta: { mode: 'real' } }, origin)
      }
      if (/^\/api\/v1\/runs\/[^/]+\/traces$/.test(path)) {
        return send(res, 200, { ok: true, data: { runId: 'run_202_a', items: [] }, meta: { mode: 'real' } }, origin)
      }
      const taskMatch = /^\/api\/v1\/tasks\/([^/]+)$/.exec(path)
      if (taskMatch) {
        return send(res, 200, { ok: true, data: taskOf(decodeURIComponent(taskMatch[1])), meta: { mode: 'real' } }, origin)
      }
      const planMatch = /^\/api\/v1\/plans\/([^/]+)$/.exec(path)
      if (planMatch) {
        return send(res, 200, { ok: true, data: planOf(decodeURIComponent(planMatch[1])), meta: { mode: 'real' } }, origin)
      }
      return send(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '替身未实现该路由', retryable: false } }, origin)
    }
    stats.other.push({ method: req.method, path })
    return send(res, 405, { ok: false, error: { code: 'FORBIDDEN', message: '方法不支持', retryable: false } }, origin)
  })
  return new Promise((resolveListen) => server.listen(port, '127.0.0.1', () => resolveListen({
    state,
    stats,
    /** 已收到但尚未响应的启动请求数：用于确认“重试确实在途”后再刷新页面。 */
    heldCount: () => state.held.length,
    /** 释放“在途”请求：直接断开连接，模拟页面刷新后原请求被中止。 */
    releaseHeld: () => { for (const r of state.held.splice(0)) { try { r.destroy() } catch {} } },
    close: () => new Promise((r) => {
      for (const held of state.held.splice(0)) { try { held.destroy() } catch {} }
      server.close(r)
    }),
  })))
}

// 主管主流程替身（契约 A3/A4/A7）：Task/Grant/Run/Plan/Approval/Permit/Operation/Execution/Order。
// 仅模拟 HTTP 字段与状态码，不实现真实链码或鉴权；用于验证审批与发证分离、待查恢复与业务回读。
export function createSupervisorDoubleState() {
  const now = '2026-12-18T10:00:00.000Z'
  const hash = (s) => createHash('sha256').update(String(s)).digest('hex')
  const plan = {
    planId: 'plan_flow_01',
    planSnapshot: {
      schemaVersion: 1, taskId: 'task_flow_01', grantId: 'grant_flow_01', quoteId: 'quote_C',
      quoteVersion: 'v1', supplierId: 'supplier_01', productId: 'keyboard', quantity: 10,
      unitPrice: 19000, amount: 190000, deliveryDays: 2, warrantyMonths: 24,
    },
    planHash: hash('plan_flow_01'),
    rationale: '主管主流程 HTTP 替身方案',
    quoteRefs: [{ quoteId: 'quote_A', quoteVersion: 'v1' }, { quoteId: 'quote_C', quoteVersion: 'v1' }],
    schemaVersion: 1, status: 'PendingApproval', createdAt: now,
  }
  const state = {
    task: null,
    grant: null,
    plan,
    approval: null,
    permit: null,
    execution: null,
    order: null,
    run: null,
    runStatus: 'WaitingApproval',
    operations: new Map(),
    queues: { grant: [], approval: [], permit: [], grantRevoke: [], permitRevoke: [] },
    posts: [],
    gets: [],
    other: [],
    holdPermitGet: false,
    heldPermitGets: [],
    /** 回读故障注入：503 时 GET 原对象失败，用于验证 INVALID 回读未完成前不允许重试。 */
    grantGetStatus: '200',
    permitGetStatus: '200',
  }
  state.markApproval = (approvalId) => {
    state.plan.status = 'Approved'
    state.plan.approvalId = approvalId
    state.approval = {
      schemaVersion: 1,
      approvalId,
      grantId: state.plan.planSnapshot.grantId,
      planSnapshot: state.plan.planSnapshot,
      planHash: state.plan.planHash,
      supplierId: state.plan.planSnapshot.supplierId,
      amount: state.plan.planSnapshot.amount,
      approverIdentity: 'x509::CN=orgp-supervisor',
      permitId: '',
      status: 'Approved',
      createTxId: hash(`approval:${approvalId}`),
    }
    return state.approval
  }
  state.markPermit = (approvalId, consume = true) => {
    const approval = state.approval
    if (!approval || approval.approvalId !== approvalId) return null
    const permitId = `permit_flow_${hash(`permit:${approvalId}`).slice(0, 8)}`
    const executionId = `exec_flow_${hash(`exec:${approvalId}`).slice(0, 8)}`
    const orderId = `order_flow_${hash(`order:${approvalId}`).slice(0, 8)}`
    const requestId = `req_flow_${hash(`req:${approvalId}`).slice(0, 8)}`
    state.permit = {
      schemaVersion: 1,
      permitId,
      approvalId,
      grantId: approval.grantId,
      planHash: approval.planHash,
      supplierId: approval.supplierId,
      amount: approval.amount,
      action: 'CREATE_ORDER',
      agentIdentity: 'x509::CN=orgp-agent-01',
      executionId: '',
      status: 'Active',
      createTxId: hash(`permit:${approvalId}`),
    }
    approval.permitId = permitId
    state.plan.permitId = permitId
    if (consume) {
      // 替身模拟 agent 在凭证生效后消费并创建订单，用于主管页刷新 Run 后的只读查询。
      state.execution = {
        schemaVersion: 1,
        executionId,
        orderId,
        requestId,
        callerIdentity: 'x509::CN=orgp-agent-01',
        payloadHash: state.plan.planHash,
        permitId,
        grantId: approval.grantId,
        approvalId,
        planHash: state.plan.planHash,
        consumeTxId: hash(`consume:${executionId}`),
        createTxId: hash(`exec:${executionId}`),
      }
      state.order = {
        schemaVersion: 1,
        orderId,
        executionId,
        permitId,
        supplierId: approval.supplierId,
        planSnapshot: state.plan.planSnapshot,
        planHash: state.plan.planHash,
        amount: approval.amount,
        status: 'PendingSupplier',
        supplierConfirmation: null,
        createTxId: hash(`order:${orderId}`),
      }
      state.permit.status = 'Consumed'
      state.permit.executionId = executionId
      state.runStatus = 'Completed'
      if (state.run) {
        state.run = {
          ...state.run,
          status: 'Completed',
          approvalId,
          permitId,
          requestId,
          executionId,
          updatedAt: now,
        }
      }
    }
    return state.permit
  }
  state.setOperation = (operationId, patch) => {
    const current = state.operations.get(operationId) ?? {
      operationId, status: 'UNKNOWN', createdAt: now, updatedAt: now,
    }
    state.operations.set(operationId, { ...current, ...patch, updatedAt: now })
  }
  return state
}

export function startSupervisorDouble(port, state = createSupervisorDoubleState()) {
  const NOW = '2026-12-18T10:00:00.000Z'
  const hash = (s) => createHash('sha256').update(String(s)).digest('hex')
  const send = (res, status, body, origin) => {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': origin || '*',
      'Access-Control-Allow-Headers': 'authorization, content-type',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      Vary: 'Origin',
    })
    res.end(JSON.stringify(body))
  }
  const readBody = (req) => new Promise((resolve) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => resolve(raw))
  })
  const fail = (res, status, code, message, origin, extra = {}) => send(res, status, {
    ok: false, error: { code, message, retryable: status === 202 || status === 503 }, ...extra, meta: { mode: 'real' },
  }, origin)
  state.releasePermitGets = () => {
    for (const held of state.heldPermitGets.splice(0)) {
      try {
        if (!state.permit || state.permit.approvalId !== held.id) {
          fail(held.res, 404, 'NOT_FOUND', '尚未发证或未查到该 Permit', held.origin)
        } else {
          send(held.res, 200, { ok: true, data: state.permit, meta: { mode: 'real' } }, held.origin)
        }
      } catch {}
    }
  }
  const runOf = () => {
    const r = state.run ?? { runId: 'run_flow_01', taskId: 'task_flow_01' }
    return {
      ...r,
      status: state.runStatus,
      planId: state.plan.planId,
      traceRefs: [`/api/v1/runs/${r.runId}/traces`],
      createdAt: NOW,
      updatedAt: NOW,
      ...(state.runStatus === 'Completed' && state.execution ? {
        approvalId: state.approval?.approvalId,
        permitId: state.permit?.permitId,
        requestId: state.execution.requestId,
        executionId: state.execution.executionId,
      } : {}),
    }
  }
  const nextWrite = (res, origin, kind, key, body) => {
    const plan = state.queues[kind].shift() ?? { status: 200 }
    const resourceType = kind === 'grant' || kind === 'grantRevoke' ? 'Grant'
      : kind === 'approval' ? 'Approval' : 'Permit'
    if (plan.status === 503) {
      return fail(res, 503, 'DEPENDENCY_UNAVAILABLE', '替身依赖暂不可用', origin, {
        ...(plan.operationId ? { operationId: plan.operationId } : {}),
        ...(plan.transaction ? { transaction: plan.transaction } : {}),
      })
    }
    if (plan.status === 202) {
      const operationId = plan.operationId ?? `op_${kind}_${key}`
      state.setOperation(operationId, {
        status: 'UNKNOWN', resourceType, resourceId: plan.resourceId ?? key, ...(plan.operation ?? {}),
      })
      return send(res, 202, {
        ok: false,
        error: { code: 'COMMIT_TIMEOUT', message: '提交结果待查', retryable: true },
        transaction: { status: 'UNKNOWN' },
        recovery: { operationId, requestId: key },
        meta: { mode: 'real' },
      }, origin)
    }
    if (plan.status >= 500) {
      return send(res, plan.status, {
        ok: false,
        error: {
          code: plan.code ?? 'INTERNAL_ERROR',
          message: plan.message ?? '替身服务错误',
          retryable: plan.retryable ?? false,
        },
        ...(plan.operationId ? { operationId: plan.operationId } : {}),
        ...(plan.transaction ? { transaction: plan.transaction } : {}),
        meta: { mode: 'real' },
      }, origin)
    }
    if (plan.status === 409 && plan.code === 'COMMIT_INVALID') {
      const operationId = plan.operationId ?? `op_${kind}_${key}`
      const transaction = plan.transaction ?? {
        txId: hash(`invalid:${operationId}`),
        status: 'INVALID',
        validationCode: plan.validationCode ?? 'MVCC_READ_CONFLICT',
      }
      state.setOperation(operationId, {
        status: transaction.status === 'VALID' ? 'UNKNOWN' : 'INVALID',
        resourceType, resourceId: key,
        validationCode: transaction.validationCode ?? plan.validationCode ?? 'MVCC_READ_CONFLICT',
        ...(plan.operation ?? {}),
      })
      return send(res, 409, {
        ok: false,
        operationId,
        error: { code: 'COMMIT_INVALID', message: '交易已确认 INVALID，请回读业务对象后人工决定是否重试', retryable: false },
        transaction,
        meta: { mode: 'real' },
      }, origin)
    }
    const failureExtras = {
      ...(plan.operationId ? { operationId: plan.operationId } : {}),
      ...(plan.transaction ? { transaction: plan.transaction } : {}),
    }
    if (plan.status === 400) return fail(res, 400, plan.code ?? 'INVALID_ARGUMENT', plan.message ?? '请求字段不符合契约', origin, failureExtras)
    if (plan.status === 409) return fail(res, 409, plan.code ?? 'IDEMPOTENCY_CONFLICT', plan.message ?? '编号冲突', origin, failureExtras)
    if (kind === 'grant') {
      const grant = {
        ...body, schemaVersion: 1, principalId: 'x509::CN=orgp-supervisor',
        budgetUsed: 0, status: 'Active', createTxId: hash(`grant:${body.grantId}`),
      }
      state.grant = grant
      return send(res, 200, {
        ok: true, data: grant, operationId: `op_grant_${body.grantId}`,
        transaction: { txId: grant.createTxId, status: 'VALID', validationCode: 'VALID' },
        meta: { mode: 'real' },
      }, origin)
    }
    if (kind === 'approval') {
      const approval = state.markApproval(key)
      return send(res, 200, {
        ok: true, data: approval, operationId: `op_approval_${key}`,
        transaction: { txId: approval.createTxId, status: 'VALID', validationCode: 'VALID' },
        meta: { mode: 'real' },
      }, origin)
    }
    if (kind === 'grantRevoke') {
      if (!state.grant || state.grant.grantId !== key) return fail(res, 404, 'NOT_FOUND', '未查到该 Grant', origin)
      if (state.grant.status !== 'Revoked') {
        const lastTxId = hash(`revoke:grant:${key}`)
        state.grant = { ...state.grant, status: 'Revoked', lastTxId }
      }
      const txId = state.grant.lastTxId ?? hash(`revoke:grant:${key}`)
      const operationId = `op_revoke_grant_${key}`
      state.setOperation(operationId, {
        status: 'VALID', resourceType: 'Grant', resourceId: key, txId, validationCode: 'VALID',
      })
      return send(res, 200, {
        ok: true, data: state.grant, operationId,
        transaction: { txId, status: 'VALID', validationCode: 'VALID' },
        meta: { mode: 'real' },
      }, origin)
    }
    if (kind === 'permitRevoke') {
      if (!state.permit || state.permit.permitId !== key) return fail(res, 404, 'NOT_FOUND', '未查到该 Permit', origin)
      if (state.permit.status === 'Consumed') return fail(res, 409, 'INVALID_STATE', 'Consumed Permit 不可撤销', origin)
      if (state.permit.status !== 'Revoked') {
        const lastTxId = hash(`revoke:permit:${key}`)
        state.permit = { ...state.permit, status: 'Revoked', lastTxId }
      }
      const txId = state.permit.lastTxId ?? hash(`revoke:permit:${key}`)
      const operationId = `op_revoke_permit_${key}`
      state.setOperation(operationId, {
        status: 'VALID', resourceType: 'Permit', resourceId: key, txId, validationCode: 'VALID',
      })
      return send(res, 200, {
        ok: true, data: state.permit, operationId,
        transaction: { txId, status: 'VALID', validationCode: 'VALID' },
        meta: { mode: 'real' },
      }, origin)
    }
    const permit = state.markPermit(key, plan.consume !== false)
    if (!permit) return fail(res, 404, 'NOT_FOUND', '审批不存在，无法发证', origin)
    return send(res, 200, {
      ok: true, data: permit, operationId: `op_permit_${key}`,
      transaction: { txId: permit.createTxId, status: 'VALID', validationCode: 'VALID' },
      meta: { mode: 'real' },
    }, origin)
  }
  const server = createServer(async (req, res) => {
    const origin = req.headers.origin
    const path = (req.url || '/').split('?')[0] || '/'
    if (req.method === 'OPTIONS') {
      state.other.push({ method: 'OPTIONS', path })
      return send(res, 204, {}, origin)
    }
    if (req.method === 'POST') {
      const raw = await readBody(req)
      let body = {}
      try { body = raw ? JSON.parse(raw) : {} } catch { return fail(res, 400, 'INVALID_ARGUMENT', '请求体不是合法 JSON', origin) }
      state.posts.push({ path, body: raw, authorization: req.headers.authorization, parsed: body })
      if (path === '/api/v1/tasks') {
        state.task = { ...body, schemaVersion: 1, createdAt: NOW, preference: body.preference ?? 'FASTEST_DELIVERY' }
        return send(res, 200, { ok: true, data: state.task, meta: { mode: 'real' } }, origin)
      }
      if (path === '/api/v1/grants') return nextWrite(res, origin, 'grant', body.grantId, body)
      const grantRevokeMatch = /^\/api\/v1\/grants\/([^/]+)\/revoke$/.exec(path)
      if (grantRevokeMatch) return nextWrite(res, origin, 'grantRevoke', decodeURIComponent(grantRevokeMatch[1]), body)
      const permitRevokeMatch = /^\/api\/v1\/permits\/([^/]+)\/revoke$/.exec(path)
      if (permitRevokeMatch) return nextWrite(res, origin, 'permitRevoke', decodeURIComponent(permitRevokeMatch[1]), body)
      if (path === '/api/v1/approvals') return nextWrite(res, origin, 'approval', body.approvalId, body)
      const permitMatch = /^\/api\/v1\/approvals\/([^/]+)\/permit$/.exec(path)
      if (permitMatch) return nextWrite(res, origin, 'permit', decodeURIComponent(permitMatch[1]), body)
      if (path === '/api/v1/runs') {
        state.run = {
          runId: body.runId, taskId: body.taskId, status: state.runStatus,
          createdAt: NOW, updatedAt: NOW, traceRefs: [`/api/v1/runs/${body.runId}/traces`],
          planId: state.plan.planId,
        }
        return send(res, 200, { ok: true, data: runOf(), meta: { mode: 'real' } }, origin)
      }
      return fail(res, 404, 'NOT_FOUND', '替身未实现该 POST 路由', origin)
    }
    if (req.method === 'GET') {
      state.gets.push({ path, authorization: req.headers.authorization })
      if (path === `/api/v1/runs/${state.run?.runId ?? 'run_flow_01'}`) {
        return send(res, 200, { ok: true, data: runOf(), meta: { mode: 'real' } }, origin)
      }
      if (/^\/api\/v1\/runs\/[^/]+\/traces$/.test(path)) {
        return send(res, 200, { ok: true, data: { runId: state.run?.runId ?? 'run_flow_01', items: [] }, meta: { mode: 'real' } }, origin)
      }
      const taskMatch = /^\/api\/v1\/tasks\/([^/]+)$/.exec(path)
      if (taskMatch) {
        if (!state.task) return fail(res, 404, 'NOT_FOUND', '未查到该 Task', origin)
        return send(res, 200, { ok: true, data: state.task, meta: { mode: 'real' } }, origin)
      }
      const grantMatch = /^\/api\/v1\/grants\/([^/]+)$/.exec(path)
      if (grantMatch) {
        const id = decodeURIComponent(grantMatch[1])
        if (state.grantGetStatus === '503') return fail(res, 503, 'DEPENDENCY_UNAVAILABLE', '替身 Grant 回读暂不可用', origin)
        if (state.grantGetStatus === '404') return fail(res, 404, 'NOT_FOUND', '未查到该 Grant', origin)
        if (!state.grant || state.grant.grantId !== id) return fail(res, 404, 'NOT_FOUND', '未查到该 Grant', origin)
        return send(res, 200, { ok: true, data: state.grant, meta: { mode: 'real' } }, origin)
      }
      const planMatch = /^\/api\/v1\/plans\/([^/]+)$/.exec(path)
      if (planMatch) {
        if (decodeURIComponent(planMatch[1]) !== state.plan.planId) return fail(res, 404, 'NOT_FOUND', '未查到该 Plan', origin)
        return send(res, 200, { ok: true, data: state.plan, meta: { mode: 'real' } }, origin)
      }
      const approvalMatch = /^\/api\/v1\/approvals\/([^/]+)$/.exec(path)
      if (approvalMatch) {
        const id = decodeURIComponent(approvalMatch[1])
        if (!state.approval || state.approval.approvalId !== id) return fail(res, 404, 'NOT_FOUND', '未查到该 Approval', origin)
        return send(res, 200, { ok: true, data: state.approval, meta: { mode: 'real' } }, origin)
      }
      const permitByIdMatch = /^\/api\/v1\/permits\/([^/]+)$/.exec(path)
      if (permitByIdMatch) {
        const id = decodeURIComponent(permitByIdMatch[1])
        if (state.permitGetStatus === '503') return fail(res, 503, 'DEPENDENCY_UNAVAILABLE', '替身 Permit 回读暂不可用', origin)
        if (state.permitGetStatus === '404') return fail(res, 404, 'NOT_FOUND', '未查到该 Permit', origin)
        if (!state.permit || state.permit.permitId !== id) return fail(res, 404, 'NOT_FOUND', '未查到该 Permit', origin)
        return send(res, 200, { ok: true, data: state.permit, meta: { mode: 'real' } }, origin)
      }
      const permitMatch = /^\/api\/v1\/approvals\/([^/]+)\/permit$/.exec(path)
      if (permitMatch) {
        const id = decodeURIComponent(permitMatch[1])
        if (state.holdPermitGet) {
          state.heldPermitGets.push({ res, origin, id })
          return
        }
        if (!state.permit || state.permit.approvalId !== id) return fail(res, 404, 'NOT_FOUND', '尚未发证或未查到该 Permit', origin)
        return send(res, 200, { ok: true, data: state.permit, meta: { mode: 'real' } }, origin)
      }
      const opMatch = /^\/api\/v1\/operations\/([^/]+)$/.exec(path)
      if (opMatch) {
        const op = state.operations.get(decodeURIComponent(opMatch[1]))
        if (!op) return fail(res, 404, 'NOT_FOUND', '未查到该操作', origin)
        return send(res, 200, { ok: true, data: op, meta: { mode: 'real' } }, origin)
      }
      const execMatch = /^\/api\/v1\/executions\/([^/]+)$/.exec(path)
      if (execMatch) {
        const id = decodeURIComponent(execMatch[1])
        if (!state.execution || state.execution.executionId !== id) return fail(res, 404, 'NOT_FOUND', '未查到该执行', origin)
        return send(res, 200, { ok: true, data: { execution: state.execution, order: state.order }, meta: { mode: 'real' } }, origin)
      }
      const orderMatch = /^\/api\/v1\/orders\/([^/]+)$/.exec(path)
      if (orderMatch) {
        const id = decodeURIComponent(orderMatch[1])
        if (!state.order || state.order.orderId !== id) return fail(res, 404, 'NOT_FOUND', '未查到该订单', origin)
        return send(res, 200, { ok: true, data: state.order, meta: { mode: 'real' } }, origin)
      }
      return fail(res, 404, 'NOT_FOUND', '替身未实现该 GET 路由', origin)
    }
    state.other.push({ method: req.method, path })
    return fail(res, 405, 'FORBIDDEN', '方法不支持', origin)
  })
  return new Promise((resolveListen) => server.listen(port, '127.0.0.1', () => resolveListen({
    state,
    close: () => new Promise((r) => {
      for (const held of state.heldPermitGets.splice(0)) { try { held.res.destroy() } catch {} }
      server.close(r)
    }),
  })))
}

// 供应商 + 审计服务替身（契约 A5 / A6）：验证确认 POST 计数、202 待查恢复与跨订单隔离。
// 只模拟前端需要的字段与状态码，不实现真实链码或鉴权。
export function startSupplierAuditDouble(port) {
  const NOW = '2026-12-16T10:00:00.000Z'
  const REGISTERED_TEXT = 'chainpermit evidence demo'
  const MAX_EVIDENCE_BYTES = 5 * 1024 * 1024
  const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
  const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex')

  const state = {
    /** 确认响应队列：'200' | 'hold' | 'reset' | { status: '202', operation: 'VALID' | 'INVALID' | 'UNKNOWN', commit?: boolean } */
    confirmQueue: [],
    orders: new Map(),
    operations: new Map(),
    /** 订单查询返回 503：用于验证“Operation 成功但订单回读失败”时仍保留原操作号。 */
    orderGetStatus: '200',
    /** 持续断开所有确认请求：浏览器会对被中断的请求自动重试一次，需全部拒绝才能得到断连语义。 */
    resetConfirmAll: false,
    /** 订单 GET 错单映射：把请求的 orderId 返回成另一个订单，验证页面核对返回的订单号。 */
    orderGetAlias: new Map(),
    holdNextEvidence: false,
    heldEvidence: [],
    holdNextVerify: false,
    heldVerify: [],
    heldConfirm: [],
  }
  const stats = { posts: [], gets: [], other: [] }

  const confirmationOf = (orderId) => ({
    confirmationId: `c_${sha(orderId)}`,
    supplierIdentity: 'x509::CN=orgs-supplier-01::CN=orgs-ca',
    confirmTxId: `tx_confirm_${sha(`confirm:${orderId}`).slice(0, 12)}`,
  })

  const orderOf = (orderId) => ({
    schemaVersion: 1,
    orderId,
    executionId: `e_${sha(`exec:${orderId}`)}`,
    permitId: `p_${sha(`permit:${orderId}`)}`,
    supplierId: 'supplier_01',
    planSnapshot: {
      schemaVersion: 1, taskId: `task_${orderId}`, grantId: `grant_${orderId}`,
      quoteId: 'quote_C', quoteVersion: 'v1', supplierId: 'supplier_01', productId: 'keyboard',
      quantity: 10, unitPrice: 19000, amount: 190000, deliveryDays: 2, warrantyMonths: 24,
    },
    planHash: sha(`plan:${orderId}`),
    amount: 190000,
    status: 'PendingSupplier',
    supplierConfirmation: null,
    createTxId: `tx_create_${sha(`create:${orderId}`).slice(0, 12)}`,
  })

  const orderState = (orderId) => {
    if (!state.orders.has(orderId)) state.orders.set(orderId, orderOf(orderId))
    return state.orders.get(orderId)
  }

  const confirmed = (order) => (order.status === 'Confirmed'
    ? order
    : {
      ...order,
      status: 'Confirmed',
      supplierConfirmation: confirmationOf(order.orderId),
      lastTxId: confirmationOf(order.orderId).confirmTxId,
    })

  const evidenceOf = (orderId) => ({
    orderId,
    items: [
      { kind: 'QUOTE_SNAPSHOT', result: 'MISSING', reason: 'EVIDENCE_NOT_REGISTERED' },
      { kind: 'AGENT_TRACE', result: 'MISSING', reason: 'EVIDENCE_NOT_REGISTERED' },
      {
        kind: 'EXECUTION_LOG',
        evidenceId: `ev_${orderId}`,
        expectedHash: sha(REGISTERED_TEXT),
        registrantIdentity: 'x509::CN=orgp-supervisor',
        createTxId: `tx_evidence_${sha(orderId).slice(0, 12)}`,
        result: 'REGISTERED',
      },
    ],
    source: { org: 'OrgA', peerAlias: 'peer-orga-1', checkedAt: NOW },
  })

  const auditOrderOf = (orderId) => {
    const order = orderState(orderId)
    const missingApproval = orderId.includes('missing')
    const history = [
      { type: 'Grant', id: `grant_${orderId}`, items: [{ txId: 'tx_grant', isDelete: false, value: { grantId: `grant_${orderId}` } }] },
      { type: 'Permit', id: order.permitId, items: [{ txId: 'tx_permit', isDelete: false, value: { permitId: order.permitId } }] },
      { type: 'Execution', id: order.executionId, items: [{ txId: 'tx_consume', isDelete: false, value: { executionId: order.executionId } }] },
      { type: 'Order', id: orderId, items: [{ txId: 'tx_consume', isDelete: false, value: { orderId } }] },
    ]
    if (!missingApproval) {
      history.splice(1, 0, {
        type: 'Approval',
        id: `approval_${orderId}`,
        items: [{ txId: 'tx_approval', isDelete: false, value: { approvalId: `approval_${orderId}` } }],
      })
    }
    return {
      grant: {
        schemaVersion: 1, grantId: `grant_${orderId}`, taskId: `task_${orderId}`,
        budgetLimit: 200000, allowedActions: ['CREATE_ORDER'], status: 'Active',
      },
      approval: missingApproval
        ? null
        : { schemaVersion: 1, approvalId: `approval_${orderId}`, grantId: `grant_${orderId}`, amount: 190000, status: 'Approved' },
      permit: { schemaVersion: 1, permitId: order.permitId, approvalId: `approval_${orderId}`, status: 'Active' },
      execution: { schemaVersion: 1, executionId: order.executionId, orderId, requestId: `req_${orderId}`, status: 'Committed' },
      order,
      history,
      missing: missingApproval ? ['Approval', 'history:Approval'] : [],
      source: { org: 'OrgA', peerAlias: 'peer-orga-1', checkedAt: NOW },
    }
  }

  const send = (res, status, body, origin) => {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': origin || '*',
      'Access-Control-Allow-Headers': 'authorization, content-type',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      Vary: 'Origin',
    })
    res.end(JSON.stringify(body))
  }
  const fail = (res, status, code, message, origin) => send(res, status, {
    ok: false, error: { code, message, retryable: false }, meta: { mode: 'real' },
  }, origin)
  const readBody = (req) => new Promise((resolve) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => resolve(raw))
  })

  const server = createServer(async (req, res) => {
    const origin = req.headers.origin
    const path = (req.url || '/').split('?')[0] || '/'
    if (req.method === 'OPTIONS') {
      stats.other.push({ method: 'OPTIONS', path })
      return send(res, 204, {}, origin)
    }

    const confirmMatch = /^\/api\/v1\/orders\/([^/]+)\/confirm$/.exec(path)
    if (req.method === 'POST' && confirmMatch) {
      const orderId = decodeURIComponent(confirmMatch[1])
      const raw = await readBody(req)
      stats.posts.push({ path, body: raw, authorization: req.headers.authorization })
      if (state.resetConfirmAll) {
        res.destroy()
        return
      }
      const plan = state.confirmQueue.shift() ?? '200'
      if (plan === 'hold') {
        state.heldConfirm.push(res)
        return
      }
      if (plan === 'reset') {
        res.destroy()
        return
      }
      if (plan && typeof plan === 'object' && plan.status === 'nodata') {
        // 200 且 ok:true 但缺少 data：页面不得当作确认成功，也不能清除待查占位。
        return send(res, 200, { ok: true, meta: { mode: 'real' } }, origin)
      }
      if (plan && typeof plan === 'object' && plan.status === 'bare503') {
        // 代理返回非 JSON 的 503：没有契约错误码，不能证明未提交。
        res.writeHead(503, { 'Content-Type': 'text/html', 'Access-Control-Allow-Origin': origin || '*' })
        res.end('<html>gateway unavailable</html>')
        return
      }
      if (plan && typeof plan === 'object' && plan.status === 'badbody') {
        // 200 但响应体不是合法 JSON：模拟响应丢失，页面应按结果未知保留原编号。
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': origin || '*' })
        res.end('not-json')
        return
      }
      if (plan && typeof plan === 'object' && plan.status === 'mismatch') {
        // 200 但返回的是其他订单：页面不得当作本单确认成功。
        const other = confirmed(orderState('o_other_order'))
        return send(res, 200, {
          ok: true,
          data: other,
          operationId: `op_confirm_${orderId}`,
          transaction: { txId: other.supplierConfirmation.confirmTxId, status: 'VALID', validationCode: 'VALID' },
          meta: { mode: 'real' },
        }, origin)
      }
      if (plan && typeof plan === 'object' && typeof plan.status === 'number') {
        const defaultCode = plan.status === 503 ? 'DEPENDENCY_UNAVAILABLE' : 'INTERNAL_ERROR'
        const transaction = plan.transaction || plan.validationCode
          ? {
            status: plan.transaction ?? 'INVALID',
            ...(plan.validationCode ? { validationCode: plan.validationCode } : {}),
          }
          : null
        return send(res, plan.status, {
          ok: false,
          error: { code: plan.code ?? defaultCode, message: plan.message ?? '供应商提交失败', retryable: plan.status === 503 },
          ...(transaction ? { transaction } : {}),
          meta: { mode: 'real' },
        }, origin)
      }
      if (plan && typeof plan === 'object' && plan.status === '202') {
        const operationId = `op_confirm_${orderId}`
        const operationStatus = plan.operation ?? 'UNKNOWN'
        state.operations.set(operationId, {
          operationId,
          status: operationStatus,
          createdAt: NOW,
          updatedAt: NOW,
          resourceType: 'Order',
          resourceId: orderId,
          requestId: orderId,
          ...(operationStatus === 'INVALID' ? { validationCode: 'MVLS_INVALID' } : {}),
        })
        // commit=false 模拟“链上已 VALID 但本地业务状态尚未补齐”。
        if (operationStatus === 'VALID' && plan.commit !== false) {
          state.orders.set(orderId, confirmed(orderState(orderId)))
        }
        return send(res, 202, {
          ok: false,
          error: { code: 'COMMIT_TIMEOUT', message: '提交结果待查', retryable: true },
          transaction: { status: 'UNKNOWN' },
          recovery: { operationId, requestId: orderId },
          meta: { mode: 'real' },
        }, origin)
      }
      const next = confirmed(orderState(orderId))
      state.orders.set(orderId, next)
      return send(res, 200, {
        ok: true,
        data: next,
        operationId: `op_confirm_${orderId}`,
        transaction: { txId: next.supplierConfirmation.confirmTxId, status: 'VALID', validationCode: 'VALID' },
        meta: { mode: 'real' },
      }, origin)
    }

    if (req.method === 'POST' && path === '/api/v1/audit/verify-evidence') {
      const raw = await readBody(req)
      const body = JSON.parse(raw || '{}')
      const content = body.contentBase64
      stats.other.push({
        method: 'POST', path, orderId: body.orderId, evidenceId: body.evidenceId,
        omitted: content === undefined, chars: typeof content === 'string' ? content.length : 0,
      })
      if (!body.orderId || !body.evidenceId) return fail(res, 400, 'INVALID_ARGUMENT', '缺少 orderId 或 evidenceId', origin)
      if (body.evidenceId !== `ev_${body.orderId}`) {
        return fail(res, 404, 'EVIDENCE_NOT_FOUND', '该证据登记属于其他订单', origin)
      }
      const expectedHash = sha(REGISTERED_TEXT)
      // 可挂起核验响应：模拟“切单后旧订单的核验结果才到达”。
      const respond = (data) => {
        const payload = { ok: true, data, meta: { mode: 'real' } }
        if (state.holdNextVerify) {
          state.holdNextVerify = false
          state.heldVerify.push({ res, origin, payload })
          return
        }
        return send(res, 200, payload, origin)
      }
      if (content === undefined) {
        return respond({ evidenceId: body.evidenceId, expectedHash, result: 'MISSING', reason: 'CONTENT_NOT_PROVIDED' })
      }
      if (typeof content !== 'string' || !BASE64_RE.test(content)) {
        return fail(res, 400, 'INVALID_ARGUMENT', 'contentBase64 不是严格标准 base64', origin)
      }
      const bytes = Buffer.from(content, 'base64')
      if (bytes.length > MAX_EVIDENCE_BYTES) {
        return fail(res, 413, 'PAYLOAD_TOO_LARGE', '证据内容超过 5 MiB 上限', origin)
      }
      const actualHash = createHash('sha256').update(bytes).digest('hex')
      return respond({
        evidenceId: body.evidenceId,
        expectedHash,
        actualHash,
        result: actualHash === expectedHash ? 'MATCH' : 'MISMATCH',
      })
    }

    if (req.method === 'GET') {
      stats.gets.push({ path, authorization: req.headers.authorization })
      const orderMatch = /^\/api\/v1\/orders\/([^/]+)$/.exec(path)
      if (orderMatch) {
        const orderId = decodeURIComponent(orderMatch[1])
        if (state.orderGetStatus === '503') {
          return fail(res, 503, 'DEPENDENCY_UNAVAILABLE', '供应商依赖不可用', origin)
        }
        if (orderId.startsWith('missing_')) return fail(res, 404, 'NOT_FOUND', '未查到该订单', origin)
        const servedId = state.orderGetAlias.get(orderId) ?? orderId
        return send(res, 200, {
          ok: true,
          data: {
            order: orderState(servedId),
            verification: { sourceOrg: 'OrgS', peerAlias: 'peer-orgs-1', checkedAt: NOW },
          },
          meta: { mode: 'real' },
        }, origin)
      }
      const opMatch = /^\/api\/v1\/operations\/([^/]+)$/.exec(path)
      if (opMatch) {
        const operationId = decodeURIComponent(opMatch[1])
        const operation = state.operations.get(operationId)
        if (!operation) return fail(res, 404, 'NOT_FOUND', '未查到该操作', origin)
        return send(res, 200, { ok: true, data: operation, meta: { mode: 'real' } }, origin)
      }
      const evidenceMatch = /^\/api\/v1\/audit\/orders\/([^/]+)\/evidence$/.exec(path)
      if (evidenceMatch) {
        const orderId = decodeURIComponent(evidenceMatch[1])
        if (orderId.startsWith('missing_order')) return fail(res, 404, 'NOT_FOUND', '未查到该订单', origin)
        const payload = { ok: true, data: evidenceOf(orderId), meta: { mode: 'real' } }
        if (state.holdNextEvidence) {
          state.holdNextEvidence = false
          state.heldEvidence.push({ res, origin, payload })
          return
        }
        return send(res, 200, payload, origin)
      }
      const auditMatch = /^\/api\/v1\/audit\/orders\/([^/]+)$/.exec(path)
      if (auditMatch) {
        const orderId = decodeURIComponent(auditMatch[1])
        if (orderId.startsWith('missing_order')) return fail(res, 404, 'NOT_FOUND', '未查到该订单', origin)
        return send(res, 200, { ok: true, data: auditOrderOf(orderId), meta: { mode: 'real' } }, origin)
      }
      return fail(res, 404, 'NOT_FOUND', '替身未实现该路由', origin)
    }

    stats.other.push({ method: req.method, path })
    return fail(res, 405, 'FORBIDDEN', '方法不支持', origin)
  })

  return new Promise((resolveListen) => server.listen(port, '127.0.0.1', () => resolveListen({
    state,
    stats,
    /** 服务端实际收到的确认 POST 数：用于断言“刷新与恢复都不重发确认”。 */
    confirmPosts: () => stats.posts.length,
    /** 模拟“后来才补齐”：把订单标记为已确认 / 改操作状态，用于验证恢复流程的后续分支。 */
    markConfirmed: (orderId) => state.orders.set(orderId, confirmed(orderState(orderId))),
    setOperationStatus: (operationId, status) => {
      const operation = state.operations.get(operationId)
      if (operation) state.operations.set(operationId, { ...operation, status, updatedAt: NOW })
    },
    /** 覆盖操作字段：模拟操作号/资源归属与待查订单不一致，验证页面不误当作本单结果。 */
    setOperationFields: (operationId, patch) => {
      const operation = state.operations.get(operationId)
      if (operation) state.operations.set(operationId, { ...operation, ...patch, updatedAt: NOW })
    },
    /** 让订单 GET 返回另一个订单（错单响应），传空清除。 */
    setOrderGetAlias: (orderId, servedId) => {
      if (servedId) state.orderGetAlias.set(orderId, servedId)
      else state.orderGetAlias.delete(orderId)
    },
    heldConfirmCount: () => state.heldConfirm.length,
    releaseConfirm: () => { for (const r of state.heldConfirm.splice(0)) { try { r.destroy() } catch {} } },
    heldEvidenceCount: () => state.heldEvidence.length,
    /** 释放被挂起的证据清单响应，模拟“切单后旧订单响应才到达”。 */
    releaseEvidence: () => {
      for (const held of state.heldEvidence.splice(0)) {
        try { send(held.res, 200, held.payload, held.origin) } catch {}
      }
    },
    heldVerifyCount: () => state.heldVerify.length,
    /** 释放被挂起的核验响应，模拟“切单后旧订单核验结果才到达”。 */
    releaseVerify: () => {
      for (const held of state.heldVerify.splice(0)) {
        try { send(held.res, 200, held.payload, held.origin) } catch {}
      }
    },
    verifyCalls: () => stats.other.filter((s) => s.path === '/api/v1/audit/verify-evidence'),
    close: () => new Promise((r) => {
      for (const held of state.heldConfirm.splice(0)) { try { held.destroy() } catch {} }
      for (const held of state.heldEvidence.splice(0)) { try { held.res.destroy() } catch {} }
      for (const held of state.heldVerify.splice(0)) { try { held.res.destroy() } catch {} }
      server.close(r)
    }),
  })))
}
