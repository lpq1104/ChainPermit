<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue'
import { agentApi, simulateApproval } from '../api/client'
import { USE_MOCK } from '../api/config'
import { procurementApi } from '../api/procurement'
import { ApiError, BUSINESS_ID_RE, type ApiSuccess, type Plan, type Run, type Task, type TaskInput, type Trace } from '../api/types'
import RunTraces from '../components/RunTraces.vue'
import StatusBadge from '../components/StatusBadge.vue'
import { clearSession, confirmRun, discardAttempt, isUnconfirmedAttempt, recordAttemptOperation, restoreIds, saveAttempt, savePlan, saveTask, session } from '../stores/session'

// 共享 fixture（shared/fixtures/procurement-v1.json）的 Task 默认值，用于 mock 演示。
// 金额单位为分；preference 固定 FASTEST_DELIVERY（契约 A4）。
const DEFAULT_TASK: TaskInput = {
  taskId: 'demo01_task',
  grantId: 'demo01_grant',
  requirementText: '采购十个键盘，总价不超过两千元，三天内到货，至少两年保修；优先更快到货。',
  productId: 'keyboard',
  quantity: 10,
  budgetLimit: 200000,
  maxDeliveryDays: 3,
  minWarrantyMonths: 24,
  preference: 'FASTEST_DELIVERY',
}

const taskForm = reactive<TaskInput>({ ...DEFAULT_TASK })
const task = ref<Task | null>(null)
const taskBusy = ref(false)
const taskError = ref('')
const planIdInput = ref('')
const plan = ref<Plan | null>(null)
const planBusy = ref(false)
const planError = ref('')

const taskIdInput = ref('')
const runIdInput = ref('')
const run = ref<Run | null>(null)
const traces = ref<Trace[]>([])
const busy = ref(false)
const tracesLoading = ref(false)
const errorMsg = ref('')
const pendingInfo = ref<{ runId: string; operationId: string } | null>(null)
const pollError = ref('')
const lastMetaMode = ref<'' | 'mock' | 'real'>('')
const pollFailures = ref(0)

// Task / Plan 请求序号：后发请求使在途响应过期，避免慢速自动恢复覆盖用户的新查询，
// 也避免清除保存的 ID 后旧响应把 ID 写回本地。
let taskSeq = 0
let planSeq = 0
let followedPlanId = ''
let planInflight: { seq: number; planId: string; runId?: string } | null = null

function newRunId() {
  return `run_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`
}

function noteMode(res: ApiSuccess<unknown>) {
  const mode = res.meta?.mode
  if (mode === 'mock' || mode === 'real') lastMetaMode.value = mode
}

/** Run 返回的 planId 变化时同步 Plan 输入框：用户手工改过的值不覆盖；
 *  上一条自动跟随的方案已不属于新目标时清除。关联查询只对发起时的 (runId, planId) 有效，
 *  Run 或方案目标变化后其晚到响应失效；独立按 ID 查询不带 runId，不因切换 Run 被丢弃。 */
function followRunPlan(next?: string) {
  const id = next ?? ''
  const currentRunId = run.value?.runId ?? ''
  if (planInflight?.runId && (planInflight.runId !== currentRunId || planInflight.planId !== id)) {
    planSeq++
    planInflight = null
    planBusy.value = false
  }
  if (id === followedPlanId) return
  const prev = followedPlanId
  if (!planIdInput.value || planIdInput.value === prev) planIdInput.value = id
  followedPlanId = id
  if (!prev || prev === id) return
  if (plan.value?.planId === prev) {
    plan.value = null
    planError.value = ''
  }
}

function applyRun(runId: string, data: Run): boolean {
  // 响应身份校验：响应的 runId 必须与请求一致才采纳（契约 A2：返回的就是请求的对象）。
  // 不一致说明响应不可信，忽略该响应：不更新页面、不加载轨迹、不确认尝试。
  if (data.runId !== runId) {
    errorMsg.value = `响应的 runId（${data.runId}）与请求（${runId}）不一致，已忽略该响应，原 ID 已保留`
    return false
  }
  run.value = data
  followRunPlan(data.planId)
  // 成功取到该 Run（runId+taskId 匹配）即确认：清除未确认尝试、更新已确认记录，
  // 不依赖临时待查横幅（刷新后横幅会丢，恢复记录不会）。
  confirmRun(runId, data.taskId)
  if (pendingInfo.value?.runId === runId) pendingInfo.value = null
  return true
}

function applyError(err: unknown, runId?: string) {
  if (err instanceof ApiError) {
    errorMsg.value = `${err.code}（HTTP ${err.httpStatus}）：${err.message}`
    if (err.pending && runId) {
      // 结果待查：记录本次尝试的原 runId，只能按该 ID 查询，不查其他 Run。
      // 原 operationId 随未确认尝试一起持久化，刷新后仍能显示原操作号（不用主管会话代查 agent 专属操作）。
      pendingInfo.value = { runId, operationId: err.operationId ?? err.recovery?.operationId ?? '' }
      recordAttemptOperation(runId, pendingInfo.value.operationId)
    }
    // 404 只表示“当前查询未查到”，不能证明启动未生效（可能尚未持久化或尚未生效），
    // 因此不清除未确认尝试：可稍后继续按原 ID 查询或按原参数重试。
  } else {
    errorMsg.value = '请求失败：未知错误'
  }
}

function money(fen: number) {
  return `${(fen / 100).toFixed(2)} 元（${fen} 分）`
}

function describeError(err: unknown, service: string) {
  return err instanceof ApiError
    ? `${err.code}（HTTP ${err.httpStatus}）：${err.message}`
    : `${service}请求失败：未知错误`
}

function taskInputError(message: string): null {
  taskError.value = `INVALID_ARGUMENT：${message}`
  return null
}

/** 从表单读取 TaskInput 并按 A4 做本地校验；金额单位为分，身份字段由服务端确定。 */
function readTaskInput(): TaskInput | null {
  const taskId = taskForm.taskId.trim()
  const grantId = taskForm.grantId.trim()
  const productId = taskForm.productId.trim()
  const requirementText = taskForm.requirementText.trim()
  const quantity = Number(taskForm.quantity)
  const budgetLimit = Number(taskForm.budgetLimit)
  const maxDeliveryDays = Number(taskForm.maxDeliveryDays)
  const minWarrantyMonths = Number(taskForm.minWarrantyMonths)
  if (!BUSINESS_ID_RE.test(taskId)) return taskInputError('taskId 需为 1—96 位 ASCII 字母数字、下划线或短横线')
  if (!BUSINESS_ID_RE.test(grantId)) return taskInputError('grantId 需为 1—96 位 ASCII 字母数字、下划线或短横线')
  if (!BUSINESS_ID_RE.test(productId)) return taskInputError('productId 需为 1—96 位 ASCII 字母数字、下划线或短横线')
  const textLength = Array.from(requirementText).length
  if (textLength < 1 || textLength > 4000) return taskInputError('requirementText 需为 1—4000 字符且非全空白')
  if (!Number.isSafeInteger(quantity) || quantity < 1) return taskInputError('quantity 需为不小于 1 的整数')
  if (!Number.isSafeInteger(budgetLimit) || budgetLimit < 1) return taskInputError('budgetLimit 需为不小于 1 的整数（分）')
  if (!Number.isSafeInteger(maxDeliveryDays) || maxDeliveryDays < 0) {
    return taskInputError('maxDeliveryDays 需为不小于 0 的整数')
  }
  if (!Number.isSafeInteger(minWarrantyMonths) || minWarrantyMonths < 0) {
    return taskInputError('minWarrantyMonths 需为不小于 0 的整数')
  }
  return {
    taskId,
    grantId,
    requirementText,
    productId,
    quantity,
    budgetLimit,
    maxDeliveryDays,
    minWarrantyMonths,
    preference: 'FASTEST_DELIVERY',
  }
}

/** 采纳 Task 响应：taskId 必须与请求一致。manual=true（用户创建/查询）回填表单并保存；
 *  manual=false（刷新恢复）只更新展示，不覆盖用户正在编辑的输入。 */
function applyTask(taskId: string, data: Task, manual = true): boolean {
  if (data.taskId !== taskId) {
    taskError.value = `响应的 taskId（${data.taskId}）与请求（${taskId}）不一致，已忽略该响应`
    return false
  }
  task.value = data
  taskError.value = ''
  if (manual) {
    taskForm.taskId = taskId
    taskIdInput.value = taskId
    saveTask(taskId)
  }
  return true
}

async function onCreateTask() {
  if (taskBusy.value) return
  taskError.value = ''
  const input = readTaskInput()
  if (!input) return
  const seq = ++taskSeq
  taskBusy.value = true
  try {
    const res = await procurementApi.createTask(input)
    if (seq !== taskSeq) return
    noteMode(res)
    applyTask(input.taskId, res.data)
  } catch (err) {
    if (seq !== taskSeq) return
    taskError.value = describeError(err, '采购服务')
  } finally {
    if (seq === taskSeq) taskBusy.value = false
  }
}

/** 查询 Task：manual=true 为用户操作，占用 busy、清空旧错误并回填表单；manual=false 为刷新恢复，
 *  只按原 ID 查询，不阻塞也不覆盖用户随后发起的查询或编辑。 */
async function loadTask(taskId: string, manual = true) {
  const seq = ++taskSeq
  if (manual) {
    taskBusy.value = true
    taskError.value = ''
  }
  try {
    const res = await procurementApi.getTask(taskId)
    if (seq !== taskSeq) return
    noteMode(res)
    applyTask(taskId, res.data, manual)
  } catch (err) {
    if (seq !== taskSeq) return
    taskError.value = describeError(err, '采购服务')
    if (manual && err instanceof ApiError && err.httpStatus === 404) {
      taskError.value += '（当前查询未查到；可先创建该 Task，或确认编号与所属主管）'
    }
  } finally {
    if (manual && seq === taskSeq) taskBusy.value = false
  }
}

async function onQueryTask() {
  if (taskBusy.value) return
  const taskId = taskForm.taskId.trim()
  if (!BUSINESS_ID_RE.test(taskId)) {
    taskError.value = 'INVALID_ARGUMENT：taskId 需为 1—96 位 ASCII 字母数字、下划线或短横线'
    return
  }
  await loadTask(taskId, true)
}

/** 按 A4 GET /plans/:planId 查询方案；只读，不审批、不发证、不消费。
 *  manual=false 为刷新或 mock 审批后的自动同步：不占用 busy，也不覆盖用户的新查询。
 *  ownerRunId 仅由“查看当前 Run 的方案”传入：切换 Run 后其晚到响应失效。 */
async function loadPlan(planId: string, manual = true, ownerRunId?: string) {
  const id = planId.trim()
  if (!BUSINESS_ID_RE.test(id)) {
    planError.value = 'INVALID_ARGUMENT：planId 需为 1—96 位 ASCII 字母数字、下划线或短横线'
    return
  }
  const seq = ++planSeq
  planInflight = { seq, planId: id, runId: ownerRunId }
  if (manual) {
    planBusy.value = true
    planError.value = ''
  }
  try {
    const res = await procurementApi.getPlan(id)
    if (seq !== planSeq) return
    noteMode(res)
    if (res.data.planId !== id) {
      planError.value = `响应的 planId（${res.data.planId}）与请求（${id}）不一致，已忽略该响应`
      return
    }
    plan.value = res.data
    // 自动恢复不覆盖用户已改的输入，也不把旧编号写回本地记录。
    const current = planIdInput.value.trim()
    if (manual || !current || current === id) {
      planIdInput.value = id
      savePlan(id)
    }
  } catch (err) {
    if (seq !== planSeq) return
    planError.value = describeError(err, '采购服务')
    if (err instanceof ApiError && err.httpStatus === 404) {
      planError.value += '（未查到该方案；Run 可能尚未提交 Plan，或编号有误）'
    }
  } finally {
    if (planInflight?.seq === seq) planInflight = null
    if (manual && seq === planSeq) planBusy.value = false
  }
}

function onQueryPlan() {
  if (!planBusy.value) void loadPlan(planIdInput.value)
}

function onOpenRunPlan() {
  if (run.value?.planId && !planBusy.value) void loadPlan(run.value.planId, true, run.value.runId)
}

function onClearSession() {
  const attempt = session.attempt
  if (attempt && isUnconfirmedAttempt()) {
    // 未确认尝试的唯一恢复依据是原 runId / taskId；清除本地记录会让后续提交换号，
    // 无法再按契约 A3 恢复，因此确认前不提供清除。
    errorMsg.value = `存在未确认的启动尝试（runId=${attempt.runId}，taskId=${attempt.taskId}）：请先按原 ID 查询确认结果，或按原参数重试；确认前保留原编号`
    return
  }
  clearSession()
  // 使在途 Task / Plan / Run 查询与轮询过期：清除后旧响应不得把业务 ID 写回本地。
  taskSeq++
  planSeq++
  querySeq++
  cancelPoll()
  busy.value = false
  taskBusy.value = false
  planBusy.value = false
  followedPlanId = ''
  planInflight = null
  pendingInfo.value = null
  errorMsg.value = ''
  pollError.value = ''
  pollFailures.value = 0
  task.value = null
  plan.value = null
  planIdInput.value = ''
  taskError.value = ''
  planError.value = ''
}

let querySeq = 0
let pollTimer: number | undefined
let alive = true

async function loadTraces(runId: string, seq: number) {
  tracesLoading.value = true
  try {
    const tr = await agentApi.getTraces(runId)
    if (seq !== querySeq) return
    noteMode(tr)
    traces.value = tr.data.items
  } catch (err) {
    if (seq !== querySeq) return
    if (err instanceof ApiError && err.httpStatus === 404) {
      traces.value = []
    } else {
      throw err
    }
  } finally {
    if (seq === querySeq) tracesLoading.value = false
  }
}

async function refreshRun(runId: string) {
  cancelPoll()
  const seq = ++querySeq
  busy.value = true
  errorMsg.value = ''
  pollError.value = ''
  try {
    const res = await agentApi.getRun(runId)
    if (seq !== querySeq) return
    noteMode(res)
    if (applyRun(runId, res.data)) await loadTraces(runId, seq)
  } catch (err) {
    if (seq !== querySeq) return
    applyError(err, runId)
  } finally {
    if (seq === querySeq) busy.value = false
  }
  if (seq === querySeq) schedulePoll(runId)
}

// Run 异步执行：Running 期间按 agent 服务同款 2 秒节奏静默轮询，
// 离开 Running（等待审批 / 终态 / 待查）即停止，不产生额外启动请求。
function schedulePoll(runId: string) {
  if (!alive) return
  window.clearTimeout(pollTimer)
  if (run.value?.runId !== runId || run.value.status !== 'Running') return
  pollTimer = window.setTimeout(() => void pollRun(runId), 2000)
}

function cancelPoll() {
  window.clearTimeout(pollTimer)
}

async function pollRun(runId: string) {
  // 后台轮询不递增 querySeq：前台操作使轮询结果过期，轮询不得抢占前台请求。
  const seq = querySeq
  try {
    const res = await agentApi.getRun(runId)
    if (seq !== querySeq || busy.value || run.value?.runId !== runId) return
    noteMode(res)
    if (applyRun(runId, res.data)) await loadTraces(runId, seq)
    if (seq !== querySeq || busy.value || run.value?.runId !== runId) return
    pollFailures.value = 0
    pollError.value = ''
  } catch {
    // 轮询失败静默重试：连续失败后提示数据可能过期，保留原 runId。
    if (seq !== querySeq || busy.value) return
    pollFailures.value++
    if (pollFailures.value >= 3) {
      pollError.value = '自动轮询已连续失败 3 次，当前显示的可能是上次成功查询的结果，可点击“刷新”重试。'
    }
  }
  if (seq === querySeq) schedulePoll(runId)
}

async function onStart() {
  const taskId = taskIdInput.value.trim()
  errorMsg.value = ''
  if (!taskId || !BUSINESS_ID_RE.test(taskId)) {
    errorMsg.value = 'INVALID_ARGUMENT：taskId 需为 1—96 位 ASCII 字母数字、下划线或短横线'
    return
  }
  // 存在未确认尝试时不得换号重试：先点“按保存的 ID 恢复”用 GET 确认结果；
  // 确要重试 POST 也只能复用原 runId / taskId（契约 A3：结果未知沿用原编号原参数）。
  const attempt = session.attempt
  let runId: string
  if (attempt && isUnconfirmedAttempt()) {
    if (attempt.taskId !== taskId) {
      errorMsg.value = `存在未确认的启动尝试（runId=${attempt.runId}，taskId=${attempt.taskId}），请先点击“按保存的 ID 恢复”按原 ID 查询确认结果，再启动其他任务`
      return
    }
    runId = attempt.runId
  } else {
    runId = runIdInput.value.trim() || newRunId()
    if (!BUSINESS_ID_RE.test(runId)) {
      errorMsg.value = 'INVALID_ARGUMENT：runId 需为 1—96 位 ASCII 字母数字、下划线或短横线'
      return
    }
  }
  runIdInput.value = runId // 写回输入框：后续重试不再换号
  // 发送前先持久化原编号与原参数：响应丢失或结果待查时可按原 ID 恢复（契约 A3）。
  if (pendingInfo.value && pendingInfo.value.runId !== runId) pendingInfo.value = null
  const attemptBefore = session.attempt
  saveAttempt({ runId, taskId })
  // 本次 POST 是否为对更早未知结果的同参数重试：重试得到 503 不能证明首次未生效。
  const retryOfAttempt = !!attemptBefore && attemptBefore.runId === runId && attemptBefore.taskId === taskId
  cancelPoll()
  const seq = ++querySeq
  busy.value = true
  try {
    const res = await agentApi.startRun(runId, taskId)
    if (seq !== querySeq) return
    noteMode(res)
    if (applyRun(runId, res.data)) {
      await loadTraces(res.data.runId, seq)
      schedulePoll(res.data.runId)
    }
  } catch (err) {
    if (seq !== querySeq) return
    if (
      err instanceof ApiError
      && ((err.httpStatus === 400 && !retryOfAttempt)
        || (err.httpStatus === 409 && err.code === 'IDEMPOTENCY_CONFLICT')
        || (err.httpStatus === 503 && err.code === 'DEPENDENCY_UNAVAILABLE' && !retryOfAttempt))
    ) {
      // 仅当本次请求就是该尝试的首次发送时，400（明确拒绝）/ 503（确定未发送）才能证明
      // 该尝试未绑定成功结果；对更早未知结果的同参数重试失败，不能证明首次未生效，保留原尝试。
      // 409 IDEMPOTENCY_CONFLICT 表示该编号已绑定不同输入，无论第几次都丢弃本次尝试。
      discardAttempt()
    }
    applyError(err, runId)
  } finally {
    if (seq === querySeq) busy.value = false
  }
}

async function onRestore() {
  const ids = restoreIds()
  if (!ids) return
  runIdInput.value = ids.runId
  taskIdInput.value = ids.taskId
  await refreshRun(ids.runId)
}

// 表单提交（回车 / 提交按钮）：存在未确认尝试时只按原 ID 查询（GET），不重发 POST；
// 重试须显式点击“按原参数重试”，避免把查询误当成重发。
function onSubmit() {
  if (busy.value) return
  if (hasAttempt.value) void onRestore()
  else void onStart()
}

async function onSimulateApproval() {
  if (!run.value) return
  const seq = ++querySeq
  busy.value = true
  errorMsg.value = ''
  try {
    const res = await simulateApproval(run.value.runId)
    if (seq !== querySeq) return
    noteMode(res)
    run.value = res.data
    await loadTraces(res.data.runId, seq)
    if (seq !== querySeq) return
    // 模拟审批仅用于 mock 演示：若已加载该方案，按原 planId 重新查询以同步状态。
    if (run.value.planId && plan.value?.planId === run.value.planId) void loadPlan(run.value.planId, false, run.value.runId)
  } catch (err) {
    if (seq !== querySeq) return
    applyError(err)
  } finally {
    if (seq === querySeq) busy.value = false
  }
}

const kvItems = computed(() => {
  const r = run.value
  if (!r) return []
  const entries: Array<[string, string | undefined]> = [
    ['runId', r.runId],
    ['taskId', r.taskId],
    ['planId', r.planId],
    ['approvalId', r.approvalId],
    ['permitId', r.permitId],
    ['requestId', r.requestId],
    ['executionId', r.executionId],
    ['operationId', r.operationId],
    ['reason', r.reason],
    ['createdAt', r.createdAt],
    ['updatedAt', r.updatedAt],
  ]
  return entries
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => ({ k, v: v as string }))
})

const taskKvItems = computed(() => {
  const t = task.value
  if (!t) return []
  return [
    { k: 'taskId', v: t.taskId },
    { k: 'grantId', v: t.grantId },
    { k: 'productId', v: t.productId },
    { k: 'quantity', v: `${t.quantity} 件` },
    { k: 'budgetLimit', v: money(t.budgetLimit) },
    { k: 'maxDeliveryDays', v: `${t.maxDeliveryDays} 天` },
    { k: 'minWarrantyMonths', v: `${t.minWarrantyMonths} 个月` },
    { k: 'preference', v: t.preference },
    { k: 'createdAt', v: t.createdAt },
  ]
})

const planKvItems = computed(() => {
  const p = plan.value
  if (!p) return []
  const s = p.planSnapshot
  const items = [
    { k: 'planId', v: p.planId },
    { k: 'status', v: p.status },
    { k: 'taskId', v: s.taskId },
    { k: 'grantId', v: s.grantId },
    { k: 'quoteId', v: s.quoteId },
    { k: 'quoteVersion', v: s.quoteVersion },
    { k: 'supplierId', v: s.supplierId },
    { k: 'productId', v: s.productId },
    { k: 'quantity', v: `${s.quantity} 件` },
    { k: 'unitPrice', v: money(s.unitPrice) },
    { k: 'amount', v: money(s.amount) },
    { k: 'deliveryDays', v: `${s.deliveryDays} 天` },
    { k: 'warrantyMonths', v: `${s.warrantyMonths} 个月` },
    { k: 'planHash', v: p.planHash },
    { k: 'createdAt', v: p.createdAt },
  ]
  if (p.approvalId) items.push({ k: 'approvalId', v: p.approvalId })
  if (p.permitId) items.push({ k: 'permitId', v: p.permitId })
  if (p.operationId) items.push({ k: 'operationId', v: p.operationId })
  return items
})

const budgetPreview = computed(() => {
  const value = Number(taskForm.budgetLimit)
  return Number.isFinite(value) && value > 0 ? money(value) : '预算需为不小于 1 的整数（分）'
})

const savedIds = computed(() => session.attempt ?? session.confirmed)
const savedTag = computed(() => (isUnconfirmedAttempt() ? '（启动尝试，未确认）' : ''))
// 存在未确认尝试时：主按钮为“按原参数重试”（重发 POST），恢复按钮突出为主操作（仅 GET）
const hasAttempt = computed(() => isUnconfirmedAttempt())

onMounted(() => {
  alive = true
  const ids = restoreIds()
  if (session.taskId) {
    taskForm.taskId = session.taskId
    // 有已保存的 Run 时以 Run 的 taskId 为准填表单，避免覆盖正在恢复的运行。
    if (!ids) taskIdInput.value = session.taskId
    void loadTask(session.taskId, false)
  }
  if (ids) {
    runIdInput.value = ids.runId
    taskIdInput.value = ids.taskId
    void refreshRun(ids.runId)
  }
  // 202 待查后刷新：待查横幅随页面丢失，但原操作号已随未确认尝试保存，恢复展示并继续按原 ID 查询。
  if (session.attempt && session.attemptOperationId) {
    pendingInfo.value = { runId: session.attempt.runId, operationId: session.attemptOperationId }
  }
  if (session.planId) {
    planIdInput.value = session.planId
    void loadPlan(session.planId, false)
  }
})

onUnmounted(() => {
  alive = false
  querySeq++ // 使在途响应过期，离页后不再更新页面
  window.clearTimeout(pollTimer)
})
</script>

<template>
  <section class="stack">
    <header class="page-head">
      <div>
        <h1>采购主管 · Task / AI Run / Plan</h1>
        <p class="sub">创建或查询 Task，启动或恢复 AI Run，查看待审批方案。刷新后按保存的 taskId、runId、planId 恢复查询；结果待查时沿用原 ID，不重复启动。</p>
      </div>
      <StatusBadge v-if="run" :status="run.status" />
    </header>

    <div class="card">
      <div class="card-head">
        <h2>1. 创建 / 查询 Task</h2>
        <span class="mock-tag">默认值来自共享 fixture</span>
      </div>
      <form class="form-grid" @submit.prevent="onCreateTask">
        <label class="field">
          <span>taskId（必填）</span>
          <input v-model="taskForm.taskId" name="taskId" autocomplete="off" />
        </label>
        <label class="field">
          <span>grantId（必填）</span>
          <input v-model="taskForm.grantId" name="grantId" autocomplete="off" />
        </label>
        <label class="field">
          <span>productId（必填）</span>
          <input v-model="taskForm.productId" name="productId" autocomplete="off" />
        </label>
        <label class="field">
          <span>quantity（件，≥1）</span>
          <input v-model.number="taskForm.quantity" name="quantity" type="number" min="1" step="1" />
        </label>
        <label class="field">
          <span>budgetLimit（分，≥1）</span>
          <input v-model.number="taskForm.budgetLimit" name="budgetLimit" type="number" min="1" step="1" />
        </label>
        <label class="field">
          <span>maxDeliveryDays（天）</span>
          <input v-model.number="taskForm.maxDeliveryDays" name="maxDeliveryDays" type="number" min="0" step="1" />
        </label>
        <label class="field">
          <span>minWarrantyMonths（月）</span>
          <input v-model.number="taskForm.minWarrantyMonths" name="minWarrantyMonths" type="number" min="0" step="1" />
        </label>
        <label class="field">
          <span>preference（固定）</span>
          <input :value="taskForm.preference" name="preference" readonly aria-readonly="true" />
        </label>
        <label class="field wide">
          <span>requirementText（1—4000 字符）</span>
          <textarea v-model="taskForm.requirementText" name="requirementText" rows="2"></textarea>
        </label>
        <div class="form-actions">
          <button type="submit" class="btn btn-primary" :disabled="taskBusy">创建 Task</button>
          <button type="button" class="btn" :disabled="taskBusy" @click="onQueryTask">按 taskId 查询已有任务</button>
        </div>
      </form>
      <p class="hint">
        金额单位为分，当前预算上限 <span class="mono">{{ budgetPreview }}</span>。创建或查询成功后，taskId 自动带入下方 Run 表单；同 taskId 不同输入会返回 IDEMPOTENCY_CONFLICT。
      </p>
      <p v-if="taskError" class="banner banner-error" role="alert">{{ taskError }}</p>
      <div v-if="taskBusy && !task" class="skeleton-stack section-block" aria-busy="true" aria-label="任务加载中">
        <div class="skeleton"></div>
      </div>
      <div v-else-if="task" class="section-block">
        <div class="section-head">
          <h3>任务信息</h3>
          <span class="hint-inline">schemaVersion {{ task.schemaVersion }}</span>
        </div>
        <dl class="kv">
          <div v-for="item in taskKvItems" :key="item.k">
            <dt>{{ item.k }}</dt>
            <dd>{{ item.v }}</dd>
          </div>
        </dl>
        <p class="requirement">需求：{{ task.requirementText }}</p>
      </div>
      <p v-else class="empty-note">尚未创建或查询 Task。填写默认值后点“创建 Task”，或输入已有 taskId 查询。</p>
    </div>

    <div class="card">
      <h2>2. 启动 / 恢复 Run</h2>
      <form class="form-row" @submit.prevent="onSubmit">
        <label class="field">
          <span>taskId（必填）</span>
          <input v-model="taskIdInput" name="runTaskId" placeholder="如 demo01_task" autocomplete="off" />
        </label>
        <label class="field">
          <span>runId（留空自动生成）</span>
          <input v-model="runIdInput" name="runId" placeholder="如 demo01_run" autocomplete="off" />
        </label>
        <template v-if="hasAttempt">
          <button type="submit" class="btn btn-primary" :disabled="busy || !savedIds">按保存的 ID 恢复</button>
          <button type="button" class="btn" :disabled="busy" @click="onStart">按原参数重试</button>
        </template>
        <template v-else>
          <button type="submit" class="btn btn-primary" :disabled="busy">启动 Run</button>
          <button type="button" class="btn" :disabled="busy || !savedIds" @click="onRestore">按保存的 ID 恢复</button>
        </template>
      </form>
      <p v-if="savedIds || session.taskId || session.planId" class="hint">
        <template v-if="savedIds">已保存{{ savedTag }}：<span class="mono">runId={{ savedIds.runId }}</span>，<span class="mono">taskId={{ savedIds.taskId }}</span>。</template>
        <template v-if="session.taskId">最近 Task：<span class="mono">{{ session.taskId }}</span>。</template>
        <template v-if="session.planId">最近 Plan：<span class="mono">{{ session.planId }}</span>。</template>
        <button type="button" class="btn-link" :disabled="hasAttempt" @click="onClearSession">清除保存的 ID</button>
        <span v-if="hasAttempt" class="hint-inline">结果待查时保留原编号，确认后再清除</span>
      </p>
      <p v-else class="hint">尚无保存的 ID。创建 Task、启动 Run 或查询方案成功后会记录原 ID，页面刷新后按原 ID 恢复。</p>
    </div>

    <p v-if="!USE_MOCK && lastMetaMode === 'mock'" class="hint">
      后端响应 meta.mode=mock：AI 服务当前运行在 mock 模式，显示的不是真实链上结果。
    </p>

    <p v-if="errorMsg" class="banner banner-error" role="alert">
      <span>{{ errorMsg }}</span>
      <span v-if="errorMsg.includes('INVALID_ARGUMENT')">请修正输入后重试。</span>
      <span v-else-if="errorMsg.includes('DEPENDENCY_UNAVAILABLE') || errorMsg.includes('NETWORK_ERROR')">可稍后按原 ID 重试，不产生新编号。</span>
    </p>

    <p v-if="pollError" class="banner banner-error" role="alert">
      <span>{{ pollError }}</span>
    </p>

    <div v-if="pendingInfo" class="banner banner-pending" role="status">
      <span>结果待查：请求已提交或可能已提交，请按原 runId 查询，不要重新启动。runId：<span class="pending-op">{{ pendingInfo.runId }}</span>，operationId：<span class="pending-op">{{ pendingInfo.operationId }}</span></span>
      <span class="spacer"></span>
      <button type="button" class="btn" :disabled="busy" @click="refreshRun(pendingInfo.runId)">按原 ID 查询</button>
    </div>

    <div v-if="run" class="card">
      <div class="card-head">
        <h2>Run 状态</h2>
        <div class="actions">
          <StatusBadge :status="run.status" />
          <button v-if="run.planId" type="button" class="btn" :disabled="planBusy" @click="onOpenRunPlan">查看方案</button>
          <button type="button" class="btn" :disabled="busy" @click="refreshRun(run.runId)">刷新</button>
          <button
            v-if="USE_MOCK && run.status === 'WaitingApproval'"
            type="button"
            class="btn"
            :disabled="busy"
            @click="onSimulateApproval"
          >
            模拟审批通过（mock）
          </button>
        </div>
      </div>
      <dl class="kv">
        <div v-for="item in kvItems" :key="item.k">
          <dt>{{ item.k }}</dt>
          <dd>{{ item.v }}</dd>
        </div>
        <div v-if="run.error">
          <dt>error</dt>
          <dd class="plain">{{ run.error.code }}：{{ run.error.message }}</dd>
        </div>
      </dl>
      <p v-if="run.unmetConstraints && run.unmetConstraints.length" class="hint">
        未满足约束：<span class="mono">{{ run.unmetConstraints.join('、') }}</span>
      </p>
    </div>
    <div v-else-if="!busy && !errorMsg" class="card">
      <h2>Run 状态</h2>
      <p class="empty-note">尚未启动 Run。先在上方创建或查询 Task，再输入 taskId 点击“启动 Run”。</p>
    </div>
    <div v-else-if="busy && !run" class="card" aria-busy="true" aria-label="加载中">
      <h2>Run 状态</h2>
      <div class="skeleton-stack" style="margin-top: 12px">
        <div class="skeleton"></div>
      </div>
    </div>

    <RunTraces v-if="run" :run-id="run.runId" :items="traces" :loading="tracesLoading" />

    <div class="card">
      <div class="card-head">
        <h2>3. 查看 Plan（方案）</h2>
        <button v-if="run && run.planId" type="button" class="btn" :disabled="planBusy" @click="onOpenRunPlan">
          查看当前 Run 的方案
        </button>
      </div>
      <form class="form-row" @submit.prevent="onQueryPlan">
        <label class="field">
          <span>planId（必填）</span>
          <input v-model="planIdInput" name="planId" autocomplete="off" placeholder="Run 等待审批后返回的 planId" />
        </label>
        <button type="submit" class="btn btn-primary" :disabled="planBusy">查询方案</button>
      </form>
      <p v-if="run && run.planId" class="hint">
        当前 Run 返回 <span class="mono">planId={{ run.planId }}</span>，状态 <span class="mono">{{ run.status }}</span>。方案查询只读：不审批、不发证、不消费。
      </p>
      <p v-else class="hint">Run 进入 WaitingApproval 并返回 planId 后可点上方按钮查看；也支持手工输入已知 planId。</p>
      <p v-if="planError" class="banner banner-error" role="alert">{{ planError }}</p>
      <div v-if="planBusy && !plan" class="skeleton-stack section-block" aria-busy="true" aria-label="方案加载中">
        <div class="skeleton"></div>
      </div>
      <div v-else-if="plan" class="section-block">
        <div class="plan-summary">
          <span class="plan-amount">{{ money(plan.planSnapshot.amount) }}</span>
          <span class="badge" :class="plan.status === 'Approved' ? 'tone-completed' : 'tone-waiting'">{{ plan.status }}</span>
          <span class="hint-inline">
            选中报价 {{ plan.planSnapshot.quoteId }} @ {{ plan.planSnapshot.quoteVersion }} · {{ plan.planSnapshot.supplierId }}
          </span>
        </div>
        <dl class="kv">
          <div v-for="item in planKvItems" :key="item.k">
            <dt>{{ item.k }}</dt>
            <dd>{{ item.v }}</dd>
          </div>
        </dl>
        <p class="requirement">说明：{{ plan.rationale }}</p>
        <div class="chip-row">
          <span v-for="ref in plan.quoteRefs" :key="`${ref.quoteId}@${ref.quoteVersion}`" class="chip">{{ ref.quoteId }}@{{ ref.quoteVersion }}</span>
        </div>
        <p class="hint">
          quoteRefs 为本次比较的报价版本（{{ plan.quoteRefs.length }} 条）。mock 方案不代表链上审批或发证结果。
        </p>
      </div>
      <p v-else class="empty-note">尚未查询方案。方案状态、选中报价与金额会显示在这里。</p>
    </div>
  </section>
</template>

