<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { ArrowRight, ClipboardCheck, FileSignature, CircleAlert, FileText, Plus, RefreshCw, Search, Inbox } from 'lucide-vue-next'
import { procurementApi } from '../api/procurement'
import { latestRun } from '../api/client'
import { supplierApi } from '../api/supplier'
import { auditApi } from '../api/audit'
import { readContext, writeContext, type Account } from '../api/session'
import { requestJson } from '../api/http'
import { ApiError, type Task, type Order } from '../api/types'
import { session, clearSession, saveTask, saveGrant, savePlan, saveApproval, saveExecution, saveOrder } from '../stores/session'
import DocumentArt from './DocumentArt.vue'

const props = defineProps<{ role: Account['role']; view: string; title: string }>()
const router = useRouter()
const supervisor = props.role === 'supervisor'
const supplier = props.role === 'supplier'
const orderKey = supplier ? 'chainpermit.supplier.session.v1' : 'chainpermit.audit.session.v1'
const query = ref('')
const busy = ref(false)
const error = ref('')
const filter = ref('')
const cards = [
  { label: '待审批', icon: ClipboardCheck, color: 'blue' },
  { label: '待签发', icon: FileSignature, color: 'amber' },
  { label: '执行异常', icon: CircleAlert, color: 'red' },
]
type Recent = Task & { planId: string | null }
interface Row {
  id: string
  name: string
  amount: number
  time: string
  status: string
  task?: Recent
  approval?: string
  execution?: string
  order?: string
  step: string
}
const records = ref<Row[]>([])
const pending = computed(() => session.write || session.attempt)
const incomplete = computed(() => records.value.some(row => row.status === '核验失败'))
const visible = computed(() => records.value.filter(row => {
  if (filter.value && row.status !== filter.value) return false
  if (props.view === 'review' && !['待审批','待签发','正在核实','核验失败'].includes(row.status)) return false
  if (props.view === 'orders' && !row.execution && !['已签发','核验失败','执行异常'].includes(row.status)) return false
  if (supplier && row.status !== (props.view === 'confirmed' ? '已确认接单' : '待确认接单')) return false
  return !supervisor || [row.name, row.id, row.order].some(value => value?.includes(query.value.trim()))
}))
const formatted = new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY' })
function date(value: string) {
  return new Date(value).toLocaleString('zh-CN', { month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hour12:false })
}
function product(id: string, quantity: number) {
  return (id === 'keyboard' ? '键盘' : id) + ' × ' + quantity
}
function explain(err: unknown) {
  if (err instanceof ApiError && err.httpStatus === 403) return '当前账号无权查看这条记录'
  if (err instanceof ApiError && err.httpStatus === 404) return '没有找到对应记录，请核对编号'
  return '暂时无法连接服务，请稍后重试'
}
async function checkTask(task: Recent): Promise<Row> {
  const row: Row = { task, id: task.taskId, name: product(task.productId, task.quantity), amount: task.budgetLimit,
    time: task.createdAt, status: '已申请', step: 'request' }
  try {
    if (!task.planId) {
      row.step = 'grant'
      try {
        const grant = (await procurementApi.getGrant(task.grantId)).data
        if (grant.status === 'Revoked') return { ...row, status: '授权已撤销' }
        row.status = '待比价'
      } catch (err) {
        if (err instanceof ApiError && err.httpStatus === 404) return row
        throw err
      }
      const run = await latestRun(task.taskId)
      if (run) {
        row.status = { Running:'比价中', Failed:'执行异常', NoSolution:'无合适报价', WaitingApproval:'待审批', Completed:'已完成' }[run.status]
        row.step = 'compare'
      }
      return row
    }
    const plan = (await procurementApi.getPlan(task.planId)).data
    row.step = 'review'
    row.approval = plan.approvalId
    if (!plan.permitId && (await procurementApi.getGrant(task.grantId)).data.status === 'Revoked') {
      return { ...row, status: '授权已撤销' }
    }
    if (plan.operationId) row.status = '正在核实'
    else if (plan.status === 'PendingApproval') row.status = '待审批'
    else if (!plan.permitId) row.status = '待签发'
    else {
      const permit = (await procurementApi.getPermit(plan.permitId)).data
      row.status = { Active:'已签发', Revoked:'凭证已撤销', Consumed:'已下单' }[permit.status]
      if (permit.status === 'Active') {
        const grant = (await procurementApi.getGrant(task.grantId)).data
        if (grant.status === 'Revoked') row.status = '授权已撤销'
        else if ((await latestRun(task.taskId))?.status === 'Failed') row.status = '执行异常'
      }
      if (permit.executionId) {
        row.execution = permit.executionId
        const { order } = (await procurementApi.getExecution(permit.executionId)).data
        row.order = order.orderId
        row.status = order.status === 'Confirmed' ? '已确认接单' : '待供应商确认'
        row.step = 'orders'
      }
    }
  } catch {
    row.status = '核验失败'
  }
  return row
}
async function refresh(id?: string) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  records.value = []
  try {
    if (supervisor) {
      const tasks = await requestJson<Recent[]>('/gateway/procurement', '/api/v1/tasks', { method: 'GET' }, '采购服务')
      records.value = await Promise.all(tasks.data.map(checkTask))
    } else {
      const saved = JSON.parse(readContext(orderKey) || '{}')
      const target = id || saved.pendingConfirm?.orderId || saved.orderId
      if (!target) return
      const data = supplier ? (await supplierApi.getOrder(target)).data : (await auditApi.getOrder(target)).data
      const order = data.order as Order
      if (order.orderId !== target) throw new Error()
      const time = 'verification' in data ? data.verification.checkedAt : data.source.checkedAt
      records.value = [{ id: target, name: product(order.planSnapshot.productId, order.planSnapshot.quantity),
        amount: order.amount, time, status: order.status === 'Confirmed' ? '已确认接单' : '待确认接单', step: 'orders' }]
      if (id && !saved.pendingConfirm) writeContext(orderKey, JSON.stringify({ orderId: target }))
      if (supplier && id) await router.replace({ query: { view: order.status === 'Confirmed' ? 'confirmed' : 'pending' } })
    }
  } catch (err) {
    error.value = explain(err)
  } finally {
    busy.value = false
  }
}
function detail(step: string, order?: string) {
  void router.push({ query: { view: props.view, detail: '1', step, order } })
}
function select(row: Row) {
  if (row.task) {
    if (pending.value) return detail(session.write ? 'review' : 'compare')
    if (session.taskId !== row.id) clearSession()
    saveTask(row.id)
    if (row.task.planId) saveGrant(row.task.grantId)
    if (row.task.planId) savePlan(row.task.planId)
    if (row.approval) saveApproval(row.approval)
    if (row.execution) saveExecution(row.execution)
    if (row.order) saveOrder(row.order)
  }
  detail(row.step, row.task ? undefined : row.id)
}
function create() {
  if (pending.value) return
  clearSession()
  detail('request')
}
watch(() => props.view, () => { filter.value = ''; query.value = '' })
onMounted(() => refresh())
</script>

<template>
  <div class="dashboard">
    <div class="view-title">
      <h1>{{ title }}</h1>
      <button class="refresh" :disabled="busy" @click="refresh()"><RefreshCw :class="{ spinning: busy }" />刷新</button>
    </div>
    <section v-if="supervisor && view === 'home'" class="hero">
      <div><h2>发起采购申请</h2><p>填写采购需求和预算，授权智能体比价。</p>
        <button class="primary" :disabled="!!pending" @click="create"><Plus />新建采购</button>
      </div>
      <DocumentArt />
    </section>
    <div v-if="supervisor && pending" class="banner banner-pending">
      上次提交的结果仍需核实
      <button class="btn" @click="detail(session.attempt ? 'compare' : 'review')">查询进度</button>
    </div>
    <template v-if="supervisor && view === 'home'">
      <div class="section-title"><h2>待处理事项</h2><small>最近 8 笔申请</small></div>
      <div class="metrics">
        <button v-for="card in cards" :key="card.label" :class="[card.color, { active: filter === card.label }]"
          :aria-pressed="filter === card.label" @click="filter = filter === card.label ? '' : card.label">
          <span class="tile"><component :is="card.icon" /></span>
          <span>{{ card.label }}<strong>{{ busy || error || incomplete ? '—' : records.filter(row => row.status === card.label).length }}</strong></span>
          <ArrowRight />
        </button>
      </div>
    </template>
    <section class="records">
      <div class="list-head">
        <h2>{{ filter || (supervisor ? '最近申请' : '最近核验') }}</h2>
        <button v-if="filter" class="btn-link" @click="filter = ''">查看全部</button>
        <button v-if="view === 'requests'" class="primary" :disabled="!!pending" @click="create"><Plus />新建采购</button>
        <form class="search" @submit.prevent="!supervisor && query && refresh(query)">
          <Search /><input v-model.trim="query" :aria-label="supervisor ? '搜索申请' : '查询订单'" :placeholder="supervisor ? '搜索商品或编号' : '输入订单号'" />
          <button v-if="!supervisor" :disabled="busy || !query">核验订单</button>
        </form>
      </div>
      <p v-if="incomplete" class="banner banner-error">部分记录核验失败，待办数量暂不可用。请刷新重试。</p>
      <p v-if="busy" class="blank" role="status">正在核验记录…</p>
      <p v-else-if="error" class="blank" role="alert">{{ error }}</p>
      <div v-else-if="!visible.length" class="blank">
        <Inbox />
        <span>{{ supervisor ? (query ? '未找到匹配的申请' : '最近申请中暂无对应记录') : '暂无对应记录，输入订单号即可核验' }}</span>
      </div>
      <template v-else>
        <div class="record columns"><span>采购内容</span><span>{{ supervisor ? '预算上限' : '订单金额' }}</span><span>状态</span><span>{{ supervisor ? '申请时间' : '核验时间' }}</span><span>操作</span></div>
        <div v-for="row in visible" :key="row.id" class="record">
          <div class="subject"><FileText /><div><strong>{{ row.name }}</strong><small v-if="row.task">{{ row.task.maxDeliveryDays }} 天内交付 · 保修至少 {{ row.task.minWarrantyMonths }} 个月</small><small v-else>{{ row.id }}</small></div></div>
          <span class="amount">{{ formatted.format(row.amount / 100) }}</span>
          <span class="state" :class="{ attention: ['待审批','待签发','待确认接单','正在核实'].includes(row.status), failure: ['核验失败','执行异常'].includes(row.status) }">{{ row.status }}</span>
          <time>{{ date(row.time) }}</time>
          <button class="open-record" @click="select(row)">{{ supervisor && pending ? '恢复待查' : view === 'materials' ? '核验材料' : row.status === '待审批' ? '去审批' : '查看详情' }} <ArrowRight /></button>
        </div>
      </template>
      <div v-if="!supervisor" class="list-foot">
        仅显示本账号最近核验的订单
        <button class="btn-link" @click="detail('orders')">{{ supplier ? '订单确认与恢复' : '打开追溯与核验' }}</button>
      </div>
      <div v-if="supervisor && view !== 'home'" class="list-foot">按申请时间显示最近 8 笔
      </div>
    </section>
  </div>
</template>
