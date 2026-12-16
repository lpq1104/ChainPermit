// 浏览器回归：静态服务 + HTTP 替身。不属于产品代码，仅用于前端验收复跑。
import { createServer } from 'node:http'
import { readFile, realpath, stat } from 'node:fs/promises'
import { join, resolve, sep, extname } from 'node:path'
import { fileURLToPath } from 'node:url'

/** web/ 目录与测试构建产物目录：脚本位于 web/test/ui/。 */
export const WEB_ROOT = fileURLToPath(new URL('../../', import.meta.url))
export const DIST_DIR = process.env.CHAINPERMIT_UI_OUT || join(WEB_ROOT, 'dist')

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
