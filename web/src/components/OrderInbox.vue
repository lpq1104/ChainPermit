<script setup lang="ts">
import { productName } from '../api/products'
import { computed, ref, watch, onMounted } from 'vue'
import { useRouter } from 'vue-router'
import { ArrowRight, Package, RefreshCw, Search, Inbox, ShieldCheck } from 'lucide-vue-next'
import { ApiError, BUSINESS_ID_RE } from '../api/types'
import { requestJson } from '../api/http'
import { readContext } from '../api/session'

const props = defineProps<{supplier:boolean; view:string; title:string}>()
type Entry = {orderId:string; productId:string; quantity:number; amount:number; status:'Confirmed'|'PendingSupplier'; createdAt:string|null}
const router = useRouter()
const rows = ref<Entry[]>([])
const source = ref('')
const busy = ref(false)
const error = ref('')
const search = ref('')
const day = ref('')
const status = ref('')
const page = ref(1)
const size = 8
const pending = ref('')
const pendingDetail = computed(() => router.currentRoute.value.query.detail === '1')
function syncPending() {
  const confirm = props.supplier ? JSON.parse(readContext('chainpermit.supplier.session.v1') || '{}').pendingConfirm : null
  pending.value = confirm?.orderId ?? ''
  return confirm
}
function product(o:Entry) { return productName(o.productId)+' × '+o.quantity }
const localDay = (time:string) => new Date(time).toLocaleDateString('sv-SE')
const visible = computed(()=>rows.value.filter(o=>{
  const label = props.supplier ? (props.view==='confirmed'?'Confirmed':'PendingSupplier') : status.value
  return (!label || o.status===label) && (!day.value || o.createdAt && localDay(o.createdAt)===day.value)
    && (o.orderId.includes(search.value) || product(o).includes(search.value))
}))
const pages = computed(()=>Math.max(1,Math.ceil(visible.value.length/size)))
const current = computed(()=>visible.value.slice((page.value-1)*size,page.value*size))
function open(order:string) {
  if (!BUSINESS_ID_RE.test(order)) return
  if (props.supplier && pending.value && order === pending.value) {
    const confirm = syncPending()
    if (confirm?.operationId) void router.push({query:{view:props.view,detail:'1',order,operationId:confirm.operationId}})
    else void router.push({query:{view:props.view,detail:'1',order}})
    return
  }
  void router.push({query:{view:props.view,detail:'1',order}})
}
async function refresh(){
  if(busy.value) return
  busy.value=true
  error.value=''
  source.value=''
  rows.value=[]
  try {
    const {data} = await requestJson<{items:Entry[];source:{org:string;checkedAt:string}}>(
      props.supplier?'/gateway/supplier':'/gateway/audit',props.supplier?'/api/v1/orders':'/api/v1/audit/orders',{method:'GET'},'订单服务')
    if(data.source.org!==(props.supplier?'OrgS':'OrgA')) throw new Error()
    rows.value=Array.from(new Map(data.items.map(o=>[o.orderId,o])).values())
      .sort((a,b)=>(b.createdAt||'').localeCompare(a.createdAt||''))
    source.value=new Date(data.source.checkedAt).toLocaleTimeString('zh-CN')
    page.value=1
    syncPending()
  }catch(e){
    error.value=e instanceof ApiError && e.httpStatus===403?'当前账号无权读取订单':'暂时无法读取本组织账本，请刷新重试。'
  }finally{busy.value=false}
}
watch([search,day,status],()=>page.value=1)
watch(()=>props.view,()=>{search.value='';day.value='';status.value='';page.value=1;void refresh()})
watch(()=>router.currentRoute.value.query.detail,()=>{syncPending()})
watch(()=>router.currentRoute.value.query.operationId,()=>{syncPending()})
onMounted(()=>{syncPending();void refresh()})
</script>
<template>
  <div class="dashboard">
    <div class="view-title"><h1>{{ title }}</h1><button class="refresh" :disabled="busy" @click="refresh"><RefreshCw :class="{spinning:busy}"/>刷新</button></div>
    <div v-if="pending && !pendingDetail" class="banner banner-pending">有一笔接单结果待核实。<button class="btn-link" @click="open(pending)">查询原结果</button></div>
    <section class="records">
      <div class="list-head">
        <h2>{{ supplier?'采购机构来单':'采购订单' }}</h2>
        <select v-if="!supplier" v-model="status" aria-label="订单状态"><option value="">全部状态</option><option value="PendingSupplier">待确认接单</option><option value="Confirmed">已确认接单</option></select>
        <input type="date" v-model="day" aria-label="下单日期">
        <form class="search" @submit.prevent="search && BUSINESS_ID_RE.test(search) && open(search)">
          <Search/><input v-model.trim="search" placeholder="搜索商品或订单号" aria-label="搜索商品或订单号">
          <button v-if="search && BUSINESS_ID_RE.test(search)" class="btn-link">核验</button>
        </form>
      </div>
      <p v-if="busy" role="status" class="blank">正在从本组织节点读取订单…</p>
      <p v-else-if="error" role="alert" class="blank">{{ error }}</p>
      <div v-else-if="!visible.length" class="blank"><Inbox/>{{ day||search||status?'未找到符合条件的订单':'暂无相关订单' }}
        <button v-if="day||search||status" class="btn-link" @click="day=search=status=''">清除筛选</button>
      </div>
      <template v-else>
        <div class="record columns"><span>商品与订单尾号</span><span>订单金额</span><span>接单状态</span><span>下单时间</span><span>操作</span></div>
        <div v-for="o in current" :key="o.orderId" class="record">
          <div class="subject"><Package/><div><strong>{{ product(o) }}</strong><small :title="o.orderId">尾号 {{ o.orderId.slice(-10) }}</small></div></div>
          <span class="amount">{{ (o.amount/100).toLocaleString('zh-CN',{style:'currency',currency:'CNY'}) }}</span>
          <span class="state" :class="{attention:o.status==='PendingSupplier'}">{{ o.status==='Confirmed'?'已确认接单':'待确认接单' }}</span>
          <time :title="o.createdAt||''">{{ o.createdAt?new Date(o.createdAt).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}):'时间缺失' }}</time>
          <button class="open-record" @click="open(o.orderId)">{{ supplier?(o.status==='Confirmed'?'查看详情':'核对订单'):view==='materials'?'核验材料':'查看追溯' }}<ArrowRight/></button>
        </div>
      </template>
      <div v-if="source" class="list-foot">
        <span><ShieldCheck :size="16"/> {{ supplier?'供应':'审计' }}节点 · {{ source }} 读取 · {{ visible.length }} 笔</span>
        <button class="refresh" :disabled="page<=1" @click="page--">上一页</button>{{page}} / {{pages}}<button class="refresh" :disabled="page>=pages" @click="page++">下一页</button>
      </div>
    </section>
    <small>下单时间取自交易提案。打开详情后，本组织节点将重新核验订单。</small>
  </div>
</template>
<style scoped>
select,input[type=date]{font:inherit;font-size:13px;border-radius:8px;padding:8px;border:1px solid var(--border);color:var(--text);background:white}
.list-foot span{display:flex;align-items:center;gap:6px;margin-right:auto}
small{color:var(--text-muted)}
.list-foot{justify-content:flex-end}
</style>
