// 采购服务（1号）mock 适配器：覆盖本轮的 POST/GET Task 与 GET Plan（契约 A4）。
// 全部响应附 meta:{mode:"mock"}；Task/Plan 存在浏览器 localStorage，刷新后可按原 ID 恢复。
// Plan 的 planHash 按契约 B2.4 的有序数组 SHA-256 计算，但不代表链上审批或发证。

import { ApiError, BUSINESS_ID_RE, type ApiSuccess, type Plan, type PlanSnapshot, type Task, type TaskInput } from './types'

const STORAGE_KEY = 'chainpermit.mock.procurement.v1'

interface MockStore {
  tasks: Record<string, Task>
  plans: Record<string, Plan>
}

function load(): MockStore {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Partial<MockStore>
    return { tasks: parsed.tasks ?? {}, plans: parsed.plans ?? {} }
  } catch {
    return { tasks: {}, plans: {} }
  }
}

function persist(store: MockStore) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(store))
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

function fail(httpStatus: number, code: string, message: string): never {
  throw new ApiError({ code, message, httpStatus, retryable: false })
}

async function sha256(values: unknown[]): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(values))
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

const isInt = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value)

/** 与采购服务 taskInputSchema 对齐的本地校验；返回第一条错误，全部通过返回 null。 */
function invalidTaskInput(input: TaskInput): string | null {
  for (const key of ['taskId', 'grantId', 'productId'] as const) {
    if (!BUSINESS_ID_RE.test(input[key] ?? '')) {
      return `INVALID_ARGUMENT：${key} 需为 1—96 位 ASCII 字母数字、下划线或短横线`
    }
  }
  const length = Array.from(input.requirementText ?? '').length
  if (length < 1 || length > 4000 || (input.requirementText ?? '').trim() === '') {
    return 'INVALID_ARGUMENT：requirementText 需为 1—4000 字符且非全空白'
  }
  if (!isInt(input.quantity) || input.quantity < 1) return 'INVALID_ARGUMENT：quantity 需为不小于 1 的整数'
  if (!isInt(input.budgetLimit) || input.budgetLimit < 1) return 'INVALID_ARGUMENT：budgetLimit 需为不小于 1 的整数（分）'
  if (!isInt(input.maxDeliveryDays) || input.maxDeliveryDays < 0) {
    return 'INVALID_ARGUMENT：maxDeliveryDays 需为不小于 0 的整数'
  }
  if (!isInt(input.minWarrantyMonths) || input.minWarrantyMonths < 0) {
    return 'INVALID_ARGUMENT：minWarrantyMonths 需为不小于 0 的整数'
  }
  if (input.preference !== 'FASTEST_DELIVERY') return 'INVALID_ARGUMENT：preference 固定为 FASTEST_DELIVERY'
  return null
}

function sameTaskInput(saved: Task, input: TaskInput): boolean {
  const keys: Array<keyof TaskInput> = [
    'taskId', 'grantId', 'requirementText', 'productId', 'quantity',
    'budgetLimit', 'maxDeliveryDays', 'minWarrantyMonths', 'preference',
  ]
  return keys.every((key) => saved[key] === input[key])
}

/** mock 演示用报价：共享 fixture 的 quote_C v1（supplier_01，19000 分/件，2 天到货，24 个月保修）。 */
const MOCK_QUOTE = {
  quoteId: 'quote_C',
  quoteVersion: 'v1',
  supplierId: 'supplier_01',
  unitPrice: 19000,
  deliveryDays: 2,
  warrantyMonths: 24,
}

/**
 * Run 进入 WaitingApproval 时生成 mock Plan，供页面按 A4 GET /plans/:planId 查询。
 * 若该 taskId 已在 mock 中创建 Task，则沿用其 grantId、商品与数量；否则使用 demo01 默认值。
 * planId 与 planHash 的算法与 6 号服务一致，替换编号后仍会重算。
 */
export async function buildMockPlan(runId: string, taskId: string): Promise<Plan> {
  const store = load()
  const task = store.tasks[taskId]
  const snapshot: PlanSnapshot = {
    schemaVersion: 1,
    taskId,
    grantId: task?.grantId ?? 'demo01_grant',
    quoteId: MOCK_QUOTE.quoteId,
    quoteVersion: MOCK_QUOTE.quoteVersion,
    supplierId: MOCK_QUOTE.supplierId,
    productId: task?.productId ?? 'keyboard',
    quantity: task?.quantity ?? 10,
    unitPrice: MOCK_QUOTE.unitPrice,
    amount: (task?.quantity ?? 10) * MOCK_QUOTE.unitPrice,
    deliveryDays: MOCK_QUOTE.deliveryDays,
    warrantyMonths: MOCK_QUOTE.warrantyMonths,
  }
  const planId = `plan_${await sha256(['agent-plan', runId, taskId])}`
  const planHash = await sha256([
    'CP_PLAN_V1', snapshot.schemaVersion, snapshot.taskId, snapshot.grantId, snapshot.quoteId,
    snapshot.quoteVersion, snapshot.supplierId, snapshot.productId, snapshot.quantity,
    snapshot.unitPrice, snapshot.amount, snapshot.deliveryDays, snapshot.warrantyMonths,
  ])
  const plan: Plan = {
    planId,
    planSnapshot: snapshot,
    planHash,
    rationale: '报价 C 满足全部硬约束，在合格报价中到货最快。',
    quoteRefs: [
      { quoteId: 'quote_A', quoteVersion: 'v1' },
      { quoteId: 'quote_B', quoteVersion: 'v1' },
      { quoteId: 'quote_C', quoteVersion: 'v1' },
      { quoteId: 'quote_D', quoteVersion: 'v1' },
    ],
    schemaVersion: 1,
    status: 'PendingApproval',
    createdAt: new Date().toISOString(),
  }
  store.plans[planId] = plan
  persist(store)
  return plan
}

/** 仅 mock：模拟审批按钮推进 Run 后同步方案状态，便于演示；不代表链上审批或发证。 */
export function markMockPlanApproved(planId: string, approvalId: string, permitId: string) {
  const store = load()
  const plan = store.plans[planId]
  if (!plan) return
  plan.status = 'Approved'
  plan.approvalId = approvalId
  plan.permitId = permitId
  persist(store)
}

export const mockProcurementApi = {
  /** POST /api/v1/tasks：链下创建；同 taskId 同输入返回原 Task（replayed），不同输入 409。 */
  async createTask(input: TaskInput): Promise<ApiSuccess<Task>> {
    await sleep(250)
    const invalid = invalidTaskInput(input)
    if (invalid) fail(400, 'INVALID_ARGUMENT', invalid)
    const store = load()
    const existing = store.tasks[input.taskId]
    if (existing) {
      if (!sameTaskInput(existing, input)) {
        fail(409, 'IDEMPOTENCY_CONFLICT', '同一个 taskId 已绑定不同输入')
      }
      return { ok: true, data: existing, replayed: true, meta: { mode: 'mock' } }
    }
    const task: Task = { ...input, schemaVersion: 1, createdAt: new Date().toISOString() }
    store.tasks[task.taskId] = task
    persist(store)
    return { ok: true, data: task, meta: { mode: 'mock' } }
  },

  /** GET /api/v1/tasks/:taskId：主管所属任务，Grant 未创建也可读。 */
  async getTask(taskId: string): Promise<ApiSuccess<Task>> {
    await sleep(250)
    if (!BUSINESS_ID_RE.test(taskId)) fail(400, 'INVALID_ARGUMENT', 'taskId 格式不符合契约')
    const task = load().tasks[taskId]
    if (!task) fail(404, 'NOT_FOUND', '未查到该 Task 或不属于当前主管')
    return { ok: true, data: task, meta: { mode: 'mock' } }
  },

  /** GET /api/v1/plans/:planId：返回已保存的 mock 方案，不改审批状态。 */
  async getPlan(planId: string): Promise<ApiSuccess<Plan>> {
    await sleep(250)
    if (!BUSINESS_ID_RE.test(planId)) fail(400, 'INVALID_ARGUMENT', 'planId 格式不符合契约')
    const plan = load().plans[planId]
    if (!plan) fail(404, 'NOT_FOUND', '未查到该 Plan 或不属于当前主管')
    return { ok: true, data: plan, meta: { mode: 'mock' } }
  },
}
