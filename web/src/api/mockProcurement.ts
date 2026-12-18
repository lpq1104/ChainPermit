// 采购服务（1号）mock 适配器：覆盖 Task、Grant、Plan、审批、显式发证与执行/订单查询。
// 全部响应附 meta:{mode:"mock"}；数据保存在浏览器 localStorage，刷新后可按原 ID 恢复。
// 不返回 transaction 字段，不伪造链上 VALID；审批与发证是两个独立动作，消费由 mockAgent 模拟。

import {
  ApiError, BUSINESS_ID_RE,
  type ApiSuccess, type Approval, type Execution, type ExecutionResult, type Grant, type GrantInput,
  type Operation, type Order, type Permit, type Plan, type PlanSnapshot, type Task, type TaskInput,
} from './types'

const STORAGE_KEY = 'chainpermit.mock.procurement.v1'

interface MockStore {
  tasks: Record<string, Task>
  plans: Record<string, Plan>
  grants: Record<string, Grant>
  approvals: Record<string, Approval>
  permits: Record<string, Permit>
  executions: Record<string, Execution>
  orders: Record<string, Order>
}

function load(): MockStore {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Partial<MockStore>
    return {
      tasks: parsed.tasks ?? {},
      plans: parsed.plans ?? {},
      grants: parsed.grants ?? {},
      approvals: parsed.approvals ?? {},
      permits: parsed.permits ?? {},
      executions: parsed.executions ?? {},
      orders: parsed.orders ?? {},
    }
  } catch {
    return { tasks: {}, plans: {}, grants: {}, approvals: {}, permits: {}, executions: {}, orders: {} }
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

/** 仅 mock：mockAgent 在主管显式发证后模拟 agent 消费，供主管页演示执行与订单查询。
 *  不产生链上交易或 VALID；同一方案重复调用返回同一执行与订单。 */
export async function consumeMockPermit(planId: string, runId: string) {
  const store = load()
  const plan = store.plans[planId]
  if (!plan?.approvalId || !plan.permitId) return null
  const permit = store.permits[plan.permitId]
  if (!permit) return null
  if (permit.status === 'Consumed' && permit.executionId) {
    const execution = store.executions[permit.executionId]
    if (execution) {
      return { approvalId: plan.approvalId, permitId: permit.permitId, requestId: execution.requestId, executionId: execution.executionId, orderId: execution.orderId }
    }
  }
  if (permit.status !== 'Active') return null
  const requestId = `req_${(await sha256(['mock-request', runId, planId])).slice(0, 48)}`
  const executionId = `e_${await sha256(['mock-execution', planId])}`
  const orderId = `o_${await sha256(['mock-order', planId])}`
  const approval = store.approvals[plan.approvalId]
  const snapshot = plan.planSnapshot
  const execution: Execution = {
    schemaVersion: 1,
    executionId,
    orderId,
    requestId,
    callerIdentity: permit.agentIdentity,
    payloadHash: plan.planHash,
    permitId: permit.permitId,
    grantId: permit.grantId,
    approvalId: permit.approvalId,
    planHash: plan.planHash,
    consumeTxId: `mock_consume_${executionId.slice(2, 14)}`,
    createTxId: `mock_exec_${executionId.slice(2, 14)}`,
  }
  const order: Order = {
    schemaVersion: 1,
    orderId,
    executionId,
    permitId: permit.permitId,
    supplierId: permit.supplierId,
    planSnapshot: snapshot,
    planHash: plan.planHash,
    amount: permit.amount,
    status: 'PendingSupplier',
    supplierConfirmation: null,
    createTxId: `mock_order_${orderId.slice(2, 14)}`,
  }
  store.executions[executionId] = execution
  store.orders[orderId] = order
  store.permits[permit.permitId] = {
    ...permit,
    status: 'Consumed',
    executionId,
    lastTxId: `mock_consume_${executionId.slice(2, 14)}`,
  }
  if (approval) store.approvals[approval.approvalId] = { ...approval, permitId: permit.permitId }
  persist(store)
  return { approvalId: permit.approvalId, permitId: permit.permitId, requestId, executionId, orderId }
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

  /** POST /api/v1/grants：绑定当前 Task；mock 仅本地演示，不返回链上 transaction。 */
  async createGrant(input: GrantInput): Promise<ApiSuccess<Grant>> {
    await sleep(250)
    for (const key of ['grantId', 'taskId'] as const) {
      if (!BUSINESS_ID_RE.test(input[key] ?? '')) fail(400, 'INVALID_ARGUMENT', `${key} 格式不符合契约`)
    }
    if (!input.agentIdentity?.trim()) fail(400, 'INVALID_ARGUMENT', 'agentIdentity 不能为空')
    if (!Array.isArray(input.allowedSuppliers) || input.allowedSuppliers.length < 1 || input.allowedSuppliers.length > 20
      || input.allowedSuppliers.some((id) => !BUSINESS_ID_RE.test(id))
      || new Set(input.allowedSuppliers).size !== input.allowedSuppliers.length) {
      fail(400, 'INVALID_ARGUMENT', 'allowedSuppliers 需为 1—20 个不重复业务 ID')
    }
    if (input.allowedActions?.length !== 1 || input.allowedActions[0] !== 'CREATE_ORDER') {
      fail(400, 'INVALID_ARGUMENT', 'allowedActions 固定为 ["CREATE_ORDER"]')
    }
    if (input.policyVersion !== 'v1') fail(400, 'INVALID_ARGUMENT', 'policyVersion 固定为 v1')
    const store = load()
    const task = store.tasks[input.taskId]
    if (!task) fail(404, 'NOT_FOUND', '未查到该 Task 或不属于当前主管')
    if (input.grantId !== task.grantId || input.budgetLimit !== task.budgetLimit) {
      fail(400, 'INVALID_ARGUMENT', 'grantId 与 budgetLimit 必须沿用 Task 的值')
    }
    const existing = store.grants[input.grantId]
    if (existing) {
      const keys: Array<keyof GrantInput> = [
        'grantId', 'taskId', 'agentIdentity', 'allowedSuppliers', 'allowedActions', 'budgetLimit', 'policyVersion',
      ]
      const same = keys.every((key) => JSON.stringify(existing[key]) === JSON.stringify(input[key]))
      if (!same) fail(409, 'IDEMPOTENCY_CONFLICT', '同一个 grantId 已绑定不同输入')
      return { ok: true, data: existing, replayed: true, meta: { mode: 'mock' } }
    }
    const grant: Grant = {
      ...input,
      schemaVersion: 1,
      principalId: 'mock:orgp-supervisor',
      budgetUsed: 0,
      status: 'Active',
      createTxId: `mock_grant_${input.grantId}`,
    }
    store.grants[grant.grantId] = grant
    persist(store)
    return { ok: true, data: grant, meta: { mode: 'mock' } }
  },

  async getGrant(grantId: string): Promise<ApiSuccess<Grant>> {
    await sleep(250)
    if (!BUSINESS_ID_RE.test(grantId)) fail(400, 'INVALID_ARGUMENT', 'grantId 格式不符合契约')
    const grant = load().grants[grantId]
    if (!grant) fail(404, 'NOT_FOUND', '未查到该 Grant 或不属于当前主管')
    return { ok: true, data: grant, meta: { mode: 'mock' } }
  },

  /** POST /api/v1/grants/:grantId/revoke：仅 Active Grant 可撤销；重复撤销已 Revoked 返回原对象。 */
  async revokeGrant(grantId: string): Promise<ApiSuccess<Grant>> {
    await sleep(250)
    if (!BUSINESS_ID_RE.test(grantId)) fail(400, 'INVALID_ARGUMENT', 'grantId 格式不符合契约')
    const store = load()
    const grant = store.grants[grantId]
    if (!grant) fail(404, 'NOT_FOUND', '未查到该 Grant 或不属于当前主管')
    if (grant.status === 'Revoked') {
      return { ok: true, data: grant, replayed: true, meta: { mode: 'mock' } }
    }
    const updated: Grant = { ...grant, status: 'Revoked', lastTxId: `mock_revoke_grant_${grantId}` }
    store.grants[grantId] = updated
    persist(store)
    return { ok: true, data: updated, meta: { mode: 'mock' } }
  },

  /** POST /api/v1/approvals：人工审批；只写 Approval 与 Plan.Approved，绝不自动发证。 */
  async createApproval(approvalId: string, planId: string): Promise<ApiSuccess<Approval>> {
    await sleep(250)
    if (!BUSINESS_ID_RE.test(approvalId) || !BUSINESS_ID_RE.test(planId)) {
      fail(400, 'INVALID_ARGUMENT', 'approvalId 或 planId 格式不符合契约')
    }
    const store = load()
    const plan = store.plans[planId]
    if (!plan) fail(404, 'NOT_FOUND', '未查到该 Plan 或不属于当前主管')
    if (plan.approvalId) {
      if (plan.approvalId !== approvalId) fail(409, 'IDEMPOTENCY_CONFLICT', '该 Plan 已绑定其他 approvalId')
      const existing = store.approvals[approvalId]
      if (!existing) fail(404, 'NOT_FOUND', '未查到该 Approval')
      return { ok: true, data: existing, replayed: true, meta: { mode: 'mock' } }
    }
    if (plan.status !== 'PendingApproval') fail(409, 'INVALID_STATE', '当前 Plan 状态不可审批')
    const approval: Approval = {
      schemaVersion: 1,
      approvalId,
      grantId: plan.planSnapshot.grantId,
      planSnapshot: plan.planSnapshot,
      planHash: plan.planHash,
      supplierId: plan.planSnapshot.supplierId,
      amount: plan.planSnapshot.amount,
      approverIdentity: 'mock:orgp-supervisor',
      permitId: '',
      status: 'Approved',
      createTxId: `mock_approval_${approvalId}`,
    }
    store.approvals[approvalId] = approval
    store.plans[planId] = { ...plan, status: 'Approved', approvalId }
    persist(store)
    return { ok: true, data: approval, meta: { mode: 'mock' } }
  },

  async getApproval(approvalId: string): Promise<ApiSuccess<Approval>> {
    await sleep(250)
    if (!BUSINESS_ID_RE.test(approvalId)) fail(400, 'INVALID_ARGUMENT', 'approvalId 格式不符合契约')
    const approval = load().approvals[approvalId]
    if (!approval) fail(404, 'NOT_FOUND', '未查到该 Approval 或不属于当前主管')
    return { ok: true, data: approval, meta: { mode: 'mock' } }
  },

  /** POST /api/v1/approvals/:approvalId/permit：主管显式发证；仅此动作生成 Permit。 */
  async issuePermit(approvalId: string): Promise<ApiSuccess<Permit>> {
    await sleep(250)
    if (!BUSINESS_ID_RE.test(approvalId)) fail(400, 'INVALID_ARGUMENT', 'approvalId 格式不符合契约')
    const store = load()
    const approval = store.approvals[approvalId]
    if (!approval) fail(404, 'NOT_FOUND', '未查到该 Approval 或不属于当前主管')
    if (approval.permitId) {
      const existing = store.permits[approval.permitId]
      if (!existing) fail(404, 'NOT_FOUND', '未查到该 Permit')
      return { ok: true, data: existing, replayed: true, meta: { mode: 'mock' } }
    }
    const permitId = `p_${await sha256(['mock-permit', approvalId])}`
    const permit: Permit = {
      schemaVersion: 1,
      permitId,
      approvalId,
      grantId: approval.grantId,
      planHash: approval.planHash,
      supplierId: approval.supplierId,
      amount: approval.amount,
      action: 'CREATE_ORDER',
      agentIdentity: 'mock:orgp-agent-01',
      executionId: '',
      status: 'Active',
      createTxId: `mock_permit_${approvalId}`,
    }
    store.permits[permitId] = permit
    store.approvals[approvalId] = { ...approval, permitId }
    for (const plan of Object.values(store.plans)) {
      if (plan.approvalId === approvalId) store.plans[plan.planId] = { ...plan, permitId }
    }
    persist(store)
    return { ok: true, data: permit, meta: { mode: 'mock' } }
  },

  async getPermitByApproval(approvalId: string): Promise<ApiSuccess<Permit>> {
    await sleep(250)
    if (!BUSINESS_ID_RE.test(approvalId)) fail(400, 'INVALID_ARGUMENT', 'approvalId 格式不符合契约')
    const store = load()
    const approval = store.approvals[approvalId]
    if (!approval || !approval.permitId) fail(404, 'NOT_FOUND', '未发证或未查到该 Permit')
    const permit = store.permits[approval.permitId]
    if (!permit) fail(404, 'NOT_FOUND', '未查到该 Permit')
    return { ok: true, data: permit, meta: { mode: 'mock' } }
  },

  /** GET /api/v1/permits/:permitId：撤销后按 permitId 回读原凭证。 */
  async getPermit(permitId: string): Promise<ApiSuccess<Permit>> {
    await sleep(250)
    if (!BUSINESS_ID_RE.test(permitId)) fail(400, 'INVALID_ARGUMENT', 'permitId 格式不符合契约')
    const permit = load().permits[permitId]
    if (!permit) fail(404, 'NOT_FOUND', '未查到该 Permit 或不属于当前主管')
    return { ok: true, data: permit, meta: { mode: 'mock' } }
  },

  /** POST /api/v1/permits/:permitId/revoke：只有 Active Permit 可撤销；Consumed 返回 INVALID_STATE，已 Revoked 返回原对象。 */
  async revokePermit(permitId: string): Promise<ApiSuccess<Permit>> {
    await sleep(250)
    if (!BUSINESS_ID_RE.test(permitId)) fail(400, 'INVALID_ARGUMENT', 'permitId 格式不符合契约')
    const store = load()
    const permit = store.permits[permitId]
    if (!permit) fail(404, 'NOT_FOUND', '未查到该 Permit 或不属于当前主管')
    if (permit.status === 'Consumed') fail(409, 'INVALID_STATE', 'Consumed Permit 不可撤销')
    if (permit.status === 'Revoked') {
      return { ok: true, data: permit, replayed: true, meta: { mode: 'mock' } }
    }
    const updated: Permit = { ...permit, status: 'Revoked', lastTxId: `mock_revoke_permit_${permitId}` }
    store.permits[permitId] = updated
    persist(store)
    return { ok: true, data: updated, meta: { mode: 'mock' } }
  },

  /** mock 不创建链上 Operation：主管页仅用真实模式/HTTP 替身覆盖待查恢复。 */
  async getOperation(operationId: string): Promise<ApiSuccess<Operation>> {
    await sleep(150)
    if (!BUSINESS_ID_RE.test(operationId)) fail(400, 'INVALID_ARGUMENT', 'operationId 格式不符合契约')
    fail(404, 'NOT_FOUND', 'mock 模式不保存链上 Operation')
  },

  async getExecution(executionId: string): Promise<ApiSuccess<ExecutionResult>> {
    await sleep(250)
    if (!BUSINESS_ID_RE.test(executionId)) fail(400, 'INVALID_ARGUMENT', 'executionId 格式不符合契约')
    const store = load()
    const execution = store.executions[executionId]
    if (!execution) fail(404, 'NOT_FOUND', '未查到该 Execution 或尚未由 agent 消费')
    const order = store.orders[execution.orderId]
    if (!order) fail(404, 'NOT_FOUND', '未查到该执行关联的 Order')
    return { ok: true, data: { execution, order }, meta: { mode: 'mock' } }
  },

  async getOrder(orderId: string): Promise<ApiSuccess<Order>> {
    await sleep(250)
    if (!BUSINESS_ID_RE.test(orderId)) fail(400, 'INVALID_ARGUMENT', 'orderId 格式不符合契约')
    const order = load().orders[orderId]
    if (!order) fail(404, 'NOT_FOUND', '未查到该 Order 或不属于当前主管')
    return { ok: true, data: order, meta: { mode: 'mock' } }
  },
}
