<script setup lang="ts">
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

const canConfirm = computed(() => order.value?.status === 'PendingSupplier')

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

function saveOrderId(id: string) {
  localStorage.setItem(SESSION_KEY, JSON.stringify({ orderId: id }))
}

function savedOrderId(): string {
  try {
    const raw = localStorage.getItem(SESSION_KEY)
    const parsed = raw ? (JSON.parse(raw) as { orderId?: string }) : null
    return parsed?.orderId ?? ''
  } catch {
    return ''
  }
}

async function loadOrder(id: string) {
  loading.value = true
  orderError.value = ''
  confirmNote.value = ''
  try {
    const res = await supplierApi.getOrder(id)
    order.value = res.data.order
    verification.value = res.data.verification
    // 以服务返回的实际订单号为准保存，刷新后按原 ID 恢复。
    orderId.value = res.data.order.orderId
    saveOrderId(res.data.order.orderId)
  } catch (err) {
    order.value = null
    verification.value = null
    orderError.value = describeError(err)
  } finally {
    loading.value = false
  }
}

async function onQuery() {
  const id = orderId.value.trim()
  if (!id) {
    orderError.value = 'INVALID_ARGUMENT：请先填写 orderId'
    return
  }
  await loadOrder(id)
}

async function onConfirm() {
  const current = order.value
  if (!current) return
  confirming.value = true
  orderError.value = ''
  confirmNote.value = ''
  try {
    const res = await supplierApi.confirmOrder(current.orderId)
    order.value = res.data
    const confirmationId = res.data.supplierConfirmation?.confirmationId ?? ''
    confirmNote.value = res.replayed
      ? `该订单此前已确认，返回原确认记录：${confirmationId}（未重复写入）`
      : `确认成功：${confirmationId}`
  } catch (err) {
    orderError.value = describeError(err)
  } finally {
    confirming.value = false
  }
}

onMounted(() => {
  const saved = savedOrderId()
  if (!saved) return
  orderId.value = saved
  // 刷新恢复只做查询，不重复确认。
  void loadOrder(saved)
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
          <button type="button" class="btn" :disabled="loading" @click="onQuery">查询订单</button>
          <button type="button" class="btn btn-primary" :disabled="!canConfirm || confirming" @click="onConfirm">确认接单</button>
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
      <p v-if="confirmNote" class="banner" role="status">{{ confirmNote }}</p>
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
