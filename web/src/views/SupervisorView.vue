<script setup lang="ts">
import DemandAssistant, { type Draft } from '../components/DemandAssistant.vue'
import InquiryReview from '../components/InquiryReview.vue'
import { productId, productName } from '../api/products'
import { requestJson } from '../api/http'
import { invalidateSession } from '../api/session'
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { agentApi, latestRun } from '../api/client'
import { AGENT_IDENTITY, USE_MOCK } from '../api/config'
import { deleteTask, procurementApi } from '../api/procurement'
import {
  ApiError, BUSINESS_ID_RE,
  type ApiSuccess, type Approval, type Execution, type Grant, type GrantInput, type Operation, type Order, type Permit, type Plan, type Run, type Task, type TaskInput, type Trace,
} from '../api/types'
import {
  clearSession, clearPendingWrite, confirmRun, discardAttempt, isUnconfirmedAttempt, recordAttemptOperation,
  restoreIds, saveApproval, saveAttempt, saveExecution, saveGrant, saveOrder, savePlan, saveTask, session,
  setPendingWrite, updatePendingWrite, type PendingWrite, type PendingWriteKind,
} from '../stores/session'

// 共享 fixture（shared/fixtures/procurement-v1.json）的 Task 默认值，用于 mock 演示。
// 金额单位为分。历史申请继续使用原有评审策略。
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
  ['review', '审核方案'], ['issue', '签发凭证'], ['orders', '订单跟踪'],
]
const step = ref(steps.find(([id]) => id === route.query.step)?.[0] ?? 'request')
const taskForm = reactive<TaskInput>({ ...DEFAULT_TASK })
if (!USE_MOCK && !session.taskId) {
  const suffix = crypto.randomUUID()
  taskForm.taskId = 'task_' + suffix
  taskForm.grantId = 'grant_' + suffix
}
const itemName = ref('')
function applyDemand(d: Draft) {
  itemName.value=d.itemName ?? ''
  budgetYuan.value=d.budgetYuan ?? ''
  Object.assign(taskForm,{
    quantity:d.quantity ?? '',maxDeliveryDays:d.maxDeliveryDays ?? '',
    minWarrantyMonths:d.minWarrantyMonths ?? '',specification:d.specification,priorities:d.priorities,
  })
}
const products = ref<Array<{productId:string; name:string}>>([])
const productsError = ref('')
const budgetYuan = ref((taskForm.budgetLimit / 100).toFixed(2))
if (!USE_MOCK && !session.taskId) {
  budgetYuan.value = ''
  Object.assign(taskForm, { quantity: '', maxDeliveryDays: '', minWarrantyMonths: '' })
}
function parseBudget() {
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
const supplierOptions = USE_MOCK ? ['supplier_01'] : ['supplier_01','supplier_02','supplier_03']
const selectedSuppliers = ref([...supplierOptions])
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
  if (data.runId !== runId || data.taskId !== taskIdInput.value) {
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
  if (!Number.isSafeInteger(quantity) || quantity < 1) return taskInputError('采购数量需为不小于 1 的整数')
  if (!Number.isSafeInteger(budgetLimit) || budgetLimit < 1) return taskInputError('预算至少为 0.01 元，最多两位小数')
  if (!Number.isSafeInteger(maxDeliveryDays) || maxDeliveryDays < 0) {
    return taskInputError('最长交期需为不小于 0 的整数')
  }
  if (!Number.isSafeInteger(minWarrantyMonths) || minWarrantyMonths < 0) {
    return taskInputError('最低保修期需为不小于 0 的整数')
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
    preference: USE_MOCK?'FASTEST_DELIVERY':'AI_REVIEW',
    ...(USE_MOCK?{}:{specification:taskForm.specification??'',priorities:taskForm.priorities??''}),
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
    itemName.value = productName(data.productId)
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

const editingTask = ref(false)
const deletingTask = ref(false)
const revokeBox = ref<HTMLElement>()
const draft = computed(()=>!!task.value && !grant.value && !session.grantId && !plan.value && !run.value)
function copyTask() {
  if (!task.value || locked.value || session.attempt) return
  const copy = task.value.taskId
  clearSession()
  void router.push({query:{view:'requests',detail:'1',step:'request',copy}})
}
async function removeTask() {
  if (!task.value || locked.value || session.attempt || (!draft.value && grant.value?.status!=='Revoked')) return
  const id=task.value.taskId
  taskBusy.value=true
  try {
    const result=await deleteTask(id)
    if (!alive || result.data.taskId!==id) return
    if (session.taskId===id) clearSession()
    await router.replace({query:{view:'requests'}})
  } catch {
    taskError.value='删除未完成，请刷新并核对授权状态。'
  } finally { taskBusy.value=false }
}
function editTask() {
  if (!task.value || !draft.value || locked.value) return
  deletingTask.value=false
  Object.assign(taskForm, task.value)
  budgetYuan.value = (task.value.budgetLimit / 100).toFixed(2)
  itemName.value = productName(task.value.productId)
  editingTask.value = true
}
async function onCreateTask() {
  if (taskBusy.value) return
  taskError.value = ''
  const input = readTaskInput()
  if (!input) return
  const seq = ++taskSeq
  taskBusy.value = true
  try {
    const res = await procurementApi.createTask(input, editingTask.value)
    if (seq !== taskSeq) return
    noteMode(res)
    if (applyTask(input.taskId, res.data)) editingTask.value = false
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
  if (task.value) await refresh()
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
    if (res.data.planSnapshot.taskId !== taskIdInput.value || res.data.planId !== id) {
      planError.value = `响应的 planId（${res.data.planId}）与请求（${id}）不一致，已忽略该响应`
      return
    }
    plan.value = res.data
    if (res.data.approvalId) approvalIdInput.value = res.data.approvalId
    else if (!approvalIdInput.value) approvalIdInput.value = newApprovalId()
    if (!restoring.value && res.data.approvalId && res.data.permitId && permit.value?.permitId !== res.data.permitId) {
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
  const suppliers = [...selectedSuppliers.value].sort()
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

async function onCreateGrant() {
  if (writeBusy.value) return
  const input = readGrantInput()
  if (!input) return
  await sendWrite('grant', input.grantId, input as unknown as Record<string, unknown>, false)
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
    order.value = data.order
    execution.value = data.execution
    executionError.value = ''
    executionIdInput.value = id
    saveExecution(id)
    // 通过主管有权调用的 GET /executions/:executionId 取得 orderId，再支持按 orderId 查询订单。
    const oid = data.order.orderId
    orderIdInput.value = oid
    saveOrder(oid)
    orderError.value = ''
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

function maybeLoadRunExecution() {
  const id = run.value?.executionId
  if (id && execution.value?.executionId !== id && !executionBusy.value) void loadExecution(id, false)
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
    if (!restoring.value && seq === querySeq) maybeLoadRunExecution()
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
  if (run.value?.runId !== runId || (run.value.status !== 'Running' && !(run.value.status === 'WaitingApproval' && permit.value?.status === 'Active' && active.value))) return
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
  triedLookup.value = false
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
  triedLookup.value = true
}

const hasAttempt = computed(() => isUnconfirmedAttempt())
const restoring = ref(false)
const unavailable = ref('')
const triedLookup = ref(false)
const checked = ref('')
const decision = ref<'approval' | 'permit' | ''>('')
const copied = ref('')
const snapshot = computed(() => plan.value?.planSnapshot)
const active = computed(() => grant.value?.status === 'Active' && grant.value.taskId === task.value?.taskId)
const locked = computed(() => restoring.value || writeBusy.value || hasPendingWrite.value || busy.value || taskBusy.value || !!unavailable.value)
const stage = computed(() => !task.value ? 'request' : order.value ? 'orders' : permit.value || approval.value ? 'issue'
  : plan.value ? 'review' : grant.value || run.value ? 'compare' : 'grant')
const position = (id: string) => steps.findIndex(([key]) => key === id)
const router = useRouter()
function go(id: string) {
  decision.value = ''
  step.value = id
  if (!USE_MOCK && alive) void router.replace({ query: { ...route.query, step: id } })
}
function example() {
  itemName.value = '键盘'
  taskForm.specification='有线键盘，供实验室使用，请说明型号及售后服务。'
  taskForm.priorities='夜间自习场景，重视静音和上门换新，兼顾总价。'
  Object.assign(taskForm, { quantity: 10, maxDeliveryDays: 3, minWarrantyMonths: 24 })
  budgetYuan.value = '2000'
}
async function create() {
  if (!itemName.value.trim() || productId(itemName.value).length > 96) {
    taskError.value = '请输入物品名称，最多 20 个汉字或 40 个英文字符'
    return
  }
  const name = itemName.value.trim().normalize('NFKC')
  taskForm.productId = productId(name)
  taskForm.requirementText = [`采购${name} ${taskForm.quantity} 件，总预算 ${budgetYuan.value} 元，${taskForm.maxDeliveryDays} 天内交付，保修至少 ${taskForm.minWarrantyMonths} 个月。`,
    taskForm.specification,taskForm.priorities].filter(Boolean).join('\n')
  await onCreateTask()
  if (task.value && !editingTask.value) go('grant')
}
async function authorize() {
  await onCreateGrant()
  if (active.value && task.value?.preference==='AI_REVIEW') {
    taskBusy.value=true
    try {
      await requestJson('/gateway/agent','/api/v1/tasks/'+task.value.taskId+'/publish',
        {method:'POST',headers:{'Content-Type':'application/json'},body:'{}'},'发布询价')
    } catch { taskError.value='已授权，请刷新并在智能比价页核对询价是否发布。' }
    finally { taskBusy.value=false }
  }
  if (grant.value) go('compare')
}
async function confirmDecision() {
  const action = decision.value
  decision.value = ''
  if (locked.value || !active.value || !canApprove.value) return
  if (action === 'approval' && !approval.value) {
    await onCreateApproval()
    if (approval.value) go('issue')
  } else if (action === 'permit' && approval.value && !permit.value) {
    await onIssuePermit()
  }
}
type Quote = Omit<Plan['planSnapshot'], 'taskId' | 'grantId' | 'schemaVersion'>
const quotes = computed(() => {
  const items = traces.value.find(item => Array.isArray(item.output.quotes))?.output.quotes
  return Array.isArray(items) ? items as Quote[] : []
})
function failures(q: Quote) {
  const t = task.value
  if (!t) return ['需求待核实']
  return [q.productId !== t.productId && '商品不符', q.quantity !== t.quantity && '数量不符',
    q.amount > t.budgetLimit && '超出预算 ' + money(q.amount - t.budgetLimit),
    q.deliveryDays > t.maxDeliveryDays && '交期超出 ' + (q.deliveryDays - t.maxDeliveryDays) + ' 天',
    q.warrantyMonths < t.minWarrantyMonths && '保修少 ' + (t.minWarrantyMonths - q.warrantyMonths) + ' 个月',
    grant.value && !grant.value.allowedSuppliers.includes(q.supplierId) && '供应商未授权'].filter(Boolean)
}
const canApprove = computed(() => !!snapshot.value && !failures(snapshot.value).length &&
  snapshot.value.taskId === task.value?.taskId && snapshot.value.grantId === grant.value?.grantId &&
  !plan.value?.operationId && (!approval.value || approval.value.planHash === plan.value?.planHash))
const error = computed(() => [taskError,grantError,planError,approvalError,permitError,executionError,orderError,
  grantRevokeError,permitRevokeError,errorMsg,pollError].map(item => item.value).filter(Boolean).join(' / '))
const humanError = computed(() => {
  const msg = error.value
  if (/403|FORBIDDEN/.test(msg)) return '当前主管没有这笔业务的操作权限。'
  if (/401|UNAUTHENTICATED/.test(msg)) return '登录已过期，请重新登录。'
  if (/404|NOT_FOUND/.test(msg)) return '暂未查到关联记录，请先刷新核实。'
  if (/NETWORK_ERROR|503/.test(msg)) return '服务暂时不可用，请稍后刷新原申请。'
  return /[a-zA-Z]/.test(msg) ? '本次操作未能核实，请刷新后检查原记录。' : msg
})
async function refresh() {
  if (restoring.value || writeBusy.value || busy.value) return
  restoring.value = true
  unavailable.value = ''
  decision.value = ''
  try {
    if (session.write) await resolvePendingWrite()
    const ids = restoreIds()
    const id = session.taskId || ids?.taskId
    if (!id || !alive) return
    await loadTask(id)
    if (!alive || !task.value) return
    const t = task.value
    if (!session.write && !USE_MOCK && !session.grantId) {
      try {
        const g = (await procurementApi.getGrant(t.grantId)).data
        if (!alive) return
        if (g.taskId !== id || g.grantId !== t.grantId) throw new Error()
        grant.value = g
        saveGrant(t.grantId)
      } catch (err) {
        if (!(err instanceof ApiError && err.httpStatus === 404)) throw err
      }
    } else if (session.grantId) await loadGrant(session.grantId, false)
    if (!alive) return
    let runId = ids?.runId
    if (!runId && grant.value) {
      try { runId = (await latestRun(id))?.runId }
      catch { unavailable.value = '比价服务暂时不可用，已暂停新操作。' }
    }
    if (!alive) return
    if (runId) {
      runIdInput.value = runId
      await refreshRun(runId)
      triedLookup.value = true
    }
    if (!alive) return
    const planId = run.value?.planId || session.planId
    if (planId) await loadPlan(planId, false)
    if (!alive) return
    const approvalId = plan.value?.approvalId || session.approvalId
    if (approvalId) {
      await loadApproval(approvalId, false)
      if (alive && plan.value?.permitId && !permitQueryBlocked.value) await loadPermitByApproval(approvalId, false)
    }
    if (!alive) return
    const exec = permit.value?.executionId || run.value?.executionId || session.executionId
    if (exec) await loadExecution(exec, false)
    if (!alive) return
    if (session.orderId) await loadOrder(session.orderId)
    if (alive) go(stage.value)
  } catch {
    unavailable.value = '无法核实原授权或比价进度，请刷新后再操作。'
  } finally {
    restoring.value = false
  }
}
watch(() => run.value?.planId, id => {
  if (id && !restoring.value) void loadPlan(id, false, run.value?.runId)
})
watch(() => run.value?.executionId, id => {
  if (id && !restoring.value && approval.value) void loadPermitByApproval(approval.value.approvalId, false)
})
watch(()=>grant.value?.status, status=>{
  if(status==='Revoked' && task.value?.preference==='AI_REVIEW')
    void requestJson('/gateway/agent','/api/v1/tasks/'+task.value.taskId+'/close',
      {method:'POST',headers:{'Content-Type':'application/json'},body:'{}'},'关闭询价')
      .catch(()=>{taskError.value='授权已撤销，未能确认询价关闭，请重新进入申请。'})
})
watch(order, value => {
  if (value) {
    checked.value = new Date().toLocaleString('zh-CN')
    if (!restoring.value && step.value === 'issue') go('orders')
  }
})
watch(() => permit.value?.status, status => {
  if (status === 'Active' && run.value) schedulePoll(run.value.runId)
})
async function copyOrder() {
  if (!order.value) return
  try {
    await navigator.clipboard.writeText(order.value.orderId)
    copied.value = '已复制'
  } catch { copied.value = '请选中订单号手动复制' }
}
onMounted(() => {
  if (!USE_MOCK) void requestJson<{items:Array<{productId:string;name:string}>}>('/gateway/supplier','/api/v1/products',{method:'GET'},'商品目录')
    .then(res=>{if(alive)products.value=res.data.items})
    .catch(()=>{if(alive)productsError.value='暂时无法读取供应商商品目录，可填写需求后稍后刷新。'})
  alive = true
  const { copy, action } = route.query
  if (!USE_MOCK && typeof copy==='string' && !session.taskId) {
    restoring.value=true
    void procurementApi.getTask(copy).then(({data:t})=>{
      if (!alive || t.taskId!==copy) return
      itemName.value=productName(t.productId)
      budgetYuan.value=(t.budgetLimit/100).toFixed(2)
      taskForm.specification=t.specification
      taskForm.priorities=t.priorities
      taskForm.quantity=t.quantity
      taskForm.maxDeliveryDays=t.maxDeliveryDays
      taskForm.minWarrantyMonths=t.minWarrantyMonths
    }).catch(()=>{taskError.value='无法读取原需求，请返回申请列表重试。'})
      .finally(()=>{restoring.value=false})
    return
  }
  void refresh().then(()=>{
    if (!alive || locked.value || !task.value || session.attempt) return
    if (action==='edit') editTask()
    if (action==='delete') deletingTask.value=true
    if (action) void router.replace({query:{...route.query,action:undefined}})
  })
})
function supplierName(id: string) { return id.replace(/^supplier_/, '供应商 ') }
function matches(q: Quote) { return q.quoteId === snapshot.value?.quoteId && q.quoteVersion === snapshot.value.quoteVersion }
const constraints = computed(() => {
  const names: Record<string,string> = { productId:'商品',quantity:'数量',budgetLimit:'预算',maxDeliveryDays:'交期',minWarrantyMonths:'保修期' }
  const reasons = run.value?.unmetConstraints?.map(key => names[key]).filter(Boolean)
  return reasons?.length ? '涉及条件为' + reasons.join('、') + '。' : '未取得匹配报价。'
})
const rationale = computed(() => {
  const q = snapshot.value
  const full = plan.value?.rationale?.trim() ?? ''
  if (!q) return full
  const prefix = `推荐 ${q.quoteId} ${q.quoteVersion}，总价 ${q.amount} 分，${q.deliveryDays} 天到货，保修 ${q.warrantyMonths} 个月。`
  return full.startsWith(prefix) ? full.slice(prefix.length).trim() : full
})
const verified = computed(() => {
  const g = grant.value, a = approval.value, p = permit.value, e = execution.value, o = order.value
  return !!(g && a && p && e && o && plan.value && p.status === 'Consumed' &&
    g.taskId === task.value?.taskId && g.agentIdentity === p.agentIdentity && p.agentIdentity === e.callerIdentity &&
    g.grantId === a.grantId && a.grantId === p.grantId && p.grantId === e.grantId &&
    a.approvalId === p.approvalId && p.approvalId === e.approvalId &&
    e.permitId === p.permitId && p.permitId === o.permitId && p.executionId === e.executionId &&
    e.executionId === o.executionId && e.orderId === o.orderId && p.amount === a.amount && a.amount === o.amount &&
    a.planHash && [plan.value,p,e,o].every(item => item.planHash === a.planHash))
})
const evidence = computed(() => [
  ['采购申请',task.value?.taskId],['智能体运行',run.value?.runId],['授权编号',grant.value?.grantId],
  ['授权主体',grant.value?.principalId],['授权交易',grant.value?.createTxId],['绑定智能体',grant.value?.agentIdentity],['授权撤销交易',grant.value?.status==='Revoked' && grant.value.lastTxId],
  ['允许供应商',grant.value?.allowedSuppliers.join('、')],['报价编号',snapshot.value?.quoteId],['报价版本',snapshot.value?.quoteVersion],
  ['方案编号',plan.value?.planId],['方案摘要',plan.value?.planHash],['审批人',approval.value?.approverIdentity],
  ['审批编号',approval.value?.approvalId],['审批交易',approval.value?.createTxId],['审批摘要',approval.value?.planHash],['凭证编号',permit.value?.permitId],
  ['签发交易',permit.value?.createTxId],['凭证摘要',permit.value?.planHash],['凭证撤销交易',permit.value?.status==='Revoked' && permit.value.lastTxId],['实际执行人',execution.value?.callerIdentity],
  ['执行编号',execution.value?.executionId],['消费交易',execution.value?.consumeTxId],['订单交易',order.value?.createTxId],['订单摘要',order.value?.planHash],
  ['接单身份',order.value?.supplierConfirmation?.supplierIdentity],['接单交易',order.value?.supplierConfirmation?.confirmTxId],
].filter(([,value]) => value))
onUnmounted(() => {
  alive = false
  // 离页后旧页面仍可能收到晚到响应：使本页会话代际过期，旧数据不得再写页面或账号记录。
  invalidateSession()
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
  <section class="wizard">
    <nav aria-label="采购流程">
      <button v-for="([id,label],i) in steps" :key="id" :disabled="restoring || position(id)>position(stage)"
        :aria-current="step===id?'step':undefined" @click="go(id)"><b>{{ i+1 }}</b>{{ label }}</button>
    </nav>
    <p v-if="USE_MOCK || lastMetaMode==='mock'" class="warn">模拟环境 · 本页结果不能作为链上交易证明</p>
    <article v-if="pendingWrite" class="warn">
      <h3>上次操作待核实</h3>已保留原请求，刷新只查询结果。
      <button :disabled="writeBusy" @click="resolvePendingWrite">查询原结果</button>
      <button v-if="canRetryWrite(pendingWrite)" :disabled="writeBusy" @click="onRetryWrite">按原参数重试</button>
      <button v-if="pendingWrite.status==='invalid' && pendingWrite.readbackOk" :disabled="writeBusy" @click="onDiscardWrite">放弃无效请求</button>
      <p v-if="revokeRetryConfirm">确认再次撤销原对象？<button @click="onConfirmRetryWrite">确认重试</button><button @click="onCancelRetryWrite">取消</button></p>
    </article>
    <div v-if="error || unavailable" role="alert" class="warn">{{ unavailable || humanError }}
      <button v-if="session.taskId" @click="refresh">刷新原申请</button>
      <button v-else-if="taskError && !taskBusy" @click="onQueryTask">查询提交结果</button>
      <details v-if="error"><summary>故障详情</summary>{{ error }}</details>
    </div>
    <p v-if="writeBusy" role="status">正在核实交易结果，请勿重复提交…</p>
    <p v-if="restoring">正在核对需求、授权与办理进度…</p>
    <form v-else-if="editingTask || (!task && !session.taskId)" @submit.prevent="create">
      <p v-if="route.query.copy && !editingTask">已复制原需求。保存后生成新的申请，原授权和订单不受影响。</p>
      <header><h2>{{ editingTask?'修改采购需求':'填写采购需求' }}</h2><button type="button" class="refresh" @click="example">填入演示样例</button></header>
      <p>可直接填写需求，无需等待供应商上架。先保存草稿，确认邀请范围后再发布。</p>
      <DemandAssistant v-if="!USE_MOCK" @apply="applyDemand"/>
      <div class="fields">
        <label>采购物品<input required v-model.trim="itemName" list="products" maxlength="40" placeholder="例如显示器、打印纸"></label>
        <datalist id="products"><option v-for="p in products" :key="p.productId" :value="p.name"/></datalist>
        <label>采购数量（件）<input required type="number" min="1" v-model.number="taskForm.quantity"></label>
        <label>总预算（元）<input required inputmode="decimal" v-model.trim="budgetYuan" placeholder="最多两位小数"></label>
        <label>最长交期（天）<input required type="number" min="0" v-model.number="taskForm.maxDeliveryDays"></label>
        <label>最低保修期（个月）<input required type="number" min="0" v-model.number="taskForm.minWarrantyMonths"></label>
      </div>
      <div v-if="!USE_MOCK" class="fields">
        <label>公开规格与使用要求<textarea maxlength="800" v-model.trim="taskForm.specification" placeholder="受邀供应商可见，例如型号、接口、售后要求。请勿填写预算。"></textarea></label>
        <label>内部采购偏好<textarea maxlength="800" v-model.trim="taskForm.priorities" placeholder="仅用于评审。例如夜间自习室优先考虑静音，愿意为上门服务适当增加成本。"></textarea></label>
      </div>
      <p v-if="productsError" role="status">{{productsError}}</p>
      <p v-else>供应商可见物品、数量、交付和保修要求、公开规格。预算与内部偏好不向供应商展示。</p>
      <footer><button type="button" v-if="editingTask" :disabled="locked" @click="editingTask=false;taskError=''">取消修改</button><button class="primary" :disabled="locked">{{ taskBusy?'保存中…':editingTask?'保存修改':'保存需求，设置权限' }}</button></footer>
    </form>
    <template v-else-if="task">
      <header class="strip"><strong>{{ productName(task.productId) }} × {{ task.quantity }} 件</strong><span>预算 {{ money(task.budgetLimit) }}</span>
        <span>{{ task.maxDeliveryDays }} 天内交付</span><span>保修至少 {{ task.minWarrantyMonths }} 个月</span>
        <template v-if="!USE_MOCK && !session.attempt">
          <button v-if="draft" class="refresh" :disabled="locked" @click="editTask">修改需求</button>
          <button v-else class="refresh" :disabled="locked" @click="copyTask">复制修改</button>
          <button v-if="!order && !execution" class="remove-task" :disabled="locked" @click="deletingTask=true">删除需求</button>
        </template>
        <button class="refresh" :disabled="busy || writeBusy" @click="refresh">刷新进度</button></header>
      <article v-if="deletingTask && !order && !execution" class="warn">
        <h3>删除需求 · {{ productName(task.productId) }} × {{ task.quantity }}</h3>
        <template v-if="draft || grant?.status==='Revoked'">
          <p>{{ draft?'删除后无法恢复这份未授权的需求。':'该授权已撤销。此操作从申请列表移除需求，保留历史记录供审计。' }}</p>
          <button class="remove-task" :disabled="locked" @click="removeTask">确认删除</button>
        </template>
        <template v-else>
          <p>已授权的需求不能直接删除。请先在下方「许可链核对」撤销授权，核实后再确认删除。</p>
          <button v-if="active" :disabled="locked" @click="onAskRevokeGrant(); $nextTick(()=>revokeBox?.scrollIntoView({block:'center'}))">前往撤销授权</button>
        </template>
        <button :disabled="locked" @click="deletingTask=false;onCancelRevokeGrant()">取消删除</button>
      </article>
      <article v-if="step==='request'">
        <h2>需求已保存</h2><p>{{ task.requirementText }}</p><button class="primary" @click="go(stage)">继续办理</button>
      </article>
      <article v-else-if="step==='grant'">
        <h2>{{ grant ? '采购授权' : '设置采购权限' }}</h2>
        <p>默认邀请全部准入供应商，可按需取消勾选。授权后将发布询价，下单仍需主管审批和签发凭证。</p>
        <div class="facts">
          <span>供应商范围<strong>{{ (grant?.allowedSuppliers ?? selectedSuppliers).map(supplierName).join('、') || '请选择供应商' }}</strong></span>
          <span>授权上限 · 沿用预算<strong>{{ money(grant?.budgetLimit ?? task.budgetLimit) }}</strong></span>
          <span>允许动作<strong>仅创建订单</strong></span><span>绑定身份<strong>采购组织 · 采购智能体</strong></span>
        </div>
        <fieldset v-if="!grant" :disabled="locked" class="supplier-options">
          <legend>允许参与比价和下单的供应商</legend>
          <label v-for="id in supplierOptions" :key="id"><input type="checkbox" v-model="selectedSuppliers" :value="id"> {{ supplierName(id) }}</label>
        </fieldset>
        <button v-if="!grant" class="primary" :disabled="!selectedSuppliers.length || locked || !!grantError && !!session.grantId" @click="authorize">{{task.preference==='AI_REVIEW'?'确认授权并发布询价':'确认授权'}}</button>
        <button v-else-if="active" class="primary" @click="go('compare')">查看智能比价</button>
      </article>
      <article v-else-if="step==='compare'">
        <InquiryReview v-if="task.preference==='AI_REVIEW' && active && !plan" :task="task" :locked="locked" :ready="!!run&&run.status!=='Failed'" @submit="onStart"/>
        <header v-else><h2>智能比价</h2><span v-if="tracesLoading">正在读取报价…</span></header>
        <template v-if="!run && task.preference!=='AI_REVIEW'">
          <p>开始比价将调用真实模型。系统先按需求筛选并排序，再由模型说明推荐理由。此步骤不会下单。</p>
          <button v-if="hasAttempt" :disabled="busy" @click="onRestore">查询原比价结果</button>
          <button class="primary" :disabled="locked || !active || !!session.planId || (hasAttempt && !triedLookup)" @click="onStart">{{ busy?'正在启动…':hasAttempt?'按原参数重试':'开始比价' }}</button>
        </template>
        <p v-else-if="run?.status==='Running' && !plan" role="status">正在核对报价并提交方案，页面会自动更新。</p>
        <p v-if="run?.status==='NoSolution'" class="warn">没有符合全部条件的报价。{{ constraints }} 请返回工作台新建申请调整需求。</p>
        <p v-if="run?.status==='Failed'" class="warn">智能体运行异常，请刷新核对结果后再处理。</p>
        <div v-if="quotes.length" class="scroll"><table>
          <thead><tr><th>报价</th><th>单价</th><th>总价</th><th>交期</th><th>保修</th><th>条件核对</th></tr></thead>
          <tbody><tr v-for="(q,i) in quotes" :key="i" :class="{chosen:matches(q)}">
            <td>{{ supplierName(q.supplierId) }} · {{ i+1 }}</td><td>{{ money(q.unitPrice) }}</td><td>{{ money(q.amount) }}</td>
            <td>{{ q.deliveryDays }} 天</td><td>{{ q.warrantyMonths }} 个月</td>
            <td>{{ failures(q).join('、') || (matches(q)?'已选 · 全部满足':'全部满足') }}</td>
          </tr></tbody>
        </table></div>
        <p v-else-if="plan && !tracesLoading">此记录没有完整报价明细，仅展示已保存的方案。</p>

        <button v-if="plan" class="primary" @click="go('review')">核对所选方案</button>
      </article>
      <article v-else-if="(step==='review'||step==='issue') && snapshot && plan">
        <h2>{{ step==='review'?'审核所选方案':permit?'一次性下单凭证':'已批准，待签发' }}</h2>
        <div class="facts"><span>{{ supplierName(snapshot.supplierId) }} · {{ snapshot.quantity }} 件<strong>{{ money(snapshot.amount) }}</strong></span>
          <span>预算结余<strong>{{ money(task.budgetLimit-snapshot.amount) }}</strong></span>
          <span>交付 / 保修<strong>{{ snapshot.deliveryDays }} 天 / {{ snapshot.warrantyMonths }} 个月</strong></span>
          <span>条件核对<strong>{{ failures(snapshot).join('、') || '全部满足' }}</strong></span></div>
        <template v-if="step==='review'">
          <p>批准只确认当前报价版本、数量和金额。此时智能体仍不能下单。</p>
          <button v-if="approval" class="primary" @click="go('issue')">查看凭证状态</button>
          <button v-else-if="!decision" class="primary" :disabled="locked || !active || !canApprove || !!plan.approvalId" @click="decision='approval'">批准方案</button>
        </template>
        <template v-else>
          <p v-if="!permit">尚未签发下单凭证。签发后，绑定的智能体可以按已批准方案自动下单一次。</p>
          <button v-if="!permit && !decision" class="primary" :disabled="locked || !canApprove || !active || !!plan.permitId || !approval" @click="decision='permit'">签发一次性下单凭证</button>
          <p v-if="permit?.status==='Active'" role="status">{{ run?.status==='Failed'?'执行异常，请刷新核实。':active?'凭证已签发，等待智能体执行…':'授权已撤销，无法继续下单。' }}</p>
          <button v-if="!USE_MOCK && permit?.status==='Active' && active && run?.status==='WaitingApproval'" class="refresh" :disabled="locked" @click="onStart">唤醒原任务继续执行</button>
          <p v-if="permit?.status==='Revoked'">凭证已撤销，不能再使用。</p>
          <p v-if="permit?.status==='Consumed'">凭证已使用，不能重复下单。</p>
          <button v-if="order" class="primary" @click="go('orders')">查看订单</button>
        </template>
        <div v-if="decision" class="warn" role="group">
          <strong>请确认 · {{ supplierName(snapshot.supplierId) }}，{{ productName(snapshot.productId) }} {{ snapshot.quantity }} 件，共 {{ money(snapshot.amount) }}</strong>
          <p>{{ decision==='approval'?'本次仅批准方案，不签发凭证。':'确认后智能体可立即下单，已生成的订单无法通过撤销凭证取消。' }}</p>
          <button class="primary" :disabled="locked" @click="confirmDecision">{{ decision==='approval'?'确认批准':'确认签发' }}</button>
          <button @click="decision=''">取消</button>
        </div>
      </article>
      <article v-else-if="step==='orders' && order">
        <header><h2>已下单 · {{ order.status==='Confirmed'?'供应商已确认':'待供应商确认' }}</h2><strong>{{ money(order.amount) }}</strong></header>
        <p>{{ supplierName(order.supplierId) }} · {{ permit?.status==='Consumed'?'一次性凭证已使用':'凭证状态待核实' }}</p>
        <div class="strip">订单号 <code>{{ order.orderId }}</code><button class="refresh" @click="copyOrder">{{ copied || '复制订单号' }}</button></div>
        <p v-if="run?.status==='Completed'">智能体完成时间 {{ new Date(run.updatedAt).toLocaleString('zh-CN') }}</p>
        <p>最近查询时间 {{ checked }} · 供应商接单后点击刷新进度。交易时间以审计历史为准。</p>
      </article>
      <p v-else>正在核实关联记录，请刷新进度。</p>
      <article v-if="plan && ['compare','review','issue','orders'].includes(step)" class="reason">
        <h2>{{ USE_MOCK?'方案说明':'AI 推荐理由' }}</h2>
        <p v-if="task.preference==='AI_REVIEW'">模型比较合格报价，主管确认最终选择，审批和签发仍需分别办理。</p>
        <p v-else>历史方案按交期、总价依次排序，模型仅解释排序结果。</p>
        <div v-if="rationale" style="white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.8">{{ rationale }}</div>
        <p v-else>此方案没有保存额外的模型解释。</p>
      </article>
      <article v-if="grant" class="proof">
        <header><h3>许可链核对</h3><strong>{{ active?'授权有效':'授权已撤销' }}</strong></header>
        <p>采购组织的主管负责授权与审批，智能体使用自己的身份提交订单。</p>
        <div class="facts">
          <span>采购组织 · 主管<strong>{{ approval?'已批准方案':active?'已授权，未审批':'已撤销授权' }}</strong></span>
          <span>采购组织 · 智能体<strong>{{ execution?'已执行下单':permit?.status==='Active' && active?'已获一次下单权限':'无可用下单凭证' }}</strong></span>
          <span>供应组织 · 接单人<strong>{{ order ? order.status==='Confirmed'?'已确认接单':'待确认接单':'尚未生成订单' }}</strong></span>
        </div>
        <p>网络策略要求采购、供应两方节点共同背书。背书验证交易规则，供应商接单还需要单独提交确认。审计组织可从自己的节点核查记录。</p>
        <div v-if="execution && order" :class="verified?'chosen':'warn'">{{ verified?'已核对 · 执行身份与授权一致，审批、凭证和订单的方案摘要一致，凭证已使用。':'关联记录尚未核对通过，请刷新后检查链上详情。' }}</div>
        <p v-if="order && execution && execution.consumeTxId && order.createTxId === execution.consumeTxId">凭证消费与订单创建属于同一笔交易 · {{ execution.consumeTxId.slice(0,12) }}…</p>
        <details><summary>链上详情与业务编号</summary>
          <dl><template v-for="[label,value] of evidence" :key="label"><dt>{{ label }}</dt><dd>{{ value }}</dd></template></dl>
        </details>
        <template v-if="!order && permit?.status!=='Consumed'">
          <button v-if="active && !grantRevokeConfirm" :disabled="locked" @click="onAskRevokeGrant">撤销授权</button>
          <button v-if="permit?.status==='Active' && !permitRevokeConfirm" :disabled="locked" @click="onAskRevokePermit">撤销未使用凭证</button>
          <div v-if="grantRevokeConfirm" ref="revokeBox" class="warn">撤销后将阻止此授权下的新执行，已生成订单不受影响。
            <button :disabled="locked" @click="onConfirmRevokeGrant">确认撤销授权</button><button @click="onCancelRevokeGrant">取消</button></div>
          <div v-if="permitRevokeConfirm" class="warn">撤销后此凭证无法再下单，若已被使用则无法撤回订单。
            <button :disabled="locked" @click="onConfirmRevokePermit">确认撤销凭证</button><button @click="onCancelRevokePermit">取消</button></div>
        </template>
      </article>
    </template>
  </section>
</template>

<style scoped>
textarea{display:block;width:100%;min-height:95px;resize:vertical;border:1px solid var(--border);border-radius:8px;padding:10px;margin-top:8px;font:inherit}
.supplier-options{display:flex;gap:18px;flex-wrap:wrap;border:1px solid var(--border);border-radius:10px;padding:16px;margin:16px 0}
.supplier-options input{display:inline;width:auto;margin:0;accent-color:#2454aa}
.wizard {display:grid;gap:18px;min-width:0;grid-template-columns:minmax(0,1fr);line-height:1.65;overflow-wrap:anywhere}
nav,article,form,.strip{background:white;border:1px solid var(--border);border-radius:14px}
nav,.strip,header,footer{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
nav{padding:10px;gap:6px}
.wizard nav button{flex:1;white-space:nowrap;font-weight:600;font-size:14px;padding:10px 6px;border-radius:9px}
nav b{border-radius:50%;background:#eef3f6;color:#526675;width:24px;line-height:24px}
.wizard nav button[aria-current],.chosen{background:var(--accent-soft);color:var(--accent)}
nav [aria-current] b{background:var(--accent);color:white}
article,form{padding:clamp(18px,3vw,34px)}
.strip{padding:14px 20px}
.strip button{margin-left:auto}
header{justify-content:space-between}
h2,h3{margin:0;letter-spacing:0}
p,dt,.facts span{color:var(--text-muted);font-size:14px}
p{margin:12px 0 20px}
.fields,.facts{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,205px),1fr));gap:18px;margin:22px 0}
.fields{grid-template-columns:repeat(2,minmax(0,1fr))}
label{font-size:14px;font-weight:600}
input,select{display:block;width:100%;border:1px solid #cddbe0;border-radius:8px;padding:10px 12px;background:white;color:inherit;font:inherit;margin-top:7px}
input:focus,select:focus{outline:2px solid var(--accent)}
footer{border-top:1px solid var(--border);padding-top:20px;justify-content:flex-end}
.facts span{padding:16px;background:#f5f8fa;border-radius:9px}
.facts strong{display:block;font-size:18px;color:var(--text);margin-top:6px}
.warn,.proof .chosen{padding:14px 18px;border-radius:10px}
.warn{background:#fff5e4;color:#834400}
.wizard button:not(.primary):not(.refresh){padding:9px 12px}
.scroll{overflow:auto}
table{width:100%;white-space:nowrap;border-collapse:collapse;font-size:14px}
th,td{text-align:left;padding:12px;border-bottom:1px solid var(--border)}
th{background:#f5f8fa}
details{margin:14px 0 0;border-top:1px solid var(--border);padding-top:14px;font-size:14px}
summary{cursor:pointer;font-weight:600}
dl{display:grid;grid-template-columns:108px minmax(0,1fr);gap:10px}
dd{margin:0;font-family:monospace;user-select:all}
.proof header strong{color:var(--accent)}
.proof button{color:#9d3a21;margin-top:12px}
@media(max-width:720px){
.fields,.facts{grid-template-columns:1fr;gap:12px}
.wizard nav button{flex:1 1 42%;justify-content:start}
.strip{gap:8px 14px;font-size:14px}
}
</style>

