<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue'
import { useRoute } from 'vue-router'
import { agentApi } from '../api/client'
import { AGENT_IDENTITY, USE_MOCK } from '../api/config'
import { procurementApi } from '../api/procurement'
import {
  ApiError, BUSINESS_ID_RE,
  type ApiSuccess, type Approval, type Execution, type Grant, type GrantInput, type Operation, type Order, type Permit, type Plan, type Run, type Task, type TaskInput, type Trace,
} from '../api/types'
import RunTraces from '../components/RunTraces.vue'
import StatusBadge from '../components/StatusBadge.vue'
import {
  clearPendingWrite, clearSession, confirmRun, discardAttempt, isUnconfirmedAttempt, recordAttemptOperation,
  restoreIds, saveApproval, saveAttempt, saveExecution, saveGrant, saveOrder, savePlan, saveTask, session,
  setPendingWrite, updatePendingWrite, type PendingWrite, type PendingWriteKind,
} from '../stores/session'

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

const route = useRoute()
const steps = [
  ['request', '采购需求'], ['grant', '采购授权'], ['compare', '智能比价'],
  ['review', '审批与签发'], ['orders', '订单跟踪'],
]
const step = ref(steps.find(([id]) => id === route.query.step)?.[0] ?? 'request')
const taskForm = reactive<TaskInput>({ ...DEFAULT_TASK })
if (!USE_MOCK && !session.taskId) {
  const suffix = crypto.randomUUID()
  taskForm.taskId = 'task_' + suffix
  taskForm.grantId = 'grant_' + suffix
}
const budgetYuan = ref((taskForm.budgetLimit / 100).toFixed(2))
const productName = computed({
  get: () => !USE_MOCK && taskForm.productId === 'keyboard' ? '键盘' : taskForm.productId,
  set: (value: string) => { taskForm.productId = value.trim() === '键盘' ? 'keyboard' : value },
})
function parseBudget() {
  if (USE_MOCK) return taskForm.budgetLimit
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(budgetYuan.value.trim())
  if (!match) return NaN
  return Number(match[1] + (match[2] || '').padEnd(2, '0'))
}
const task = ref<Task | null>(null)
const taskBusy = ref(false)
const taskError = ref('')
const planIdInput = ref('')
const plan = ref<Plan | null>(null)
const planBusy = ref(false)
const planError = ref('')

// Grant：grantId 与预算沿用当前 Task；agentIdentity 只取本地 canonicalIdentity 配置。
const grantIdInput = ref('')
const allowedSuppliersInput = ref('supplier_01')
const grant = ref<Grant | null>(null)
const grantBusy = ref(false)
const grantError = ref('')
const grantTx = ref<TxView | null>(null)

// 人工审批与显式发证：两个独立动作、独立请求与独立结果，审批成功绝不触发发证。
const approvalIdInput = ref('')
const approval = ref<Approval | null>(null)
const approvalBusy = ref(false)
const approvalError = ref('')
const approvalTx = ref<TxView | null>(null)
const permit = ref<Permit | null>(null)
const permitBusy = ref(false)
const permitError = ref('')
const permitTx = ref<TxView | null>(null)
// Grant / Permit 撤销：按钮只绑定当前已加载对象；确认框展示完整目标编号，取消不发请求。
const grantRevokeError = ref('')
const grantRevokeTx = ref<TxView | null>(null)
const grantRevokeConfirm = ref<{ grantId: string } | null>(null)
const permitRevokeError = ref('')
const permitRevokeTx = ref<TxView | null>(null)
const permitRevokeConfirm = ref<{ permitId: string } | null>(null)
// 撤销 INVALID 人工重试前的再次确认：目标取自待查记录，不取查询输入框。
const revokeRetryConfirm = ref<{ kind: 'grant_revoke' | 'permit_revoke'; key: string } | null>(null)
const writeBusy = ref(false)
const writeNotice = ref('')

// 执行与订单查询：只读 GET，主管有权读取所属任务关联。
const executionIdInput = ref('')
const execution = ref<Execution | null>(null)
const executionBusy = ref(false)
const executionError = ref('')
const orderIdInput = ref('')
const order = ref<Order | null>(null)
const orderBusy = ref(false)
const orderError = ref('')

type TxView = {
  mock: boolean
  status: string
  txId?: string
  validationCode?: string
  replayed?: boolean
  mode?: string
}

const taskIdInput = ref('')
const runIdInput = ref('')
const run = ref<Run | null>(null)
const traces = ref<Trace[]>([])
const busy = ref(false)
const tracesLoading = ref(false)
const errorMsg = ref('')
// 待查横幅的唯一状态来源：未确认尝试上的原 operationId（202 / COMMIT_TIMEOUT 时记录）。
// 尝试被确认或明确丢弃后横幅自动消失，避免横幅与持久化记录各自维护出现矛盾提示。
const pendingInfo = computed(() =>
  session.attempt?.operationId
    ? { runId: session.attempt.runId, operationId: session.attempt.operationId }
    : null,
)
const pollError = ref('')
const lastMetaMode = ref<'' | 'mock' | 'real'>('')
const pollFailures = ref(0)

// Task / Plan 请求序号：后发请求使在途响应过期，避免慢速自动恢复覆盖用户的新查询，
// 也避免清除保存的 ID 后旧响应把 ID 写回本地。
let taskSeq = 0
let planSeq = 0
let grantSeq = 0
let approvalSeq = 0
let permitSeq = 0
let executionSeq = 0
let orderSeq = 0
let followedPlanId = ''
let followedExecutionId = ''
let planInflight: { seq: number; planId: string; runId?: string } | null = null

function newRunId() {
  return `run_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`
}

function newApprovalId() {
  return `appr_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`
}

function txFromSuccess(res: ApiSuccess<unknown>): TxView {
  const mode = res.meta?.mode
  if (res.transaction) {
    return {
      mock: mode === 'mock',
      status: res.transaction.status,
      txId: res.transaction.txId,
      validationCode: res.transaction.validationCode,
      replayed: res.replayed,
      mode,
    }
  }
  return {
    mock: USE_MOCK || mode === 'mock',
    status: mode === 'mock' || USE_MOCK ? 'MOCK_LOCAL' : 'NO_TRANSACTION',
    txId: res.replayed ? res.originalTxId : undefined,
    replayed: res.replayed,
    mode,
  }
}

function txFromError(err: ApiError): TxView {
  return {
    mock: USE_MOCK && !err.transaction?.status,
    status: err.transaction?.status ?? 'UNKNOWN',
    txId: err.transaction?.txId,
    validationCode: err.transaction?.validationCode,
  }
}

/** 待查/未确认时交易栏只显示 UNKNOWN，不把原始响应中未核实的 VALID/验证码展示为已确认。 */
function pendingTxFromError(err: ApiError): TxView {
  return {
    mock: USE_MOCK && !err.transaction?.status,
    status: 'UNKNOWN',
    txId: err.transaction?.txId,
  }
}

function followRunExecution(next?: string) {
  const id = next ?? ''
  if (id === followedExecutionId) return
  const prev = followedExecutionId
  followedExecutionId = id
  if (!id) return
  if (!executionIdInput.value || executionIdInput.value === prev) executionIdInput.value = id
  saveExecution(id)
  if (execution.value && execution.value.executionId !== id) {
    execution.value = null
    executionError.value = ''
  }
  if (order.value && execution.value === null) {
    order.value = null
    orderError.value = ''
    if (orderIdInput.value) orderIdInput.value = ''
  }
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
  followRunExecution(data.executionId)
  // 成功取到该 Run（runId+taskId 匹配）即确认：清除未确认尝试（连同原操作号），
  // 待查横幅随尝试一起消失，不依赖临时横幅状态。
  confirmRun(runId, data.taskId)
  return true
}

function applyError(err: unknown, runId?: string) {
  if (err instanceof ApiError) {
    errorMsg.value = `${err.code}（HTTP ${err.httpStatus}）：${err.message}`
    if (err.pending && runId) {
      // 结果待查：原 operationId 记在本次未确认尝试上（横幅据此展示），只能按该 ID 查询。
      // 同一待查操作应返回同一 operationId；不一致时保留首次记录并提示，不换号追溯。
      const consistent = recordAttemptOperation(runId, err.operationId ?? err.recovery?.operationId)
      if (!consistent) {
        errorMsg.value += '；服务对同一待查操作返回了不同的 operationId，已保留首次记录的原操作号，请按原 ID 查询确认'
      }
    }
    // 404 只表示“当前查询未查到”，不能证明启动未生效（可能尚未持久化或尚未生效），
    // 因此不清除未确认尝试：可稍后继续按原 ID 查询或按原参数重试。
  } else {
    errorMsg.value = '请求失败：未知错误'
  }
}

function money(fen: number) {
  return (fen / 100).toLocaleString('zh-CN', { style: 'currency', currency: 'CNY' })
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
  const budgetLimit = parseBudget()
  const maxDeliveryDays = Number(taskForm.maxDeliveryDays)
  const minWarrantyMonths = Number(taskForm.minWarrantyMonths)
  if (!BUSINESS_ID_RE.test(taskId)) return taskInputError('taskId 需为 1—96 位 ASCII 字母数字、下划线或短横线')
  if (!BUSINESS_ID_RE.test(grantId)) return taskInputError('grantId 需为 1—96 位 ASCII 字母数字、下划线或短横线')
  if (!BUSINESS_ID_RE.test(productId)) return taskInputError('productId 需为 1—96 位 ASCII 字母数字、下划线或短横线')
  const textLength = Array.from(requirementText).length
  if (textLength < 1 || textLength > 4000) return taskInputError('requirementText 需为 1—4000 字符且非全空白')
  if (!Number.isSafeInteger(quantity) || quantity < 1) return taskInputError('quantity 需为不小于 1 的整数')
  if (!Number.isSafeInteger(budgetLimit) || budgetLimit < 1) return taskInputError('预算至少为 0.01 元，最多两位小数')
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
  const previousTaskId = task.value?.taskId
  task.value = data
  taskError.value = ''
  if (manual) {
    if (!USE_MOCK) {
      Object.assign(taskForm, data)
      budgetYuan.value = (data.budgetLimit / 100).toFixed(2)
    }
    taskForm.taskId = taskId
    taskIdInput.value = taskId
    grantIdInput.value = data.grantId
    saveTask(taskId)
  } else if (!grantIdInput.value) {
    grantIdInput.value = data.grantId
  }
  if (previousTaskId && previousTaskId !== data.taskId) {
    grant.value = null
    grantError.value = ''
    grantTx.value = null
    grantRevokeError.value = ''
    grantRevokeTx.value = null
    grantRevokeConfirm.value = null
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
    if (res.data.approvalId) approvalIdInput.value = res.data.approvalId
    else if (!approvalIdInput.value) approvalIdInput.value = newApprovalId()
    if (res.data.approvalId && res.data.permitId && permit.value?.permitId !== res.data.permitId) {
      void loadPermitByApproval(res.data.approvalId, false)
    }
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

const pendingWrite = computed(() => session.write)
const hasPendingWrite = computed(() => !!session.write)
const permitQueryBlocked = computed(() => {
  const w = session.write
  if (!w) return false
  if (w.kind === 'permit_revoke') return true
  if (w.kind !== 'permit') return false
  return w.key === (approval.value?.approvalId || approvalIdInput.value.trim())
})

function isPermitPending(approvalId: string) {
  const w = session.write
  return !!w && w.kind === 'permit' && w.key === approvalId
}

function isGrantRevokePending(grantId: string) {
  const w = session.write
  return !!w && w.kind === 'grant_revoke' && w.key === grantId
}

function isPermitRevokePending() {
  return session.write?.kind === 'permit_revoke'
}

type WriteKind = PendingWriteKind

function isRevokeKind(kind: WriteKind): kind is 'grant_revoke' | 'permit_revoke' {
  return kind === 'grant_revoke' || kind === 'permit_revoke'
}

/** 人工重试资格：创建/审批/发证在回读完成后即可；撤销必须在本页回读到原对象仍为 Active（正向 true）。 */
function canRetryWrite(w: PendingWrite | null | undefined): boolean {
  if (!w || w.status !== 'invalid' || w.readbackOk !== true) return false
  if (isRevokeKind(w.kind)) return w.retryAllowed === true
  return w.retryAllowed !== false
}

/** 撤销 INVALID 人工重试资格：必须是同一条待查记录、已完成回读且对象仍为 Active（retryAllowed 为 true）。 */
function canRetryRevoke(kind: 'grant_revoke' | 'permit_revoke', key: string): boolean {
  const w = session.write
  return !!w && w.kind === kind && w.key === key && canRetryWrite(w)
}

function writeErrorOf(kind: WriteKind) {
  if (kind === 'grant') return grantError.value
  if (kind === 'approval') return approvalError.value
  if (kind === 'permit') return permitError.value
  if (kind === 'grant_revoke') return grantRevokeError.value
  return permitRevokeError.value
}

function setWriteError(kind: WriteKind, message: string) {
  if (kind === 'grant') grantError.value = message
  else if (kind === 'approval') approvalError.value = message
  else if (kind === 'permit') permitError.value = message
  else if (kind === 'grant_revoke') grantRevokeError.value = message
  else permitRevokeError.value = message
}

function setWriteTx(kind: WriteKind, tx: TxView) {
  if (kind === 'grant') grantTx.value = tx
  else if (kind === 'approval') approvalTx.value = tx
  else if (kind === 'permit') permitTx.value = tx
  else if (kind === 'grant_revoke') grantRevokeTx.value = tx
  else permitRevokeTx.value = tx
}

function resourceTypeOf(kind: WriteKind) {
  if (kind === 'grant' || kind === 'grant_revoke') return 'Grant'
  if (kind === 'approval') return 'Approval'
  return 'Permit'
}

function writeKindLabel(kind: string) {
  if (kind === 'grant') return '创建 Grant'
  if (kind === 'approval') return '人工审批'
  if (kind === 'permit') return '显式发证'
  if (kind === 'grant_revoke') return '撤销 Grant'
  return '撤销 Permit'
}

/** 读取 Grant 输入：grantId 与预算沿用当前 Task；agentIdentity 只取本地 canonicalIdentity 配置。 */
function readGrantInput(): GrantInput | null {
  const t = task.value
  if (!t) {
    grantError.value = '请先创建或查询 Task，Grant 的 grantId、taskId 与预算必须沿用该 Task'
    return null
  }
  if (!AGENT_IDENTITY) {
    grantError.value = '未配置 VITE_AGENT_IDENTITY（1 号提供的 agent canonicalIdentity），不能猜证书身份'
    return null
  }
  const suppliers = allowedSuppliersInput.value.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean)
  if (suppliers.length < 1 || suppliers.length > 20 || suppliers.some((id) => !BUSINESS_ID_RE.test(id))
    || new Set(suppliers).size !== suppliers.length) {
    grantError.value = 'INVALID_ARGUMENT：allowedSuppliers 需为 1—20 个不重复业务 ID（逗号分隔）'
    return null
  }
  grantError.value = ''
  return {
    grantId: t.grantId,
    taskId: t.taskId,
    agentIdentity: AGENT_IDENTITY,
    allowedSuppliers: suppliers,
    allowedActions: ['CREATE_ORDER'],
    budgetLimit: t.budgetLimit,
    policyVersion: 'v1',
  }
}

async function loadGrant(grantId: string, manual = true) {
  const id = grantId.trim()
  if (!BUSINESS_ID_RE.test(id)) {
    grantError.value = 'INVALID_ARGUMENT：grantId 需为 1—96 位 ASCII 字母数字、下划线或短横线'
    return
  }
  const seq = ++grantSeq
  if (isGrantRevokePending(id)) {
    if (manual) grantError.value = '该 Grant 的撤销结果待查：请先查询原 Operation 并回读，待查期间不展示普通查询结果'
    return
  }
  if (manual) {
    grantBusy.value = true
    grantError.value = ''
  }
  try {
    const res = await procurementApi.getGrant(id)
    if (seq !== grantSeq || isGrantRevokePending(id)) return
    noteMode(res)
    if (res.data.grantId !== id) {
      grantError.value = `响应的 grantId（${res.data.grantId}）与请求（${id}）不一致，已忽略该响应`
      return
    }
    grant.value = res.data
    grantTx.value = null
    grantError.value = ''
    grantRevokeError.value = ''
    grantRevokeTx.value = null
    grantRevokeConfirm.value = null
    if (manual) {
      grantIdInput.value = id
      saveGrant(id)
    }
  } catch (err) {
    if (seq !== grantSeq) return
    grantError.value = describeError(err, '采购服务')
    if (manual && err instanceof ApiError && err.httpStatus === 404) {
      grantError.value += '（未查到该 Grant；可先创建，或确认编号与所属主管）'
    }
  } finally {
    if (manual && seq === grantSeq) grantBusy.value = false
  }
}

function onQueryGrant() {
  if (!grantBusy.value && !writeBusy.value) void loadGrant(grantIdInput.value, true)
}

async function onCreateGrant() {
  if (writeBusy.value) return
  const input = readGrantInput()
  if (!input) return
  await sendWrite('grant', input.grantId, input as unknown as Record<string, unknown>, false)
}

function readApprovalId(): string | null {
  const id = (approvalIdInput.value.trim() || approval.value?.approvalId || '').trim()
  if (!BUSINESS_ID_RE.test(id)) {
    approvalError.value = 'INVALID_ARGUMENT：approvalId 需为 1—96 位 ASCII 字母数字、下划线或短横线'
    return null
  }
  return id
}

async function loadApproval(approvalId: string, manual = true) {
  const id = approvalId.trim()
  if (!BUSINESS_ID_RE.test(id)) {
    approvalError.value = 'INVALID_ARGUMENT：approvalId 需为 1—96 位 ASCII 字母数字、下划线或短横线'
    return
  }
  const seq = ++approvalSeq
  if (manual) {
    approvalBusy.value = true
    approvalError.value = ''
  }
  try {
    const res = await procurementApi.getApproval(id)
    if (seq !== approvalSeq) return
    noteMode(res)
    if (res.data.approvalId !== id) {
      approvalError.value = `响应的 approvalId（${res.data.approvalId}）与请求（${id}）不一致，已忽略该响应`
      return
    }
    approval.value = res.data
    approvalTx.value = null
    approvalError.value = ''
    approvalIdInput.value = id
    saveApproval(id)
  } catch (err) {
    if (seq !== approvalSeq) return
    approvalError.value = describeError(err, '采购服务')
    if (manual && err instanceof ApiError && err.httpStatus === 404) {
      approvalError.value += '（未查到该审批；尚未审批或编号有误）'
    }
  } finally {
    if (manual && seq === approvalSeq) approvalBusy.value = false
  }
}

function onQueryApproval() {
  if (!approvalBusy.value && !writeBusy.value) {
    const id = readApprovalId()
    if (id) void loadApproval(id, true)
  }
}

async function onCreateApproval() {
  if (writeBusy.value) return
  if (!plan.value) {
    approvalError.value = '请先查询方案（planId），审批只使用服务端存储的方案快照'
    return
  }
  let approvalId = approvalIdInput.value.trim()
  if (!approvalId) {
    approvalId = newApprovalId()
    approvalIdInput.value = approvalId
  }
  if (!BUSINESS_ID_RE.test(approvalId)) {
    approvalError.value = 'INVALID_ARGUMENT：approvalId 需为 1—96 位 ASCII 字母数字、下划线或短横线'
    return
  }
  // 审批与发证严格分离：此处只提交 POST /approvals，不调用发证接口。
  await sendWrite('approval', approvalId, { approvalId, planId: plan.value.planId }, false)
}

async function loadPermitByApproval(approvalId: string, manual = true) {
  const id = approvalId.trim()
  if (!BUSINESS_ID_RE.test(id)) {
    permitError.value = 'INVALID_ARGUMENT：approvalId 需为 1—96 位 ASCII 字母数字、下划线或短横线'
    return
  }
  // 同一审批存在发证待查时，由待查路径独占 Permit 结果；普通查询不得绕过 Operation 资源核对展示凭证。
  if (isPermitPending(id)) {
    if (manual) permitError.value = '该审批的发证结果待查：请先查询原 Operation 并回读，待查期间不单独展示 Permit 结果'
    return
  }
  // 凭证撤销待查期间同理：只允许通过原 Operation 核对后回读，普通查询不得提前展示或覆盖状态。
  if (isPermitRevokePending()) {
    if (manual) permitError.value = '存在凭证撤销待查：请先查询原 Operation 并回读，待查期间不展示普通凭证查询结果'
    return
  }
  const seq = ++permitSeq
  if (manual) {
    permitBusy.value = true
    permitError.value = ''
  }
  try {
    const res = await procurementApi.getPermitByApproval(id)
    if (seq !== permitSeq || isPermitPending(id) || isPermitRevokePending()) return
    noteMode(res)
    if (res.data.approvalId !== id) {
      permitError.value = `响应的 approvalId（${res.data.approvalId}）与请求（${id}）不一致，已忽略该响应`
      return
    }
    permit.value = res.data
    permitTx.value = null
    permitError.value = ''
    permitRevokeError.value = ''
    permitRevokeTx.value = null
    permitRevokeConfirm.value = null
  } catch (err) {
    if (seq !== permitSeq || isPermitPending(id) || isPermitRevokePending()) return
    permitError.value = describeError(err, '采购服务')
    if (manual && err instanceof ApiError && err.httpStatus === 404) {
      permitError.value += '（尚未发证或未查到该凭证；GET 不会隐式发证）'
    }
  } finally {
    // 自动凭证查询（Plan 刷新触发）可能晚于手动查询启动并递增 permitSeq：
    // 最新一次查询结束时必须清除忙碌状态，否则手动查询被取代后按钮会一直禁用。
    if (seq === permitSeq) permitBusy.value = false
  }
}

function onQueryPermit() {
  if (permitBusy.value || writeBusy.value) return
  const id = (approval.value?.approvalId || approvalIdInput.value.trim()).trim()
  if (!id) {
    permitError.value = '请先填写 approvalId 或查询审批'
    return
  }
  void loadPermitByApproval(id, true)
}

async function onIssuePermit() {
  if (writeBusy.value) return
  const approvalId = approval.value?.approvalId
  if (!approvalId) {
    permitError.value = '请先完成或查询人工审批（Approval），再由主管显式发证'
    return
  }
  // 显式发证：只有点击本按钮才 POST /approvals/:approvalId/permit。
  await sendWrite('permit', approvalId, {}, false)
}

function onAskRevokeGrant() {
  const g = grant.value
  if (!g || g.status !== 'Active') {
    grantRevokeError.value = '仅 Active Grant 可撤销；请先加载可撤销的授权'
    return
  }
  if (writeBusy.value || hasPendingWrite.value) return
  grantRevokeError.value = ''
  grantRevokeConfirm.value = { grantId: g.grantId }
}

function onCancelRevokeGrant() {
  if (writeBusy.value) return
  grantRevokeConfirm.value = null
}

async function onConfirmRevokeGrant() {
  const c = grantRevokeConfirm.value
  const g = grant.value
  if (!c || !g || g.grantId !== c.grantId || g.status !== 'Active') {
    grantRevokeError.value = '目标 Grant 已变化或当前不可撤销，请重新加载后再确认'
    grantRevokeConfirm.value = null
    return
  }
  if (writeBusy.value || hasPendingWrite.value) return
  grantRevokeConfirm.value = null
  await sendWrite('grant_revoke', g.grantId, {}, false)
}

function onAskRevokePermit() {
  const p = permit.value
  if (!p || p.status !== 'Active') {
    permitRevokeError.value = '仅 Active Permit 可撤销；Consumed 或已 Revoked 的凭证不开放撤销'
    return
  }
  if (writeBusy.value || hasPendingWrite.value) return
  permitRevokeError.value = ''
  permitRevokeConfirm.value = { permitId: p.permitId }
}

function onCancelRevokePermit() {
  if (writeBusy.value) return
  permitRevokeConfirm.value = null
}

async function onConfirmRevokePermit() {
  const c = permitRevokeConfirm.value
  const p = permit.value
  if (!c || !p || p.permitId !== c.permitId || p.status !== 'Active') {
    permitRevokeError.value = '目标 Permit 已变化或当前不可撤销，请重新加载后再确认'
    permitRevokeConfirm.value = null
    return
  }
  if (writeBusy.value || hasPendingWrite.value) return
  permitRevokeConfirm.value = null
  await sendWrite('permit_revoke', p.permitId, {}, false)
}

type WriteObject = Grant | Approval | Permit

/** 回读业务对象：只有 200 且业务编号匹配才算找到；404 返回 found=false；其余错误抛出。 */
async function readbackWrite(kind: WriteKind, key: string): Promise<{ found: boolean; data?: WriteObject }> {
  try {
    if (kind === 'grant' || kind === 'grant_revoke') {
      const res = await procurementApi.getGrant(key)
      noteMode(res)
      if (res.data.grantId !== key) throw new Error(`回读的 grantId（${res.data.grantId}）与待查编号（${key}）不一致`)
      return { found: true, data: res.data }
    }
    if (kind === 'approval') {
      const res = await procurementApi.getApproval(key)
      noteMode(res)
      if (res.data.approvalId !== key) throw new Error(`回读的 approvalId（${res.data.approvalId}）与待查编号（${key}）不一致`)
      return { found: true, data: res.data }
    }
    if (kind === 'permit_revoke') {
      const res = await procurementApi.getPermit(key)
      noteMode(res)
      if (res.data.permitId !== key) throw new Error(`回读的 permitId（${res.data.permitId}）与待查编号（${key}）不一致`)
      return { found: true, data: res.data }
    }
    const res = await procurementApi.getPermitByApproval(key)
    noteMode(res)
    if (res.data.approvalId !== key) throw new Error(`回读凭证的 approvalId（${res.data.approvalId}）与待查审批（${key}）不一致`)
    return { found: true, data: res.data }
  } catch (err) {
    if (err instanceof ApiError && err.httpStatus === 404) return { found: false }
    throw err
  }
}

/** 只更新展示对象，不改待查状态；用于 INVALID 回读发现异常对象时的人工核对。 */
function displayWriteObject(kind: WriteKind, data: WriteObject) {
  if (kind === 'grant' || kind === 'grant_revoke') grant.value = data as Grant
  else if (kind === 'approval') approval.value = data as Approval
  else permit.value = data as Permit
}

function validateWriteResponse(kind: WriteKind, key: string, data: WriteObject) {
  if ((kind === 'grant' || kind === 'grant_revoke') && (data as Grant).grantId !== key) {
    throw new Error(`响应的 grantId（${(data as Grant).grantId}）与请求（${key}）不一致`)
  }
  if (kind === 'approval' && (data as Approval).approvalId !== key) {
    throw new Error(`响应的 approvalId（${(data as Approval).approvalId}）与请求（${key}）不一致`)
  }
  if (kind === 'permit' && (data as Permit).approvalId !== key) {
    throw new Error(`响应的 approvalId（${(data as Permit).approvalId}）与请求审批（${key}）不一致`)
  }
  if (kind === 'permit_revoke' && (data as Permit).permitId !== key) {
    throw new Error(`响应的 permitId（${(data as Permit).permitId}）与请求凭证（${key}）不一致`)
  }
}

/** 写入确认或 VALID 回读成功后的统一落地：清待查记录，更新业务对象并做后续只读刷新。 */
function applyWriteData(kind: WriteKind, key: string, data: WriteObject, tx: TxView) {
  validateWriteResponse(kind, key, data)
  clearPendingWrite()
  setWriteTx(kind, tx)
  displayWriteObject(kind, data)
  if (kind === 'grant') {
    grantError.value = ''
    saveGrant(key)
    writeNotice.value = tx.mock
      ? 'Grant 已在本地 mock 创建（不代表链上 CreateGrant 已执行）。'
      : 'Grant 结果已确认，可继续查询或进入审批流程。'
  } else if (kind === 'approval') {
    approvalError.value = ''
    approvalIdInput.value = key
    saveApproval(key)
    writeNotice.value = '审批结果已确认；审批不会自动发证，发证需由主管另行点击“显式发证”。'
    if (plan.value?.planId) void loadPlan(plan.value.planId, false, run.value?.runId)
  } else if (kind === 'permit') {
    permitError.value = ''
    writeNotice.value = '凭证已显式发放；正在按原 runId 刷新 Run（仅 GET）。'
    if (plan.value?.planId) void loadPlan(plan.value.planId, false, run.value?.runId)
    const runId = run.value?.runId ?? restoreIds()?.runId
    if (runId) void refreshRun(runId)
  } else if (kind === 'grant_revoke') {
    grantRevokeError.value = ''
    grantRevokeConfirm.value = null
    saveGrant(key)
    writeNotice.value = tx.mock
      ? 'Grant 已在本地 mock 撤销（不代表链上 RevokeGrant 已执行）。'
      : `Grant 撤销结果已确认，已回读最新状态：${(data as Grant).status}。`
  } else {
    permitRevokeError.value = ''
    permitRevokeConfirm.value = null
    writeNotice.value = tx.mock
      ? 'Permit 已在本地 mock 撤销（不代表链上 RevokePermit 已执行）。'
      : `Permit 撤销结果已确认，已回读最新状态：${(data as Permit).status}。`
  }
}

/** 撤销响应已确认（200 VALID）：必须按原目标编号回读业务对象后才展示状态；回读失败保留记录，不重发。 */
async function confirmRevokeReadback(kind: 'grant_revoke' | 'permit_revoke', key: string, tx: TxView) {
  try {
    const rb = await readbackWrite(kind, key)
    if (!rb.found || !rb.data) {
      writeNotice.value = `撤销响应已确认，但尚未回读到 ${key}；保留原记录，稍后查询原 Operation 并回读，不重复提交。`
      return
    }
    applyWriteData(kind, key, rb.data, tx)
  } catch (err) {
    setWriteError(kind, `撤销响应已确认，但回读业务对象失败（${describeError(err, '采购服务')}）；保留原记录，稍后查询，不重复提交。`)
  }
}

/** 契约 A3：按响应是否明确证明“未生效”分类；状态码/错误码/交易状态矛盾时一律保留待查。 */
const DEFINITE_CLIENT_FAILURES: Record<number, string[]> = {
  400: ['INVALID_ARGUMENT'],
  401: ['UNAUTHENTICATED'],
  403: ['FORBIDDEN', 'IDENTITY_MISMATCH'],
  404: ['NOT_FOUND'],
  409: [
    'GRANT_REVOKED', 'PERMIT_REVOKED', 'PERMIT_CONSUMED',
    'PLAN_MISMATCH', 'BUDGET_EXCEEDED', 'IDEMPOTENCY_CONFLICT', 'INVALID_STATE',
  ],
}

type WriteFailure = 'pending' | 'invalid' | 'definite' | 'unknown'

function classifyWriteFailure(err: ApiError): WriteFailure {
  const txStatus = err.transaction?.status
  const hasTransaction = err.transaction !== undefined
  if (err.pending || txStatus === 'UNKNOWN' || err.code === 'COMMIT_TIMEOUT'
    || err.code === 'NETWORK_ERROR' || err.httpStatus === 0) return 'pending'
  if (err.httpStatus === 409 && err.code === 'COMMIT_INVALID'
    && (!hasTransaction || txStatus === 'INVALID')) return 'invalid'
  // 任何带交易字段的响应都必须符合上面的 INVALID 组合；其余组合（含字段存在但状态缺失/未知）一律保留待查。
  if (hasTransaction) return 'unknown'
  if (err.httpStatus === 503 && err.code === 'DEPENDENCY_UNAVAILABLE') return 'definite'
  if (DEFINITE_CLIENT_FAILURES[err.httpStatus]?.includes(err.code)) return 'definite'
  return 'unknown'
}

/** Permit 的 Operation.resourceId 是 permitId，需与按原审批回读的凭证交叉核对。 */
function permitResourceMismatch(kind: WriteKind, expected: string | undefined, data: WriteObject): string | null {
  if (kind !== 'permit' || !expected) return null
  const permit = data as Permit
  if (permit.permitId === expected) return null
  return `Operation 的 resourceId（${expected}）与回读 Permit 的 permitId（${permit.permitId}）不一致，保留原记录待人工核对`
}

/** INVALID 后回读业务对象：200 或 404 才算回读完成，之后才允许人工决定是否同参重试。
 *  撤销类操作回读后发现对象已不可撤销（Revoked/Consumed）时不再开放重试，只可放弃本次尝试。 */
async function readbackInvalidWrite(kind: WriteKind) {
  const w = session.write
  if (!w || w.status !== 'invalid') return
  try {
    const rb = await readbackWrite(w.kind, w.key)
    const mismatch = rb.found && rb.data ? permitResourceMismatch(w.kind, w.resourceId, rb.data) : null
    if (mismatch) {
      updatePendingWrite({ readbackOk: false })
      setWriteError(kind, mismatch)
      return
    }
    if (isRevokeKind(w.kind)) {
      const status = rb.found && rb.data ? (rb.data as Grant | Permit).status : null
      // 只有回读到原对象且仍为 Active 才允许人工重试；404 只代表未查到，不能证明仍可撤销。
      const retryAllowed = rb.found && status === 'Active'
      updatePendingWrite({ readbackOk: true, retryAllowed })
      revokeRetryConfirm.value = null
      if (rb.found && rb.data) {
        displayWriteObject(w.kind, rb.data)
        writeNotice.value = retryAllowed
          ? `INVALID 后回读：${w.key} 仍为 Active，可人工决定是否按原参数重试；未自动重试。`
          : `INVALID 后回读：${w.key} 当前状态为 ${status}，已不可撤销，无需重试；可放弃本次尝试。`
      } else {
        writeNotice.value = `INVALID 后回读：当前未查到 ${w.key}，无法确认对象仍为 Active，暂不允许重试；可放弃本次尝试。`
      }
      return
    }
    updatePendingWrite({ readbackOk: true })
    if (rb.found && rb.data) {
      displayWriteObject(w.kind, rb.data)
      writeNotice.value = `INVALID 后回读发现业务对象已存在（${w.key}），请人工核对；未自动重试。`
    } else {
      writeNotice.value = `已回读业务对象：当前未查到 ${w.key}。${w.validationCode ? `validationCode=${w.validationCode}。` : ''}请人工决定是否按原参数重试。`
    }
  } catch (err) {
    updatePendingWrite({ readbackOk: false })
    const current = writeErrorOf(kind)
    setWriteError(kind, `${current ? `${current}；` : ''}业务对象回读失败（${describeError(err, '采购服务')}），暂不允许重试`)
  }
}

/** 采购写操作统一入口：发送前落盘原编号与参数；待查时拦截重复写入。 */
async function sendWrite(kind: WriteKind, key: string, params: Record<string, unknown>, retry: boolean) {
  if (writeBusy.value) return
  const existing = session.write
  if (existing) {
    const allowed = retry && existing.kind === kind && existing.key === key && canRetryWrite(existing)
    if (!allowed) {
      setWriteError(kind, `存在待查写操作（${writeKindLabel(existing.kind)}：${existing.key}），请先查询确认或按原参数重试；待查期间已拦截重复写入`)
      return
    }
  }
  // 发证开始时让同一审批的在途普通 Permit 查询失效，避免晚到响应绕过待查展示凭证。
  if (kind === 'permit') {
    permitSeq++
    permitBusy.value = false
  }
  // 发送前保存原业务编号、原参数与待查状态：刷新后只查原 Operation 并回读业务对象。
  setPendingWrite({ kind, key, params: { ...params }, status: 'pending' })
  writeBusy.value = true
  writeNotice.value = ''
  setWriteError(kind, '')
  try {
    let res: ApiSuccess<Grant> | ApiSuccess<Approval> | ApiSuccess<Permit>
    if (kind === 'grant') {
      res = await procurementApi.createGrant(params as unknown as GrantInput)
    } else if (kind === 'approval') {
      res = await procurementApi.createApproval(key, String(params.planId ?? ''))
    } else if (kind === 'permit') {
      res = await procurementApi.issuePermit(key)
    } else if (kind === 'grant_revoke') {
      res = await procurementApi.revokeGrant(key)
    } else {
      res = await procurementApi.revokePermit(key)
    }
    noteMode(res)
    if (isRevokeKind(kind)) {
      // 撤销成功也必须回读原对象：先保留待查记录与操作号，回读成功后才展示状态并清除。
      const tx = txFromSuccess(res)
      updatePendingWrite({ operationId: res.operationId, txId: tx.txId, status: 'pending' })
      setWriteTx(kind, tx)
      await confirmRevokeReadback(kind, key, tx)
    } else {
      applyWriteData(kind, key, res.data as WriteObject, txFromSuccess(res))
    }
  } catch (err) {
    if (!(err instanceof ApiError)) {
      setWriteError(kind, '请求失败：未知错误；保留原编号与原参数，刷新后只做只读回读')
      return
    }
    setWriteError(kind, `${err.code}（HTTP ${err.httpStatus}）：${err.message}`)
    const opId = err.operationId ?? err.recovery?.operationId
    const failure = classifyWriteFailure(err)
    if (failure === 'pending') {
      updatePendingWrite({ operationId: opId, txId: err.transaction?.txId, status: 'pending' })
      if (err.transaction) setWriteTx(kind, pendingTxFromError(err))
      writeNotice.value = opId
        ? `结果待查：已保留原 operationId ${opId}，刷新后用主管会话查询原 Operation，再回读业务对象；不自动重发。`
        : '结果待查且未返回 operationId：保留原编号与原参数，刷新后只做只读回读，不自动重发。'
    } else if (failure === 'invalid') {
      const validationCode = err.transaction?.validationCode
      updatePendingWrite({
        operationId: opId, txId: err.transaction?.txId,
        validationCode, status: 'invalid', readbackOk: false,
      })
      setWriteTx(kind, txFromError(err))
      setWriteError(kind, `${err.code}（HTTP ${err.httpStatus}）：${err.message}${validationCode ? `；validationCode=${validationCode}` : ''}`)
      await readbackInvalidWrite(kind)
    } else if (failure === 'definite') {
      clearPendingWrite()
      if (err.httpStatus === 503 && err.code === 'DEPENDENCY_UNAVAILABLE') {
        setWriteError(kind, `${writeErrorOf(kind)}（确定未提交，可用相同参数重新发起）`)
      }
    } else {
      // 状态码、错误码或交易状态互相矛盾/不在契约内：不能证明未生效，保留原编号与原参数等待核对。
      updatePendingWrite({ operationId: opId, txId: err.transaction?.txId, status: 'pending' })
      if (err.transaction) setWriteTx(kind, pendingTxFromError(err))
      writeNotice.value = opId
        ? `响应无法确认本次写入未生效：保留原 operationId ${opId} 与原参数，刷新后只做只读核对，不自动重发。`
        : '响应无法确认本次写入未生效：保留原业务编号与原参数，刷新后只做只读核对，不自动重发。'
    }
  } finally {
    writeBusy.value = false
  }
}

/** 刷新/手动恢复采购待查：只发 GET，先查主管会话的 Operation，再回读业务对象。 */
async function resolvePendingWrite() {
  if (writeBusy.value) return
  const w = session.write
  if (!w) return
  revokeRetryConfirm.value = null
  // 刷新或重新回读从零开始核对：撤销必须先清除旧重试许可，等本页回读到 Active 后才重新开放。
  if (isRevokeKind(w.kind)) updatePendingWrite({ retryAllowed: false })
  writeBusy.value = true
  writeNotice.value = ''
  const kind = w.kind
  try {
    if (w.operationId) {
      const res = await procurementApi.getOperation(w.operationId)
      noteMode(res)
      const op: Operation = res.data
      if (op.operationId !== w.operationId) {
        setWriteError(kind, `响应的 operationId（${op.operationId}）与待查记录（${w.operationId}）不一致，已忽略该响应`)
        return
      }
      if (op.resourceType && op.resourceType !== resourceTypeOf(w.kind)) {
        setWriteError(kind, `Operation 的 resourceType（${op.resourceType}）与待查操作（${resourceTypeOf(w.kind)}）不一致，保留原记录待人工核对`)
        return
      }
      if (op.resourceId && w.kind !== 'permit' && op.resourceId !== w.key) {
        setWriteError(kind, `Operation 的 resourceId（${op.resourceId}）与待查编号（${w.key}）不一致，保留原记录待人工核对`)
        return
      }
      const expectedResourceId = w.kind === 'permit' ? (op.resourceId ?? w.resourceId) : undefined
      if (w.kind === 'permit' && op.resourceId && w.resourceId !== op.resourceId) {
        updatePendingWrite({ resourceId: op.resourceId })
      }
      if (op.status === 'VALID') {
        const rb = await readbackWrite(w.kind, w.key)
        if (!rb.found || !rb.data) {
          writeNotice.value = `Operation 已 VALID（txId=${op.txId ?? '未返回'}），但业务对象尚未回读成功；保留原操作号，稍后再查，不重复提交。`
          return
        }
        const mismatch = permitResourceMismatch(w.kind, expectedResourceId, rb.data)
        if (mismatch) {
          setWriteError(kind, mismatch)
          return
        }
        applyWriteData(w.kind, w.key, rb.data, {
          mock: res.meta?.mode === 'mock',
          status: 'VALID',
          txId: op.txId,
          validationCode: op.validationCode,
          mode: res.meta?.mode,
        })
        if (!isRevokeKind(w.kind)) {
          writeNotice.value = `Operation 已 VALID（txId=${op.txId ?? '未返回'}），已回读业务对象并确认。`
        }
        return
      }
      if (op.status === 'INVALID') {
        updatePendingWrite({ status: 'invalid', validationCode: op.validationCode, txId: op.txId, readbackOk: false })
        setWriteError(kind, `Operation INVALID${op.validationCode ? `（validationCode=${op.validationCode}）` : ''}；正在回读业务对象，回读后才允许人工决定是否按原参数重试`)
        await readbackInvalidWrite(kind)
        return
      }
      updatePendingWrite({ txId: op.txId })
      writeNotice.value = `Operation ${op.operationId} 当前状态 ${op.status}：继续等待，不要重复提交；可稍后再次查询。`
      return
    }
    if (w.status === 'invalid') {
      await readbackInvalidWrite(kind)
      return
    }
    // 没有 operationId（网络中断/未返回）：只回读业务对象，绝不自动重发 POST。
    const rb = await readbackWrite(kind, w.key)
    if (rb.found && rb.data) {
      applyWriteData(kind, w.key, rb.data, {
        mock: USE_MOCK, status: 'READBACK', mode: USE_MOCK ? 'mock' : 'real',
      })
      writeNotice.value = '未取得 operationId，但按原业务编号回读到对象，已确认为当前结果。'
    } else {
      writeNotice.value = '尚无 operationId 且未回读到业务对象：保留原编号与原参数，继续等待，不自动重发。'
    }
  } catch (err) {
    if (err instanceof ApiError && err.httpStatus === 404) {
      writeNotice.value = `Operation ${w.operationId ?? ''} 当前未查到（可能尚未持久化）：保留原记录，稍后再查，不重复写入。`
    } else {
      setWriteError(kind, describeError(err, '采购服务'))
    }
  } finally {
    writeBusy.value = false
  }
}

function onRetryWrite() {
  const w = session.write
  if (!w || !canRetryWrite(w) || writeBusy.value) return
  // 撤销重试必须先按待查记录重新确认目标，不能直接重发 POST。
  if (isRevokeKind(w.kind)) {
    revokeRetryConfirm.value = { kind: w.kind, key: w.key }
    return
  }
  void sendWrite(w.kind, w.key, w.params, true)
}

async function onConfirmRetryWrite() {
  const c = revokeRetryConfirm.value
  const w = session.write
  if (!c || writeBusy.value) return
  if (!w || !canRetryRevoke(c.kind, c.key)) {
    setWriteError(c.kind, '原撤销记录已变化或当前不可重试，请重新回读后再确认')
    revokeRetryConfirm.value = null
    return
  }
  revokeRetryConfirm.value = null
  await sendWrite(w.kind, w.key, w.params, true)
}

function onCancelRetryWrite() {
  if (writeBusy.value) return
  revokeRetryConfirm.value = null
}

function onDiscardWrite() {
  const w = session.write
  if (!w || w.status !== 'invalid' || !w.readbackOk || writeBusy.value) return
  revokeRetryConfirm.value = null
  clearPendingWrite()
  writeNotice.value = '已放弃本次 INVALID 尝试；服务端保留原 Operation 记录。'
}

async function loadExecution(executionId: string, manual = true) {
  const id = executionId.trim()
  if (!BUSINESS_ID_RE.test(id)) {
    executionError.value = 'INVALID_ARGUMENT：executionId 需为 1—96 位 ASCII 字母数字、下划线或短横线'
    return
  }
  const seq = ++executionSeq
  if (manual) {
    executionBusy.value = true
    executionError.value = ''
  }
  try {
    const res = await procurementApi.getExecution(id)
    if (seq !== executionSeq) return
    noteMode(res)
    const data = res.data
    if (data.execution.executionId !== id) {
      executionError.value = `响应的 executionId（${data.execution.executionId}）与请求（${id}）不一致，已忽略该响应`
      return
    }
    if (data.execution.orderId !== data.order.orderId) {
      executionError.value = '执行关联的 orderId 与订单对象不一致，已忽略该响应'
      return
    }
    execution.value = data.execution
    executionError.value = ''
    executionIdInput.value = id
    saveExecution(id)
    // 通过主管有权调用的 GET /executions/:executionId 取得 orderId，再支持按 orderId 查询订单。
    const oid = data.order.orderId
    orderIdInput.value = oid
    saveOrder(oid)
    if (order.value && order.value.orderId !== oid) {
      order.value = null
      orderError.value = ''
    }
  } catch (err) {
    if (seq !== executionSeq) return
    executionError.value = describeError(err, '采购服务')
    if (manual && err instanceof ApiError && err.httpStatus === 404) {
      executionError.value += '（尚未查到该执行；消费由 agent 服务完成，可稍后刷新 Run 再查询）'
    }
  } finally {
    if (manual && seq === executionSeq) executionBusy.value = false
  }
}

function onQueryExecution() {
  if (!executionBusy.value && !writeBusy.value) void loadExecution(executionIdInput.value, true)
}

async function loadOrder(orderId: string, manual = true) {
  const id = orderId.trim()
  if (!BUSINESS_ID_RE.test(id)) {
    orderError.value = 'INVALID_ARGUMENT：orderId 需为 1—96 位 ASCII 字母数字、下划线或短横线'
    return
  }
  const seq = ++orderSeq
  if (manual) {
    orderBusy.value = true
    orderError.value = ''
  }
  try {
    const res = await procurementApi.getOrder(id)
    if (seq !== orderSeq) return
    noteMode(res)
    if (res.data.orderId !== id) {
      orderError.value = `响应的 orderId（${res.data.orderId}）与请求（${id}）不一致，已忽略该响应`
      return
    }
    order.value = res.data
    orderError.value = ''
    orderIdInput.value = id
    saveOrder(id)
  } catch (err) {
    if (seq !== orderSeq) return
    orderError.value = describeError(err, '采购服务')
    if (manual && err instanceof ApiError && err.httpStatus === 404) {
      orderError.value += '（未查到该订单或不属于当前主管）'
    }
  } finally {
    if (manual && seq === orderSeq) orderBusy.value = false
  }
}

function onQueryOrder() {
  if (!orderBusy.value && !writeBusy.value) void loadOrder(orderIdInput.value, true)
}

function maybeLoadRunExecution() {
  const id = run.value?.executionId
  if (id && execution.value?.executionId !== id && !executionBusy.value) void loadExecution(id, false)
}

function onClearSession() {
  const attempt = session.attempt
  if (attempt && isUnconfirmedAttempt()) {
    // 未确认尝试的唯一恢复依据是原 runId / taskId；清除本地记录会让后续提交换号，
    // 无法再按契约 A3 恢复，因此确认前不提供清除。
    errorMsg.value = `存在未确认的启动尝试（runId=${attempt.runId}，taskId=${attempt.taskId}）：请先按原 ID 查询确认结果，或按原参数重试；确认前保留原编号`
    return
  }
  if (session.write) {
    errorMsg.value = `存在待查采购写操作（${writeKindLabel(session.write.kind)}：${session.write.key}）：请先查询原 Operation 并回读业务对象，确认前保留原编号与原参数`
    return
  }
  clearSession()
  // 使在途 Task / Plan / Grant / Approval / Permit / 执行 / 订单查询与轮询过期：
  // 清除后旧响应不得把业务 ID 写回本地。
  taskSeq++
  planSeq++
  grantSeq++
  approvalSeq++
  permitSeq++
  executionSeq++
  orderSeq++
  querySeq++
  cancelPoll()
  busy.value = false
  taskBusy.value = false
  planBusy.value = false
  grantBusy.value = false
  approvalBusy.value = false
  permitBusy.value = false
  executionBusy.value = false
  orderBusy.value = false
  followedPlanId = ''
  followedExecutionId = ''
  planInflight = null
  errorMsg.value = ''
  pollError.value = ''
  pollFailures.value = 0
  writeNotice.value = ''
  task.value = null
  plan.value = null
  planIdInput.value = ''
  grant.value = null
  grantIdInput.value = ''
  grantTx.value = null
  grantRevokeError.value = ''
  grantRevokeTx.value = null
  grantRevokeConfirm.value = null
  approval.value = null
  approvalIdInput.value = ''
  approvalTx.value = null
  permit.value = null
  permitTx.value = null
  permitRevokeError.value = ''
  permitRevokeTx.value = null
  permitRevokeConfirm.value = null
  execution.value = null
  executionIdInput.value = ''
  order.value = null
  orderIdInput.value = ''
  taskError.value = ''
  planError.value = ''
  grantError.value = ''
  approvalError.value = ''
  permitError.value = ''
  executionError.value = ''
  orderError.value = ''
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
    if (seq === querySeq) maybeLoadRunExecution()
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
    maybeLoadRunExecution()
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
  // 同 runId+taskId 的重试沿用原操作号，横幅不会因重试而消失。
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
      if (seq === querySeq) maybeLoadRunExecution()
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

const fieldLabels: Record<string, string> = {
  taskId: '需求编号', grantId: '授权编号', productId: '商品', quantity: '数量', budgetLimit: '预算上限',
  maxDeliveryDays: '最长交期', minWarrantyMonths: '最低保修期', preference: '采购偏好', createdAt: '创建时间',
  planId: '方案编号', status: '状态', quoteId: '报价编号', quoteVersion: '报价版本', supplierId: '供应商',
  unitPrice: '单价', amount: '总金额', deliveryDays: '交期', warrantyMonths: '保修期', planHash: '方案摘要',
  approvalId: '审批编号', permitId: '凭证编号', operationId: '操作编号', executionId: '执行编号',
  orderId: '订单号', agentIdentity: '受托智能体', allowedSuppliers: '允许的供应商', allowedActions: '允许操作',
  budgetUsed: '已用预算', policyVersion: '策略版本', principalId: '授权人', approverIdentity: '审批人',
  createTxId: '创建交易', lastTxId: '最近交易', action: '授权操作', requestId: '请求编号',
  callerIdentity: '执行人', consumeTxId: '凭证使用交易', runId: '比价编号', updatedAt: '更新时间',
}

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
    { k: 'preference', v: '优先更快交付' },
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
  const value = parseBudget()
  return Number.isFinite(value) && value > 0 ? money(value) : '请输入有效预算，最多两位小数'
})

const grantKvItems = computed(() => {
  const g = grant.value
  if (!g) return []
  return [
    { k: 'grantId', v: g.grantId },
    { k: 'taskId', v: g.taskId },
    { k: 'agentIdentity', v: g.agentIdentity },
    { k: 'allowedSuppliers', v: g.allowedSuppliers.join('、') },
    { k: 'allowedActions', v: g.allowedActions.join('、') },
    { k: 'budgetLimit', v: money(g.budgetLimit) },
    { k: 'budgetUsed', v: money(g.budgetUsed) },
    { k: 'policyVersion', v: g.policyVersion },
    { k: 'principalId', v: g.principalId },
    { k: 'createTxId', v: g.createTxId },
    ...(g.lastTxId ? [{ k: 'lastTxId', v: g.lastTxId }] : []),
  ]
})

const approvalKvItems = computed(() => {
  const a = approval.value
  if (!a) return []
  return [
    { k: 'approvalId', v: a.approvalId },
    { k: 'grantId', v: a.grantId },
    { k: 'supplierId', v: a.supplierId },
    { k: 'amount', v: money(a.amount) },
    { k: 'planHash', v: a.planHash },
    { k: 'approverIdentity', v: a.approverIdentity },
    { k: 'permitId', v: a.permitId || '（尚未发证）' },
    { k: 'createTxId', v: a.createTxId },
    ...(a.lastTxId ? [{ k: 'lastTxId', v: a.lastTxId }] : []),
  ]
})

const permitKvItems = computed(() => {
  const p = permit.value
  if (!p) return []
  return [
    { k: 'permitId', v: p.permitId },
    { k: 'approvalId', v: p.approvalId },
    { k: 'grantId', v: p.grantId },
    { k: 'supplierId', v: p.supplierId },
    { k: 'amount', v: money(p.amount) },
    { k: 'action', v: p.action },
    { k: 'agentIdentity', v: p.agentIdentity },
    { k: 'executionId', v: p.executionId || '（尚未消费）' },
    { k: 'createTxId', v: p.createTxId },
    ...(p.lastTxId ? [{ k: 'lastTxId', v: p.lastTxId }] : []),
  ]
})

const executionKvItems = computed(() => {
  const e = execution.value
  if (!e) return []
  return [
    { k: 'executionId', v: e.executionId },
    { k: 'orderId', v: e.orderId },
    { k: 'requestId', v: e.requestId },
    { k: 'permitId', v: e.permitId },
    { k: 'grantId', v: e.grantId },
    { k: 'approvalId', v: e.approvalId },
    { k: 'callerIdentity', v: e.callerIdentity },
    { k: 'planHash', v: e.planHash },
    { k: 'createTxId', v: e.createTxId },
    { k: 'consumeTxId', v: e.consumeTxId },
  ]
})

const orderKvItems = computed(() => {
  const o = order.value
  if (!o) return []
  return [
    { k: 'orderId', v: o.orderId },
    { k: 'executionId', v: o.executionId },
    { k: 'permitId', v: o.permitId },
    { k: 'supplierId', v: o.supplierId },
    { k: 'amount', v: money(o.amount) },
    { k: 'planHash', v: o.planHash },
    { k: 'createTxId', v: o.createTxId },
    ...(o.lastTxId ? [{ k: 'lastTxId', v: o.lastTxId }] : []),
  ]
})

const orderStatusText = computed(() => {
  const o = order.value
  if (!o) return ''
  return o.status === 'Confirmed' ? '已确认接单（Confirmed）' : '待供应商确认（PendingSupplier）'
})

function txStatusText(tx: TxView) {
  if (tx.mock && (tx.status === 'MOCK_LOCAL' || tx.status === 'NO_TRANSACTION')) {
    return 'mock 本地结果（无链上交易，不代表 VALID）'
  }
  return tx.status
}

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
    void loadTask(session.taskId, !USE_MOCK)
  }
  if (ids) {
    runIdInput.value = ids.runId
    taskIdInput.value = ids.taskId
    void refreshRun(ids.runId)
  }
  if (session.planId) {
    planIdInput.value = session.planId
    void loadPlan(session.planId, false)
  }
  if (session.grantId) {
    grantIdInput.value = session.grantId
    void loadGrant(session.grantId, false)
  }
  if (session.approvalId) {
    approvalIdInput.value = session.approvalId
    void loadApproval(session.approvalId, false)
  }
  if (session.executionId) {
    executionIdInput.value = session.executionId
    void loadExecution(session.executionId, false)
  }
  if (session.orderId) {
    orderIdInput.value = session.orderId
    void loadOrder(session.orderId, false)
  }
  // 刷新恢复采购待查：只按原 operationId 查询主管会话 Operation 并回读业务对象，绝不重发 POST。
  if (session.write) void resolvePendingWrite()
})

onUnmounted(() => {
  alive = false
  querySeq++ // 使在途响应过期，离页后不再更新页面
  taskSeq++
  planSeq++
  grantSeq++
  approvalSeq++
  permitSeq++
  executionSeq++
  orderSeq++
  window.clearTimeout(pollTimer)
})
</script>

<template>
  <section class="stack">
    <nav v-if="!USE_MOCK" class="steps" aria-label="采购流程">
      <button v-for="[id, label] in steps" :key="id" :class="{ active: step === id }" :aria-pressed="step === id" @click="step = id">{{ label }}</button>
    </nav>

    <div v-show="USE_MOCK || step === 'request'" class="card">
      <div class="card-head">
        <h2>采购需求</h2>
        <button v-if="!USE_MOCK && task" class="btn" @click="step = 'grant'">设置采购授权 →</button>
      </div>
      <form class="form-grid" @submit.prevent="onCreateTask">
        <details class="wide" :open="USE_MOCK">
          <summary>查看编号或查询已有需求</summary>
          <div class="form-row">
        <label class="field">
          <span>需求编号</span>
          <input v-model="taskForm.taskId" name="taskId" autocomplete="off" />
        </label>
        <label class="field">
          <span>授权编号</span>
          <input v-model="taskForm.grantId" name="grantId" autocomplete="off" />
        </label>
          <button type="button" class="btn" :disabled="taskBusy" @click="onQueryTask">按编号查询</button>
          </div>
        </details>
        <label class="field">
          <span>采购商品</span>
          <input v-model="productName" name="productId" autocomplete="off" />
        </label>
        <label class="field">
          <span>数量（件，≥1）</span>
          <input v-model.number="taskForm.quantity" name="quantity" type="number" min="1" step="1" />
        </label>
        <label v-if="!USE_MOCK" class="field">
          <span>预算上限（元）</span>
          <input v-model="budgetYuan" name="budgetYuan" inputmode="decimal" required />
        </label>
        <label v-else class="field">
          <span>预算上限（分）</span>
          <input v-model.number="taskForm.budgetLimit" name="budgetLimit" type="number" min="1" step="1" />
        </label>
        <label class="field">
          <span>最长交期（天）</span>
          <input v-model.number="taskForm.maxDeliveryDays" name="maxDeliveryDays" type="number" min="0" step="1" />
        </label>
        <label class="field">
          <span>最低保修期（月）</span>
          <input v-model.number="taskForm.minWarrantyMonths" name="minWarrantyMonths" type="number" min="0" step="1" />
        </label>
        <label class="field">
          <span>采购偏好（固定）</span>
          <input value="优先更快交付" name="preference" readonly aria-readonly="true" />
        </label>
        <label class="field wide">
          <span>需求说明（1—4000 字符）</span>
          <textarea v-model="taskForm.requirementText" name="requirementText" rows="2"></textarea>
        </label>
        <div class="form-actions">
          <button type="submit" class="btn btn-primary" :disabled="taskBusy">创建需求</button>
        </div>
      </form>
      <p class="hint">
        当前预算上限 <span class="mono">{{ budgetPreview }}</span>。
      </p>
      <p v-if="taskError" class="banner banner-error" role="alert">{{ taskError }}</p>
      <div v-if="taskBusy && !task" class="skeleton-stack section-block" aria-busy="true" aria-label="任务加载中">
        <div class="skeleton"></div>
      </div>
      <div v-else-if="task" class="section-block">
        <div class="section-head">
          <h3>任务信息</h3>

        </div>
        <dl class="kv">
          <div v-for="item in taskKvItems" :key="item.k">
            <dt>{{ fieldLabels[item.k] ?? item.k }}</dt>
            <dd>{{ item.v }}</dd>
          </div>
        </dl>
        <p class="requirement">需求：{{ task.requirementText }}</p>
      </div>

    </div>

    <div v-show="USE_MOCK || step === 'grant'" class="card">
      <div class="card-head">
        <h2>采购授权</h2>
        <span v-if="USE_MOCK" class="mock-tag">mock 本地演示，无链上 VALID</span>
      </div>
      <form class="form-grid" @submit.prevent="onCreateGrant">
        <label class="field">
          <span>需求编号（沿用当前 需求）</span>
          <input :value="task?.taskId ?? ''" name="grantTaskId" readonly aria-readonly="true" />
        </label>
        <label class="field">
          <span>授权编号（沿用当前 需求）</span>
          <input :value="task?.grantId ?? ''" name="grantBoundId" readonly aria-readonly="true" />
        </label>
        <label class="field">
          <span>预算上限（沿用当前 需求，分）</span>
          <input :value="task ? money(task.budgetLimit) : ''" name="grantBudget" readonly aria-readonly="true" />
        </label>
        <label class="field">
          <span>受托智能体</span>
          <input :value="AGENT_IDENTITY || '（未配置 VITE_AGENT_IDENTITY）'" name="grantAgentIdentity" readonly aria-readonly="true" />
        </label>
        <label class="field">
          <span>允许的供应商（逗号分隔，1—20 个）</span>
          <input v-model="allowedSuppliersInput" name="allowedSuppliers" autocomplete="off" />
        </label>
        <label class="field">
          <span>允许操作 / 策略版本（固定）</span>
          <input value="创建订单" name="grantPolicy" readonly aria-readonly="true" />
        </label>
        <div class="form-actions">
          <button type="submit" class="btn btn-primary" :disabled="writeBusy || hasPendingWrite || !task">创建授权</button>
        </div>
      </form>
      <form class="form-row" @submit.prevent="onQueryGrant">
        <label class="field">
          <span>按 授权编号 查询（只读 GET）</span>
          <input v-model="grantIdInput" name="grantIdQuery" autocomplete="off" placeholder="如 demo01_grant" />
        </label>
        <button type="submit" class="btn" :disabled="grantBusy || writeBusy">查询 授权</button>
      </form>
      <p class="hint">授权 的 授权编号 与预算沿用当前 需求；受托智能体 只取本地 canonicalIdentity 配置，不从 alias 推导，浏览器不持有 agent 令牌。待查写操作期间会拦截重复创建。</p>
      <p v-if="grantError" class="banner banner-error" role="alert">{{ grantError }}</p>
      <div v-if="grant" class="section-block">
        <div class="section-head">
          <h3>授权 信息</h3>
          <span class="badge" :class="grant.status === 'Active' ? 'tone-completed' : 'tone-failed'">{{ grant.status }}</span>
        </div>
        <dl class="kv">
          <div v-for="item in grantKvItems" :key="item.k">
            <dt>{{ fieldLabels[item.k] ?? item.k }}</dt>
            <dd>{{ item.v }}</dd>
          </div>
        </dl>
        <div v-if="grantTx" class="tx-box">
          <div><span class="hint-inline">业务状态</span> <span class="badge" :class="grant.status === 'Active' ? 'tone-completed' : 'tone-failed'">{{ grant.status }}</span></div>
          <dl class="kv">
            <div><dt>交易状态</dt><dd>{{ txStatusText(grantTx) }}</dd></div>
            <div v-if="grantTx.txId"><dt>txId</dt><dd>{{ grantTx.txId }}</dd></div>
            <div v-if="grantTx.validationCode"><dt>validationCode</dt><dd>{{ grantTx.validationCode }}</dd></div>
            <div v-if="grantTx.replayed"><dt>replayed</dt><dd>是（未重复写入）</dd></div>
          </dl>
        </div>
        <div class="section-block revoke-block">
          <div class="section-head">
            <h3>撤销 授权</h3>
            <span class="hint-inline">仅当前已加载的 Active 授权 可撤销；撤销不退预算、不取消订单</span>
          </div>
          <p v-if="grantRevokeError" class="banner banner-error" role="alert">{{ grantRevokeError }}</p>
          <div v-if="grantRevokeConfirm" class="confirm-box" role="alertdialog" aria-label="确认撤销 Grant">
            <p>确认撤销 授权 <span class="mono break-all">{{ grantRevokeConfirm.grantId }}</span>？</p>
            <p class="hint">撤销后不可再审批、发证或新消费；已撤销对象重复撤销返回原状态。</p>
            <div class="form-actions">
              <button
                type="button"
                class="btn btn-danger"
                :disabled="writeBusy || hasPendingWrite || !grant || grant.status !== 'Active' || grant.grantId !== grantRevokeConfirm.grantId"
                @click="onConfirmRevokeGrant"
              >确认撤销 授权</button>
              <button type="button" class="btn" :disabled="writeBusy" @click="onCancelRevokeGrant">取消</button>
            </div>
          </div>
          <div class="form-actions">
            <button
              type="button"
              class="btn btn-danger"
              :disabled="writeBusy || hasPendingWrite || grant.status !== 'Active'"
              @click="onAskRevokeGrant"
            >撤销 授权</button>
            <span v-if="grant.status !== 'Active'" class="hint-inline">当前 授权 状态为 {{ grant.status }}，不开放撤销</span>
          </div>
          <div v-if="grantRevokeTx" class="tx-box">
            <div><span class="hint-inline">业务状态</span> <span class="badge" :class="grant.status === 'Active' ? 'tone-completed' : 'tone-failed'">{{ grant.status }}</span></div>
            <dl class="kv">
              <div><dt>交易状态</dt><dd>{{ txStatusText(grantRevokeTx) }}</dd></div>
              <div v-if="grantRevokeTx.txId"><dt>txId</dt><dd>{{ grantRevokeTx.txId }}</dd></div>
              <div v-if="grantRevokeTx.validationCode"><dt>validationCode</dt><dd>{{ grantRevokeTx.validationCode }}</dd></div>
              <div v-if="grantRevokeTx.replayed"><dt>replayed</dt><dd>是（未重复写入）</dd></div>
            </dl>
          </div>
        </div>
      </div>
      <p v-else class="empty-note">尚未创建或查询 授权。先加载 需求，再点击“创建 授权”。</p>
    </div>

    <div v-show="USE_MOCK || step === 'compare'" class="card">
      <h2>智能比价</h2>
      <p v-if="!USE_MOCK" class="hint">开始比价将调用真实模型，提交后可返回查看进度。</p>
      <form class="form-row" @submit.prevent="onSubmit">
        <label class="field">
          <span>需求编号（必填）</span>
          <input v-model="taskIdInput" name="runTaskId" placeholder="如 demo01_task" autocomplete="off" />
        </label>
        <label class="field">
          <span>比价编号（留空自动生成）</span>
          <input v-model="runIdInput" name="runId" placeholder="如 demo01_run" autocomplete="off" />
        </label>
        <template v-if="hasAttempt">
          <button type="submit" class="btn btn-primary" :disabled="busy || !savedIds">按保存的 编号 恢复</button>
          <button type="button" class="btn" :disabled="busy" @click="onStart">按原参数重试</button>
        </template>
        <template v-else>
          <button type="submit" class="btn btn-primary" :disabled="busy">开始比价</button>
          <button type="button" class="btn" :disabled="busy || !savedIds" @click="onRestore">按保存的 编号 恢复</button>
        </template>
      </form>
      <p v-if="savedIds || session.taskId || session.planId || session.grantId || session.approvalId || session.orderId" class="hint">
        <template v-if="savedIds">已保存{{ savedTag }}：<span class="mono">比价编号={{ savedIds.runId }}</span>，<span class="mono">需求编号={{ savedIds.taskId }}</span>。</template>
        <template v-if="session.taskId">最近 需求：<span class="mono">{{ session.taskId }}</span>。</template>
        <template v-if="session.grantId">最近 授权：<span class="mono">{{ session.grantId }}</span>。</template>
        <template v-if="session.planId">最近 方案：<span class="mono">{{ session.planId }}</span>。</template>
        <template v-if="session.approvalId">最近 审批：<span class="mono">{{ session.approvalId }}</span>。</template>
        <template v-if="session.orderId">最近 订单：<span class="mono">{{ session.orderId }}</span>。</template>
        <button type="button" class="btn-link" :disabled="hasAttempt || hasPendingWrite" @click="onClearSession">清除保存的 编号</button>
        <span v-if="hasAttempt || hasPendingWrite" class="hint-inline">结果待查时保留原编号，确认后再清除</span>
      </p>
      <p v-else class="hint">尚无保存的 编号。创建 需求、启动 比价 或查询方案成功后会记录原 编号，页面刷新后按原 编号 恢复。</p>
    </div>

    <p v-if="!USE_MOCK && lastMetaMode === 'mock'" class="hint">
      后端响应 meta.mode=mock：当前连接的服务运行在 mock 模式，显示的不是真实链上结果。
    </p>

    <p v-if="errorMsg" class="banner banner-error" role="alert">
      <span>{{ errorMsg }}</span>
      <span v-if="errorMsg.includes('INVALID_ARGUMENT')">请修正输入后重试。</span>
      <span v-else-if="errorMsg.includes('DEPENDENCY_UNAVAILABLE') || errorMsg.includes('NETWORK_ERROR')">可稍后按原 编号 重试，不产生新编号。</span>
    </p>

    <p v-if="pollError" class="banner banner-error" role="alert">
      <span>{{ pollError }}</span>
    </p>

    <div v-if="pendingInfo" class="banner banner-pending" role="status">
      <span>结果待查：请求已提交或可能已提交，请按原 比价编号 查询，不要重新启动。比价编号：<span class="pending-op">{{ pendingInfo.runId }}</span>，操作编号：<span class="pending-op">{{ pendingInfo.operationId }}</span></span>
      <span class="spacer"></span>
      <button type="button" class="btn" :disabled="busy" @click="refreshRun(pendingInfo.runId)">按原 编号 查询</button>
    </div>

    <div v-if="pendingWrite" class="banner banner-pending" role="status">
      <span>
        采购写入待查（{{ writeKindLabel(pendingWrite.kind) }}）：业务编号 <span class="pending-op">{{ pendingWrite.key }}</span>，
        操作编号：<span class="pending-op">{{ pendingWrite.operationId || '（尚未返回）' }}</span>，
        状态：<span class="pending-op">{{ pendingWrite.status === 'invalid' ? 'INVALID' : 'UNKNOWN / 待查' }}</span>
        <template v-if="pendingWrite.validationCode">，validationCode：<span class="pending-op">{{ pendingWrite.validationCode }}</span></template>
        。刷新只查原 操作 并回读业务对象；待查期间已拦截重复写入。
      </span>
      <span class="spacer"></span>
      <button type="button" class="btn" :disabled="writeBusy" @click="resolvePendingWrite">
        {{ pendingWrite.status === 'invalid' ? '回读业务对象' : '查询原 Operation 并回读' }}
      </button>
      <button
        v-if="pendingWrite.status === 'invalid'"
        type="button"
        class="btn btn-primary"
        :disabled="writeBusy || !canRetryWrite(pendingWrite) || !!revokeRetryConfirm"
        @click="onRetryWrite"
      >按原参数重试</button>
      <span v-if="pendingWrite.status === 'invalid' && pendingWrite.readbackOk && !canRetryWrite(pendingWrite)" class="hint-inline">当前不可重试，可放弃本次尝试</span>
      <button
        v-if="pendingWrite.status === 'invalid'"
        type="button"
        class="btn"
        :disabled="writeBusy || !pendingWrite.readbackOk"
        @click="onDiscardWrite"
      >放弃本次尝试</button>
      <div v-if="revokeRetryConfirm" class="confirm-box" role="alertdialog" aria-label="确认重试撤销">
        <p>确认按原参数重试{{ revokeRetryConfirm.kind === 'grant_revoke' ? '撤销 Grant' : '撤销 Permit' }} <span class="mono break-all">{{ revokeRetryConfirm.key }}</span>？</p>
        <p class="hint">将复用待查记录中的原目标编号与原请求体，不使用查询输入框；取消不会提交，也不会清除待查记录。</p>
        <div class="form-actions">
          <button
            type="button"
            class="btn btn-danger"
            :disabled="writeBusy || !canRetryRevoke(revokeRetryConfirm.kind, revokeRetryConfirm.key)"
            @click="onConfirmRetryWrite"
          >确认重试撤销</button>
          <button type="button" class="btn" :disabled="writeBusy" @click="onCancelRetryWrite">取消</button>
        </div>
      </div>
    </div>
    <p v-if="writeNotice" class="banner banner-info" role="status">{{ writeNotice }}</p>

    <div v-show="USE_MOCK || step === 'compare'" class="stack">
    <div v-if="run" class="card">
      <div class="card-head">
        <h2>比价状态</h2>
        <div class="actions">
          <StatusBadge :status="run.status" />
          <button v-if="run.planId" type="button" class="btn" :disabled="planBusy" @click="onOpenRunPlan">查看方案</button>
          <button type="button" class="btn" :disabled="busy" @click="refreshRun(run.runId)">刷新</button>
        </div>
      </div>
      <dl class="kv">
        <div v-for="item in kvItems" :key="item.k">
          <dt>{{ fieldLabels[item.k] ?? item.k }}</dt>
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
      <h2>比价 状态</h2>
      <p class="empty-note">尚未启动 比价。先在上方创建或查询 需求，再输入 需求编号 点击“启动 比价”。</p>
    </div>
    <div v-else-if="busy && !run" class="card" aria-busy="true" aria-label="加载中">
      <h2>比价 状态</h2>
      <div class="skeleton-stack" style="margin-top: 12px">
        <div class="skeleton"></div>
      </div>
    </div>

    <RunTraces v-if="run" :run-id="run.runId" :items="traces" :loading="tracesLoading" />
    </div>

    <div v-show="USE_MOCK || step === 'review'" class="card">
      <div class="card-head">
        <h2>采购方案</h2>
        <button v-if="run && run.planId" type="button" class="btn" :disabled="planBusy" @click="onOpenRunPlan">
          查看当前 比价 的方案
        </button>
      </div>
      <form class="form-row" @submit.prevent="onQueryPlan">
        <label class="field">
          <span>方案编号（必填）</span>
          <input v-model="planIdInput" name="planId" autocomplete="off" placeholder="Run 等待审批后返回的 planId" />
        </label>
        <button type="submit" class="btn btn-primary" :disabled="planBusy">查询方案</button>
      </form>
      <p v-if="run && run.planId" class="hint">
        当前 比价 返回 <span class="mono">方案编号={{ run.planId }}</span>，状态 <span class="mono">{{ run.status }}</span>。方案查询只读：不审批、不发证、不消费。
      </p>
      <p v-else class="hint">比价 进入 WaitingApproval 并返回 方案编号 后可点上方按钮查看；也支持手工输入已知 方案编号。</p>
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
            <dt>{{ fieldLabels[item.k] ?? item.k }}</dt>
            <dd>{{ item.v }}</dd>
          </div>
        </dl>
        <p class="requirement">说明：{{ plan.rationale }}</p>
        <div class="chip-row">
          <span v-for="ref in plan.quoteRefs" :key="`${ref.quoteId}@${ref.quoteVersion}`" class="chip">{{ ref.quoteId }}@{{ ref.quoteVersion }}</span>
        </div>
        <p class="hint">
          本次比价共参考 {{ plan.quoteRefs.length }} 条报价。
        </p>
      </div>
      <p v-else class="empty-note">尚未查询方案。方案状态、选中报价与金额会显示在这里。</p>
    </div>

    <div v-show="USE_MOCK || step === 'review'" class="card">
      <div class="card-head">
        <h2>审批与签发</h2>
        <span class="hint-inline">审批与发证是两个独立动作：审批成功不会自动发证</span>
      </div>
      <p v-if="plan" class="hint">
        方案批准后需单独签发一次性下单凭证，智能体才能执行下单。
      </p>
      <p v-else class="hint">请先在“查看 方案”加载方案，再提交人工审批；审批只使用服务端存储的方案快照。</p>
      <form class="form-row" @submit.prevent="onCreateApproval">
        <label class="field">
          <span>审批编号（必填，可自动生成）</span>
          <input v-model="approvalIdInput" name="approvalId" autocomplete="off" placeholder="如 demo01_approval" />
        </label>
        <button type="submit" class="btn btn-primary" :disabled="writeBusy || hasPendingWrite || !plan || plan.status === 'Approved'">提交审批</button>
        <button type="button" class="btn" :disabled="approvalBusy || writeBusy" @click="onQueryApproval">查询审批</button>
      </form>
      <p v-if="approvalError" class="banner banner-error" role="alert">{{ approvalError }}</p>
      <div v-if="approval" class="section-block">
        <div class="section-head">
          <h3>审批结果</h3>
          <span class="badge tone-completed">{{ approval.status }}</span>
        </div>
        <dl class="kv">
          <div v-for="item in approvalKvItems" :key="item.k">
            <dt>{{ fieldLabels[item.k] ?? item.k }}</dt>
            <dd>{{ item.v }}</dd>
          </div>
        </dl>
        <div v-if="approvalTx" class="tx-box">
          <div><span class="hint-inline">业务状态</span> <span class="badge tone-completed">{{ approval.status }}</span></div>
          <dl class="kv">
            <div><dt>交易状态</dt><dd>{{ txStatusText(approvalTx) }}</dd></div>
            <div v-if="approvalTx.txId"><dt>txId</dt><dd>{{ approvalTx.txId }}</dd></div>
            <div v-if="approvalTx.validationCode"><dt>validationCode</dt><dd>{{ approvalTx.validationCode }}</dd></div>
            <div v-if="approvalTx.replayed"><dt>replayed</dt><dd>是（未重复写入）</dd></div>
          </dl>
        </div>
      </div>
      <p v-else class="empty-note">尚未加载审批结果。提交或查询 审批 后显示审批业务状态与交易状态。</p>

      <form class="form-row" @submit.prevent="onIssuePermit">
        <span class="hint-inline">显式发证使用上方已加载的 审批编号：<span class="mono">{{ approval?.approvalId || '（请先加载审批）' }}</span></span>
        <button type="submit" class="btn btn-primary" :disabled="writeBusy || hasPendingWrite || !approval">显式发证</button>
        <button type="button" class="btn" :disabled="permitBusy || writeBusy || permitQueryBlocked" @click="onQueryPermit">查询凭证（只读 GET）</button>
      </form>
      <p v-if="permitError" class="banner banner-error" role="alert">{{ permitError }}</p>
      <div v-if="permit" class="section-block">
        <div class="section-head">
          <h3>凭证状态</h3>
          <span class="badge" :class="permit.status === 'Revoked' ? 'tone-failed' : permit.status === 'Consumed' ? 'tone-neutral' : 'tone-completed'">{{ permit.status }}</span>
        </div>
        <dl class="kv">
          <div v-for="item in permitKvItems" :key="item.k">
            <dt>{{ fieldLabels[item.k] ?? item.k }}</dt>
            <dd>{{ item.v }}</dd>
          </div>
        </dl>
        <div v-if="permitTx" class="tx-box">
          <div><span class="hint-inline">业务状态</span> <span class="badge" :class="permit.status === 'Revoked' ? 'tone-failed' : permit.status === 'Consumed' ? 'tone-neutral' : 'tone-completed'">{{ permit.status }}</span></div>
          <dl class="kv">
            <div><dt>交易状态</dt><dd>{{ txStatusText(permitTx) }}</dd></div>
            <div v-if="permitTx.txId"><dt>txId</dt><dd>{{ permitTx.txId }}</dd></div>
            <div v-if="permitTx.validationCode"><dt>validationCode</dt><dd>{{ permitTx.validationCode }}</dd></div>
            <div v-if="permitTx.replayed"><dt>replayed</dt><dd>是（未重复写入）</dd></div>
          </dl>
        </div>
        <div class="section-block revoke-block">
          <div class="section-head">
            <h3>撤销 凭证</h3>
            <span class="hint-inline">仅当前已加载的 Active 凭证 可撤销；Consumed 返回 INVALID_STATE，已 Revoked 不开放撤销</span>
          </div>
          <p v-if="permitRevokeError" class="banner banner-error" role="alert">{{ permitRevokeError }}</p>
          <div v-if="permitRevokeConfirm" class="confirm-box" role="alertdialog" aria-label="确认撤销 Permit">
            <p>确认撤销 凭证 <span class="mono break-all">{{ permitRevokeConfirm.permitId }}</span>？</p>
            <p class="hint">撤销后该凭证不能再用于消费；撤销不取消已创建订单。</p>
            <div class="form-actions">
              <button
                type="button"
                class="btn btn-danger"
                :disabled="writeBusy || hasPendingWrite || !permit || permit.status !== 'Active' || permit.permitId !== permitRevokeConfirm.permitId"
                @click="onConfirmRevokePermit"
              >确认撤销 凭证</button>
              <button type="button" class="btn" :disabled="writeBusy" @click="onCancelRevokePermit">取消</button>
            </div>
          </div>
          <div class="form-actions">
            <button
              type="button"
              class="btn btn-danger"
              :disabled="writeBusy || hasPendingWrite || permit.status !== 'Active'"
              @click="onAskRevokePermit"
            >撤销 凭证</button>
            <span v-if="permit.status !== 'Active'" class="hint-inline">当前 凭证 状态为 {{ permit.status }}，不开放撤销</span>
          </div>
          <div v-if="permitRevokeTx" class="tx-box">
            <div><span class="hint-inline">业务状态</span> <span class="badge" :class="permit.status === 'Revoked' ? 'tone-failed' : permit.status === 'Consumed' ? 'tone-neutral' : 'tone-completed'">{{ permit.status }}</span></div>
            <dl class="kv">
              <div><dt>交易状态</dt><dd>{{ txStatusText(permitRevokeTx) }}</dd></div>
              <div v-if="permitRevokeTx.txId"><dt>txId</dt><dd>{{ permitRevokeTx.txId }}</dd></div>
              <div v-if="permitRevokeTx.validationCode"><dt>validationCode</dt><dd>{{ permitRevokeTx.validationCode }}</dd></div>
              <div v-if="permitRevokeTx.replayed"><dt>replayed</dt><dd>是（未重复写入）</dd></div>
            </dl>
          </div>
        </div>
      </div>
      <p v-else class="empty-note">尚未发证。审批成功后仍需主管单独点击“显式发证”；GET 查询不会隐式发证。</p>
    </div>

    <div v-show="USE_MOCK || step === 'orders'" class="card">
      <div class="card-head">
        <h2>订单跟踪</h2>
        <span class="hint-inline">消费由 agent 服务完成；主管只做只读 GET</span>
      </div>
      <form class="form-row" @submit.prevent="onQueryExecution">
        <label class="field">
          <span>执行编号（比价 有 执行编号 时自动带入）</span>
          <input v-model="executionIdInput" name="executionId" autocomplete="off" placeholder="如 e_..." />
        </label>
        <button type="submit" class="btn btn-primary" :disabled="executionBusy || writeBusy">查询执行</button>
      </form>

      <p v-if="executionError" class="banner banner-error" role="alert">{{ executionError }}</p>
      <div v-if="execution" class="section-block">
        <div class="section-head">
          <h3>下单记录</h3>
          <span class="hint-inline">订单号={{ execution.orderId }}</span>
        </div>
        <dl class="kv">
          <div v-for="item in executionKvItems" :key="item.k">
            <dt>{{ fieldLabels[item.k] ?? item.k }}</dt>
            <dd>{{ item.v }}</dd>
          </div>
        </dl>
      </div>
      <p v-else class="empty-note">尚未查询执行。发证后刷新 比价，若 比价 返回 执行编号 会自动带入并查询执行。</p>

      <form class="form-row" @submit.prevent="onQueryOrder">
        <label class="field">
          <span>订单号（由执行结果带入，也可手工输入）</span>
          <input v-model="orderIdInput" name="orderId" autocomplete="off" placeholder="如 o_..." />
        </label>
        <button type="submit" class="btn btn-primary" :disabled="orderBusy || writeBusy">查询订单</button>
      </form>
      <p v-if="orderError" class="banner banner-error" role="alert">{{ orderError }}</p>
      <div v-if="order" class="section-block">
        <div class="section-head">
          <h3>订单信息</h3>
          <span class="badge" :class="order.status === 'Confirmed' ? 'tone-completed' : 'tone-waiting'">{{ orderStatusText }}</span>
        </div>
        <dl class="kv">
          <div v-for="item in orderKvItems" :key="item.k">
            <dt>{{ fieldLabels[item.k] ?? item.k }}</dt>
            <dd>{{ item.v }}</dd>
          </div>
          <div>
            <dt>supplierConfirmation</dt>
            <dd class="plain">{{ order.supplierConfirmation ? `${order.supplierConfirmation.confirmationId}（${order.supplierConfirmation.confirmTxId}）` : '尚未由供应商确认' }}</dd>
          </div>
        </dl>
        <div class="tx-box">
          <div><span class="hint-inline">业务状态</span> <span class="badge" :class="order.status === 'Confirmed' ? 'tone-completed' : 'tone-waiting'">{{ order.status }}</span></div>
          <dl class="kv">
            <div><dt>创建交易</dt><dd>{{ order.createTxId }}</dd></div>
            <div v-if="order.lastTxId"><dt>最后交易</dt><dd>{{ order.lastTxId }}</dd></div>
            <div><dt>供应商确认交易</dt><dd>{{ order.supplierConfirmation?.confirmTxId || '（尚未确认）' }}</dd></div>
          </dl>
        </div>
      </div>
      <p v-else class="empty-note">尚未查询订单。执行结果返回 订单号 后点击“查询订单”。</p>
    </div>
  </section>
</template>

