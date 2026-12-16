// AI 服务（6号）mock 适配器：行为与 services/agent/examples/http.json 一致。
// 全部响应附 meta:{mode:"mock"}，不伪造链上 VALID；状态推进保存在 localStorage，
// 页面刷新后按原 runId 恢复查询。

import { ApiError, BUSINESS_ID_RE, type ApiSuccess, type Run, type RunTracePage, type Trace } from './types'
import { buildMockPlan, markMockPlanApproved } from './mockProcurement'

const STORAGE_KEY = 'chainpermit.mock.runs.v1'

interface MockRun extends Run {
  traces: Trace[]
}

type MockStore = Record<string, MockRun>

function load(): MockStore {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as MockStore
  } catch {
    return {}
  }
}

function persist(store: MockStore) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(store))
}

function nowIso(offsetMs = 0) {
  return new Date(Date.now() + offsetMs).toISOString()
}

function fail(httpStatus: number, code: string, message: string, retryable: boolean): never {
  throw new ApiError({ code, message, httpStatus, retryable, pending: httpStatus === 202 })
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

function trace(
  sequence: number,
  tool: string,
  startedAt: string,
  durationMs: number,
  input: Record<string, unknown>,
  output: Record<string, unknown>,
  businessIds: Record<string, unknown>,
): Trace {
  return {
    sequence,
    tool,
    startedAt,
    finishedAt: new Date(Date.parse(startedAt) + durationMs).toISOString(),
    input,
    output,
    businessIds,
  }
}

/** 启动 1.2 秒后应推进到 WaitingApproval。按 createdAt 补算：刷新或恢复查询时也能推进，不依赖页面内定时器。
 * 同时生成 mock Plan（契约 A4 GET /plans/:planId 可查），planId / planHash 与 6 号服务同算法。 */
const ADVANCE_DELAY_MS = 1200

async function ensureAdvanced(run: MockRun): Promise<boolean> {
  if (run.status !== 'Running') return false
  if (Date.now() - Date.parse(run.createdAt) < ADVANCE_DELAY_MS) return false
  const plan = await buildMockPlan(run.runId, run.taskId)
  const { quoteId, quoteVersion, amount, productId, quantity } = plan.planSnapshot
  const t = nowIso()
  run.status = 'WaitingApproval'
  run.planId = plan.planId
  run.updatedAt = t
  run.traces.push(
    trace(2, 'GetQuote', t, 18, { productId, quantity }, { quoteId, quoteVersion, amount }, { runId: run.runId, taskId: run.taskId, quoteId }),
    trace(3, 'SubmitPlan', t, 25, { planId: plan.planId, quoteId }, { planId: plan.planId, status: plan.status }, { runId: run.runId, taskId: run.taskId, planId: plan.planId }),
  )
  return true
}

function snapshot(run: MockRun): Run {
  const { traces: _traces, ...rest } = run
  return { ...rest }
}

export const mockAgentApi = {
  /** POST /api/v1/runs：同 runId 同 taskId 返回原 Run（replayed），不同 taskId 报冲突；demo02_task 触发 503 依赖故障样例。 */
  async startRun(runId: string, taskId: string): Promise<ApiSuccess<Run>> {
    await sleep(300)
    if (!BUSINESS_ID_RE.test(runId) || !BUSINESS_ID_RE.test(taskId)) {
      fail(400, 'INVALID_ARGUMENT', '请求字段、路径或请求体不符合契约', false)
    }
    const store = load()
    const existing = store[runId]
    if (existing) {
      if (existing.taskId !== taskId) {
        fail(409, 'IDEMPOTENCY_CONFLICT', '同一个编号已绑定不同输入', false)
      }
      return { ok: true, data: snapshot(existing), replayed: true, meta: { mode: 'mock' } }
    }
    for (const other of Object.values(store)) {
      if (other.taskId === taskId && (other.status === 'Running' || other.status === 'WaitingApproval')) {
        fail(409, 'INVALID_STATE', `任务 ${taskId} 已有进行中的 Run（${other.runId}），终态后可新建 Run`, false)
      }
    }
    if (taskId === 'demo02_task') {
      fail(503, 'DEPENDENCY_UNAVAILABLE', '依赖服务暂不可用', true)
    }
    const t0 = nowIso()
    const run: MockRun = {
      runId,
      taskId,
      status: 'Running',
      createdAt: t0,
      updatedAt: t0,
      traceRefs: [`/api/v1/runs/${runId}/traces`],
      traces: [
        trace(1, 'SearchProducts', t0, 12, { productId: 'keyboard' }, { found: true, candidates: 4 }, { runId, taskId }),
      ],
    }
    store[runId] = run
    persist(store)
    return { ok: true, data: snapshot(run), meta: { mode: 'mock' } }
  },

  /** GET /api/v1/runs/:runId。查询时按 createdAt 补算状态推进，Running 中刷新也能恢复。 */
  async getRun(runId: string): Promise<ApiSuccess<Run>> {
    await sleep(250)
    const store = load()
    const run = store[runId]
    if (!run) {
      fail(404, 'NOT_FOUND', '未查到该 Run 或不属于当前会话', false)
    }
    if (await ensureAdvanced(run)) persist(store)
    return { ok: true, data: snapshot(run), meta: { mode: 'mock' } }
  },

  /** GET /api/v1/runs/:runId/traces。与 getRun 同步补算，保证轨迹与状态一致。 */
  async getTraces(runId: string): Promise<ApiSuccess<RunTracePage>> {
    await sleep(250)
    const store = load()
    const run = store[runId]
    if (!run) {
      fail(404, 'NOT_FOUND', '未查到该 Run 或不属于当前会话', false)
    }
    if (await ensureAdvanced(run)) persist(store)
    const items = [...run.traces].sort((a, b) => a.sequence - b.sequence)
    return { ok: true, data: { runId, items }, meta: { mode: 'mock' } }
  },

  /** 仅 mock：模拟主管在采购服务审批通过后，Run 继续消费凭证并完成。 */
  async simulateApproval(runId: string): Promise<ApiSuccess<Run>> {
    await sleep(300)
    const store = load()
    const run = store[runId]
    if (!run) {
      fail(404, 'NOT_FOUND', '未查到该 Run 或不属于当前会话', false)
    }
    if (run.status !== 'WaitingApproval') {
      fail(409, 'INVALID_STATE', `当前状态 ${run.status} 不可执行模拟审批`, false)
    }
    const t = nowIso()
    const approvalId = `${runId}_approval`
    const permitId = `${runId}_permit`
    const requestId = `${runId}_req`
    run.approvalId = approvalId
    run.permitId = permitId
    if (run.planId) markMockPlanApproved(run.planId, approvalId, permitId)
    run.requestId = requestId
    run.executionId = `${runId}_exec`
    run.updatedAt = t
    run.traces.push(
      trace(4, 'GetPermit', t, 15, { approvalId }, { permitId, status: 'Active' }, { runId, taskId: run.taskId, approvalId, permitId }),
      trace(5, 'ConsumePermitAndCreateOrder', t, 30, { requestId, permitId }, { accepted: true, orderId: `${runId}_order` }, { runId, taskId: run.taskId, permitId, requestId }),
    )
    run.status = 'Completed'
    run.updatedAt = nowIso()
    persist(store)
    return { ok: true, data: snapshot(run), meta: { mode: 'mock' } }
  },
}
