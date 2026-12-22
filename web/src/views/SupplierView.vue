<script setup lang="ts">
import { readContext, writeContext } from '../api/session'
import { computed, onMounted, ref } from 'vue'
import { BASE_URLS, USE_MOCK } from '../api/config'
import { fetchHealth, type HealthResult } from '../api/health'
import { supplierApi } from '../api/supplier'
import { ApiError, type Order, type OrderVerification } from '../api/types'
import StatusBadge from '../components/StatusBadge.vue'

const SESSION_KEY = 'chainpermit.supplier.session.v1'

const health = ref<HealthResult | null>(null)
const healthError = ref('')
const checking = ref(false)

const orderId = ref('')
const order = ref<Order | null>(null)
const verification = ref<OrderVerification | null>(null)
const orderError = ref('')
const loading = ref(false)
const confirming = ref(false)
const confirmNote = ref('')
/** 确认结果待查时保留原订单号与原操作号；刷新后按原编号恢复，不自动重发确认。 */
const pendingConfirm = ref<{ orderId: string; operationId?: string } | null>(null)
const resolvingPending = ref(false)
const pendingNote = ref('')

// 慢响应不得覆盖更新的查询：每次查询递增序号，只有最新一次可以写回页面。
let orderSeq = 0

const loadedOrderId = computed(() => order.value?.orderId ?? '')
/** 输入框必须仍指向已核验的订单，避免把旧订单的确认发到新订单下。 */
const inputMatchesLoaded = computed(() => loadedOrderId.value !== '' && orderId.value.trim() === loadedOrderId.value)
/** 有待查的确认时不得再发起任何确认：先按原编号查清结果，避免同一订单重复写入。 */
const canConfirm = computed(() => order.value?.status === 'PendingSupplier'
  && inputMatchesLoaded.value && !pendingConfirm.value
  && !loading.value && !confirming.value && !resolvingPending.value)

async function onCheckHealth() {
  checking.value = true
  healthError.value = ''
  health.value = null
  try {
    const res = await fetchHealth('supplier')
    if (res.ok && res.data) {
      health.value = res.data
      healthError.value = ''
    } else if (res.data) {
      // 服务可达但关键依赖故障（A8 503）：展示服务返回的依赖明细，同时提示错误
      health.value = res.data
      healthError.value = res.message ?? '服务依赖故障'
    } else {
      health.value = null
      healthError.value = res.message ?? '健康检查失败'
    }
  } finally {
    checking.value = false
  }
}

function money(fen: number) {
  return `${(fen / 100).toFixed(2)} 元（${fen} 分）`
}

function describeError(err: unknown) {
  return err instanceof ApiError
    ? `${err.code}（HTTP ${err.httpStatus}）：${err.message}`
    : '供应商请求失败：未知错误'
}

/**
 * 契约 A2/A3：默认按结果未知保留待查，只有明确证明本次确认未生效的响应才解除占位。
 * - 409 + COMMIT_INVALID：已确认 INVALID，本次确认未生效；
 * - 503 + DEPENDENCY_UNAVAILABLE 且没有 transaction.status=UNKNOWN：确定未提交。
 * 交易状态为 VALID/UNKNOWN，或其他状态码、错误码组合都保留原编号。
 */
function confirmDefinitelyFailed(err: ApiError): boolean {
  if (err.pending || err.code === 'NETWORK_ERROR') return false
  const txStatus = err.transaction?.status
  if (txStatus === 'UNKNOWN' || txStatus === 'VALID') return false
  if (err.httpStatus === 409 && err.code === 'COMMIT_INVALID') return true
  if (err.httpStatus === 503 && err.code === 'DEPENDENCY_UNAVAILABLE') return true
  return false
}

interface SupplierSession {
  orderId?: string
  pendingConfirm?: { orderId: string; operationId?: string }
}

function readSession(): SupplierSession {
  try {
    const raw = readContext(SESSION_KEY)
    return raw ? (JSON.parse(raw) as SupplierSession) : {}
  } catch {
    return {}
  }
}

function saveSession() {
  const session: SupplierSession = { orderId: orderId.value.trim() || loadedOrderId.value }
  if (pendingConfirm.value) session.pendingConfirm = pendingConfirm.value
  writeContext(SESSION_KEY, JSON.stringify(session))
}

async function loadOrder(id: string): Promise<{ ok: boolean; order: Order | null }> {
  const seq = ++orderSeq
  loading.value = true
  orderError.value = ''
  confirmNote.value = ''
  try {
    const res = await supplierApi.getOrder(id)
    // 只采纳最新一次查询的响应，避免旧订单的晚到结果覆盖当前订单。
    // 响应订单号与状态由 API 边界核对（assertOrderOf），错单在这里已作为错误抛出。
    if (seq !== orderSeq) return { ok: false, order: null }
    order.value = res.data.order
    verification.value = res.data.verification
    // 以服务返回的实际订单号为准保存，刷新后按原 ID 恢复。
    orderId.value = res.data.order.orderId
    saveSession()
    // 业务状态已是 Confirmed 时待查记录随之确认，无需再查操作号。
    if (pendingConfirm.value?.orderId === res.data.order.orderId && res.data.order.status === 'Confirmed') {
      pendingConfirm.value = null
      saveSession()
    }
    return { ok: true, order: res.data.order }
  } catch (err) {
    if (seq !== orderSeq) return { ok: false, order: null }
    order.value = null
    verification.value = null
    orderError.value = describeError(err)
    return { ok: false, order: null }
  } finally {
    if (seq === orderSeq) loading.value = false
  }
}

async function onQuery() {
  const id = orderId.value.trim()
  if (!id) {
    orderError.value = 'INVALID_ARGUMENT：请先填写 orderId'
    return
  }
  if (confirming.value) return
  pendingNote.value = ''
  await loadOrder(id)
}

async function onConfirm() {
  const current = order.value
  if (!current) return
  // 输入框已指向别的订单时，先查询再确认，避免把旧订单的确认发出去。
  if (!inputMatchesLoaded.value) {
    orderError.value = 'INVALID_ARGUMENT：输入框的 orderId 与已核验订单不一致，请先查询当前订单'
    return
  }
  if (pendingConfirm.value) {
    orderError.value = `存在结果待查的确认（订单 ${pendingConfirm.value.orderId}）：请先按原编号查询确认结果，不要重复确认`
    return
  }
  // 与按钮共用同一条件：状态、输入一致性与各在途标记只在这里维护一次。
  if (!canConfirm.value) return
  confirming.value = true
  orderError.value = ''
  confirmNote.value = ''
  pendingNote.value = ''
  // 请求发出前先落盘原订单号：请求在途时刷新也能按原编号恢复，且不会重复确认。
  pendingConfirm.value = { orderId: current.orderId }
  saveSession()
  try {
    const res = await supplierApi.confirmOrder(current.orderId)
    // 响应必须是原订单且业务状态为 Confirmed；不符合契约时 API 边界已抛错，这里不再当作成功。
    order.value = res.data
    const confirmationId = res.data.supplierConfirmation?.confirmationId ?? ''
    confirmNote.value = res.replayed
      ? `该订单此前已确认，返回原确认记录：${confirmationId}（未重复写入）`
      : `确认成功：${confirmationId}`
    pendingConfirm.value = null
    saveSession()
  } catch (err) {
    // 非 ApiError（例如响应体缺字段导致的普通异常）同样按结果未知处理，不清待查占位。
    if (err instanceof ApiError && confirmDefinitelyFailed(err)) {
      // 契约 A2：确定 INVALID/未提交后先重读业务状态，再允许新尝试；回读失败则保留待查、不解锁。
      const failureText = describeError(err)
      const reload = await loadOrder(current.orderId)
      if (!reload.ok || !reload.order) {
        pendingConfirm.value = { orderId: current.orderId, operationId: err.operationId }
        saveSession()
        pendingNote.value = `确认未生效（${failureText}），但订单回读失败${orderError.value ? `（${orderError.value}）` : ''}：保留待查记录，暂不重新开放确认。`
        return
      }
      pendingConfirm.value = null
      saveSession()
      pendingNote.value = reload.order.status === 'Confirmed'
        ? `确认未生效（${failureText}），但订单当前为已确认，已按原订单号刷新，请人工核对。`
        : `确认未生效（${failureText}），订单仍为待确认，核对后可重新确认。`
    } else {
      // 结果未知：保留原订单号与原操作号，等用户按原操作号查询；
      // 契约要求 UNKNOWN 不得自动重新发送，因此这里不重试确认。
      pendingConfirm.value = {
        orderId: current.orderId,
        operationId: err instanceof ApiError ? err.operationId : undefined,
      }
      saveSession()
      pendingNote.value = `提交结果未确认：${describeError(err)}。请按原编号查询结果，不要重复确认。`
    }
  } finally {
    confirming.value = false
  }
}

/** 按原操作号（无操作号时按原订单号）核对确认结果；只用供应商会话，不代查他人操作。 */
async function onResolvePending() {
  const pending = pendingConfirm.value
  if (!pending || resolvingPending.value || confirming.value) return
  resolvingPending.value = true
  pendingNote.value = ''
  try {
    if (pending.operationId) {
      const op = await supplierApi.getOperation(pending.operationId)
      // 核对返回的确实是原操作号；resourceType/resourceId 若存在须指向本订单。
      // 契约 A2 中 requestId 是独立可选字段，不等于订单号，不能据此判断归属。
      if (op.data.operationId !== pending.operationId) {
        pendingNote.value = `查询返回的操作号 ${op.data.operationId} 与原操作号 ${pending.operationId} 不一致，请人工核对`
        return
      }
      if (op.data.resourceType && op.data.resourceType !== 'Order') {
        pendingNote.value = `操作 ${pending.operationId} 的资源类型为 ${op.data.resourceType}，不是订单确认，请人工核对`
        return
      }
      if (op.data.resourceId && op.data.resourceId !== pending.orderId) {
        pendingNote.value = `操作 ${pending.operationId} 属于 ${op.data.resourceId}，与待查订单 ${pending.orderId} 不一致，请人工核对`
        return
      }
      const status = op.data.status
      if (status === 'PENDING' || status === 'UNKNOWN') {
        pendingNote.value = `操作 ${pending.operationId} 仍为 ${status}，请稍后再查；不要重复确认。`
        return
      }
      if (status !== 'VALID' && status !== 'INVALID') {
        // 状态值不在契约取值内：不能当作任何确定结果，保留待查记录。
        pendingNote.value = `操作 ${pending.operationId} 的状态 ${String(status)} 不在契约取值内，请人工核对`
        return
      }
      // 无论 VALID 还是 INVALID，都要先成功回读原订单才更新页面与待查记录。
      const reload = await loadOrder(pending.orderId)
      if (!reload.ok || !reload.order) {
        pendingNote.value = `操作 ${pending.operationId} 为 ${status}，但订单回读失败${orderError.value ? `（${orderError.value}）` : ''}：保留原操作号，请稍后再查。`
        return
      }
      if (status === 'VALID' && reload.order.status === 'Confirmed') {
        pendingConfirm.value = null
        saveSession()
        pendingNote.value = `操作 ${pending.operationId} 已 VALID，订单已确认并刷新。`
        return
      }
      if (status === 'VALID') {
        // VALID 但业务状态仍待确认：可能本地关联未补齐，保留原操作号继续核对。
        pendingNote.value = `操作 ${pending.operationId} 已 VALID，但订单仍为待确认；保留原操作号，请稍后再查。`
        return
      }
      // INVALID 且已成功回读原订单：确认未生效，清除待查记录并允许人工决定是否重新确认。
      pendingConfirm.value = null
      saveSession()
      const code = op.data.validationCode ? `（${op.data.validationCode}）` : ''
      pendingNote.value = `操作 ${pending.operationId} 为 INVALID${code}，订单未确认；核对后可重新确认。`
      return
    }
    // 断连时没有操作号：按原订单号查询，用业务状态判断是否已生效。
    const reload = await loadOrder(pending.orderId)
    if (!reload.ok || !reload.order) {
      pendingNote.value = `订单回读失败${orderError.value ? `（${orderError.value}）` : ''}：保留原编号，请稍后再查。`
      return
    }
    if (reload.order.status === 'Confirmed') {
      pendingConfirm.value = null
      saveSession()
      pendingNote.value = '订单已确认，已按原订单号刷新。'
      return
    }
    pendingNote.value = '订单仍为待确认。连接中断时请求可能未生效，请稍后再查；确认记录保留。'
  } catch (err) {
    pendingNote.value = `查询确认结果失败：${describeError(err)}`
  } finally {
    resolvingPending.value = false
  }
}

onMounted(() => {
  const session = readSession()
  pendingConfirm.value = session.pendingConfirm ?? null
  if (!session.orderId) return
  orderId.value = session.orderId
  // 刷新恢复只做查询：不重复确认，也不自动重发待查的确认请求。
  void loadOrder(session.orderId)
})
</script>

<template>
  <section class="stack">
    <header class="page-head">
      <div>
        <h1>供应商工作台</h1>
        <p class="sub">按订单号核验采购订单，核验有效后再确认接单。真实模式由 OrgS 查询链上记录。</p>
      </div>
      <span v-if="USE_MOCK" class="mock-tag">mock 数据</span>
    </header>

    <div class="card">
      <h2>服务配置</h2>
      <dl class="kv" style="margin-top: 12px">
        <div>
          <dt>供应商 BASE_URL</dt>
          <dd>{{ BASE_URLS.supplier }}</dd>
        </div>
        <div>
          <dt>会话令牌</dt>
          <dd class="plain">占位配置（web/.env），不在页面展示密钥</dd>
        </div>
        <div>
          <dt>运行模式</dt>
          <dd class="plain">{{ USE_MOCK ? 'mock（前端本地样例）' : 'real（直连服务）' }}</dd>
        </div>
      </dl>
    </div>

    <div class="card">
      <div class="card-head">
        <h2>订单核验与确认</h2>
        <div class="actions">
          <button type="button" class="btn" :disabled="loading || confirming" @click="onQuery">查询订单</button>
          <button type="button" class="btn btn-primary" :disabled="!canConfirm" @click="onConfirm">确认接单</button>
        </div>
      </div>
      <div class="form-row">
        <label class="field">
          <span>orderId</span>
          <input
            v-model="orderId"
            name="supplierOrderId"
            placeholder="输入订单号；mock 可用 demo01_order"
            @keyup.enter="onQuery"
          />
        </label>
      </div>
      <p v-if="orderError" class="banner banner-error" role="alert">{{ orderError }}</p>
      <p v-if="pendingConfirm" class="banner banner-pending" role="status">
        确认结果待查：订单 {{ pendingConfirm.orderId }}<span v-if="pendingConfirm.operationId">，操作号 <span class="pending-op">{{ pendingConfirm.operationId }}</span></span>。<span v-if="confirming">确认请求在途，刷新会保留原编号。</span>请按原编号查询结果，不要重复确认。
        <button type="button" class="btn" :disabled="resolvingPending || confirming" @click="onResolvePending">查询确认结果</button>
      </p>
      <p v-if="pendingNote" class="banner" role="status">{{ pendingNote }}</p>
      <p v-if="confirmNote" class="banner" role="status">{{ confirmNote }}</p>
      <p v-if="order && !inputMatchesLoaded" class="banner banner-pending" role="status">
        输入框的 orderId 与已核验订单不一致：确认已禁用，请先查询当前订单。
      </p>
      <p v-if="!order && !orderError && !loading" class="empty-note">尚未查询。输入 orderId 后点“查询订单”。</p>

      <template v-if="order">
        <div class="section-block">
          <div class="section-head">
            <h3>业务状态</h3>
            <StatusBadge :status="order.status" />
          </div>
          <dl class="kv">
            <div><dt>orderId</dt><dd>{{ order.orderId }}</dd></div>
            <div><dt>金额</dt><dd>{{ money(order.amount) }}</dd></div>
            <div><dt>供应商</dt><dd>{{ order.supplierId }}</dd></div>
            <div><dt>商品 / 数量</dt><dd>{{ order.planSnapshot.productId }} × {{ order.planSnapshot.quantity }}</dd></div>
            <div><dt>报价版本</dt><dd>{{ order.planSnapshot.quoteId }} / {{ order.planSnapshot.quoteVersion }}</dd></div>
            <div><dt>executionId</dt><dd>{{ order.executionId }}</dd></div>
            <div><dt>permitId</dt><dd>{{ order.permitId }}</dd></div>
            <div v-if="order.supplierConfirmation">
              <dt>confirmationId</dt>
              <dd>{{ order.supplierConfirmation.confirmationId }}</dd>
            </div>
          </dl>
        </div>

        <div class="section-block">
          <div class="section-head"><h3>交易状态</h3></div>
          <dl class="kv">
            <div><dt>createTxId</dt><dd>{{ order.createTxId }}</dd></div>
            <div><dt>lastTxId</dt><dd>{{ order.lastTxId ?? '—' }}</dd></div>
            <div><dt>确认交易</dt><dd>{{ order.supplierConfirmation?.confirmTxId ?? '尚未确认' }}</dd></div>
          </dl>
          <p class="hint">业务状态与交易状态分开展示：链上交易有效不等于已接单，以业务状态为准。</p>
        </div>

        <div v-if="verification" class="section-block">
          <div class="section-head"><h3>核验来源</h3></div>
          <dl class="kv">
            <div><dt>来源组织</dt><dd>{{ verification.sourceOrg }}</dd></div>
            <div><dt>peer</dt><dd>{{ verification.peerAlias }}</dd></div>
            <div><dt>核验时间</dt><dd>{{ verification.checkedAt }}</dd></div>
          </dl>
        </div>
      </template>
    </div>

    <div class="card">
      <div class="card-head">
        <h2>健康检查</h2>
        <button type="button" class="btn" :disabled="checking" @click="onCheckHealth">检查服务健康</button>
      </div>
      <p v-if="healthError" class="banner banner-error" role="alert">{{ healthError }}</p>
      <template v-if="health">
        <dl class="kv">
          <div>
            <dt>service</dt>
            <dd>{{ health.service }}</dd>
          </div>
          <div>
            <dt>mode</dt>
            <dd>{{ health.mode }}</dd>
          </div>
          <div v-for="(dep, i) in health.dependencies" :key="i">
            <dt>依赖 {{ i + 1 }}</dt>
            <dd class="plain">{{ dep.status }}{{ dep.message ? `：${dep.message}` : '' }}</dd>
          </div>
        </dl>
        <p class="hint">mock 健康结果不代表账本可用（契约 A8）。</p>
      </template>
      <p v-else-if="!checking && !healthError" class="empty-note">尚未检查。点击“检查服务健康”验证可达性。</p>
    </div>
  </section>
</template>
