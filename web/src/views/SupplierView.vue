<script setup lang="ts">
import { readContext, writeContext } from '../api/session'
import { computed, onMounted, ref, onUnmounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import OrderSummary from '../components/OrderSummary.vue'
import { USE_MOCK } from '../api/config'
import { supplierApi } from '../api/supplier'
import { ApiError, type Order, type OrderVerification } from '../api/types'

const SESSION_KEY = 'chainpermit.supplier.session.v1'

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
  && verification.value?.sourceOrg === 'OrgS' && inputMatchesLoaded.value && !pendingConfirm.value
  && !loading.value && !confirming.value && !resolvingPending.value)

function describeError(err: unknown) {
  if (err instanceof ApiError && err.httpStatus === 403) return '当前身份无权查看这笔订单。'
  if (err instanceof ApiError && err.httpStatus === 404) return '本组织节点未找到对应记录。'
  if (err instanceof ApiError && err.code === 'PLAN_MISMATCH') return '订单与报价或链上审批记录不一致，请核对原始报价。'
  return '暂时无法核验，请稍后重试。'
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
    if (res.data.verification?.sourceOrg !== 'OrgS' || !res.data.verification.peerAlias ||
        !Number.isFinite(Date.parse(res.data.verification.checkedAt))) throw new Error()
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

    confirmNote.value = res.replayed ? '此单已接单，沿用原确认记录。' : '接单成功，订单已移入已确认列表。'
    if (!USE_MOCK && alive) void router.replace({ query:{ ...route.query, view:'confirmed' } })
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
  if (!USE_MOCK && pending.orderId !== orderId.value) {
    await router.push({ query: { ...route.query, order:pending.orderId } })
    return
  }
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

const route = useRoute()
const router = useRouter()
let alive = true
const asking = ref(false)
onUnmounted(()=>{ alive=false; orderSeq++ })
onMounted(() => {
  const session = readSession()
  pendingConfirm.value = session.pendingConfirm ?? null
  // 待查订单的原操作号保存在账号记录中；从列表“查询原结果”带入同一订单与操作号，只做查询。
  const operationId = String(route.query.operationId || '')
  if (pendingConfirm.value && pendingConfirm.value.orderId === route.query.order && operationId) {
    pendingConfirm.value = { ...pendingConfirm.value, operationId }
  }
  const target = String(route.query.order || session.pendingConfirm?.orderId || session.orderId || '')
  if (!target) return
  orderId.value = target
  if (pendingConfirm.value) {
    // 待查恢复：先按原操作号核对确认结果，再按原订单号只读回读，不自动重发确认。
    // 已有订单详情（刷新页面）时不重复查询操作号。
    if (!order.value || order.value.orderId !== pendingConfirm.value.orderId) void onResolvePending()
    return
  }
  // 刷新恢复只做查询：不重复确认，也不自动重发待查的确认请求。
  void loadOrder(target)
})
</script>
<template>
  <section class="order-page">
    <form v-if="USE_MOCK" @submit.prevent="onQuery">本地样例 <input v-model="orderId"><button>查询订单</button></form>
    <div class="view-title"><h1>订单核对</h1><button class="refresh" :disabled="loading||confirming||resolvingPending" @click="asking=false;onQuery()">重新核验</button></div>
    <p v-if="orderError" role="alert" class="banner banner-error">{{orderError}}</p>
    <p v-if="loading" role="status">正在从供应组织节点核验订单…</p>
    <div v-if="pendingConfirm && !confirming" class="banner banner-pending">有接单结果待核实，暂时不能重复提交。
      <button class="btn-link" :disabled="loading||resolvingPending" @click="onResolvePending">查询原结果</button>
    </div>
    <div v-if="pendingNote" role="status">
      {{pendingConfirm?'确认尚未核实，请稍后查询。':order?.status==='Confirmed'?'接单状态已更新。':'本次确认未生效，请核对订单后重试。'}}
      <details><summary>查看上次确认详情</summary>{{pendingNote}}</details>
    </div>
    <template v-if="order && verification && !loading">
      <OrderSummary :order="order" :node="verification.peerAlias" :time="verification.checkedAt" supplier/>
      <article class="sheet">
        <template v-if="order.status==='Confirmed'">
          <h2>已确认接单</h2><p>{{confirmNote || '供应组织已确认这笔订单，采购主管和审计员可查看结果。'}}</p>
          <details><summary>查看接单交易</summary>{{order.supplierConfirmation?.confirmTxId}}</details>
          <RouterLink class="back-link" to="/supplier?view=confirmed">查看已确认订单 →</RouterLink>
        </template>
        <template v-else>
          <h2>接单确认</h2>
          <p>请核对金额、交期和保修期。确认后，接单记录将写入许可链。</p>
          <div v-if="asking" class="notice">
            确认接收这笔 {{ (order.amount/100).toFixed(2) }} 元的订单？接单后无法在此撤销。
            <div class="tools"><button class="primary" :disabled="!canConfirm" @click="asking=false;onConfirm()">确认提交</button>
            <button class="refresh" @click="asking=false">取消</button></div>
          </div>
          <button v-else class="primary" :disabled="!canConfirm" @click="asking=true">{{confirming?'正在确认…':'确认接单'}}</button>
        </template>
      </article>
    </template>
  </section>
</template>
