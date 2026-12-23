<script setup lang="ts">
import { readContext, writeContext } from '../api/session'
import { computed, onMounted, ref, onUnmounted } from 'vue'
import { requestJson } from '../api/http'
import { auditApi } from '../api/audit'
import { MAX_EVIDENCE_BYTES, decodeStrictBase64 } from '../api/base64'
import { useRoute } from 'vue-router'
import OrderSummary from '../components/OrderSummary.vue'
import { USE_MOCK } from '../api/config'
import { ApiError, type AuditEvidenceList, type Order, type AuditOrder, type EvidenceVerifyResult } from '../api/types'

const SESSION_KEY = 'chainpermit.audit.session.v1'

const orderId = ref('')
const auditOrder = ref<AuditOrder | null>(null)
const evidence = ref<AuditEvidenceList | null>(null)
const orderError = ref('')
const evidenceError = ref('')
const loading = ref(false)


const evidenceId = ref('')
const contentBase64 = ref('')
const omitContent = ref(false)
const verifying = ref(false)
const verifyError = ref('')
const verifyResult = ref<EvidenceVerifyResult | null>(null)

/** 已加载关联的订单号：证据清单与核验都绑定它，切单后不沿用上一单的状态。 */
const loadedOrderId = ref('')
// 慢响应不得覆盖更新的操作：关联、证据、核验、文件读取各自独立计数，只采纳最新一次。
let orderSeq = 0
let evidenceSeq = 0
let verifySeq = 0
let fileSeq = 0
/** 本地文件正在读入：此时核验按钮禁用，避免提交旧内容或误提交零字节。 */
const readingFile = ref(false)

function describeError(err: unknown) {
  if (err instanceof ApiError && err.httpStatus === 403) return '当前身份无权查看这笔订单。'
  if (err instanceof ApiError && err.httpStatus === 404) return '本组织节点未找到对应记录。'
  return '暂时无法核验，请稍后重试。'
}

function saveOrderId(id: string) {
  writeContext(SESSION_KEY, JSON.stringify({ orderId: id }))
}

function savedOrderId(): string {
  try {
    const raw = readContext(SESSION_KEY)
    const parsed = raw ? (JSON.parse(raw) as { orderId?: string }) : null
    return parsed?.orderId ?? ''
  } catch {
    return ''
  }
}

/** 切单时清空上一单的证据选择与核验结果，并让旧核验、旧文件读取失效。 */
function resetEvidenceForm() {
  name.value = ''
  evidenceId.value = ''
  contentBase64.value = ''
  omitContent.value = false
  verifyResult.value = null
  verifyError.value = ''
  // 旧核验的 finally 不会清忙碌状态（序号已变），这里显式复位，避免按钮一直禁用。
  verifySeq += 1
  verifying.value = false
  fileSeq += 1
  readingFile.value = false
}

type ArchiveState={kind:keyof typeof kinds,error:string|null,nextAt:number|null}
const archive=ref<ArchiveState[]>([])
const archiveUnavailable=ref(false)
function archiveLabel(kind:ArchiveState['kind']){
  const job=archive.value.find(j=>j.kind===kind)
  if(!job)return '尚未登记'
  if(job.error)return '等待重试 · '+job.error
  return job.nextAt===null?'等待节点同步':'正在归档'
}
async function downloadOriginal(){
  const target=evidenceId.value
  const seq=++verifySeq
  verifying.value=true
  verifyError.value=''
  verifyResult.value=null
  try{
    const {data}=await requestJson<{contentBase64:string}>('/gateway/audit',
      '/api/v1/archives/'+loadedOrderId.value+'/'+target,{method:'GET'},'材料归档')
    if(seq!==verifySeq)return
    const bytes=Uint8Array.from(atob(data.contentBase64),c=>c.charCodeAt(0))
    const link=document.createElement('a')
    link.href=URL.createObjectURL(new Blob([bytes],{type:'application/json'}))
    link.download=registered.value!.kind+'_'+loadedOrderId.value+'.json'
    link.click()
    setTimeout(()=>URL.revokeObjectURL(link.href),30000)
  }catch{
    if(seq===verifySeq) verifyError.value='无法获取与登记摘要一致的原件，请检查采购服务或联系管理员。'
  }finally{if(seq===verifySeq)verifying.value=false}
}
async function loadEvidence(id: string) {
  const seq = ++evidenceSeq
  archive.value=[]
  archiveUnavailable.value=false
  if(!USE_MOCK)void requestJson<{items:ArchiveState[]}>('/gateway/audit','/api/v1/archives/'+id,{method:'GET'},'材料归档')
    .then(({data})=>{if(seq===evidenceSeq)archive.value=data.items})
    .catch(()=>{if(seq===evidenceSeq)archiveUnavailable.value=true})

  evidenceError.value = ''
  try {
    const res = await auditApi.getEvidence(id)
    if (seq !== evidenceSeq) return
    if (res.data.orderId !== id || res.data.source.org !== 'OrgA') throw new Error()
    evidence.value = res.data
    // 默认把已登记的证据编号带入核验表单，减少手工输入。
    const registered = res.data.items.find((item) => item.result === 'REGISTERED' && item.evidenceId)
    if (registered?.evidenceId && !evidenceId.value) evidenceId.value = registered.evidenceId
  } catch (err) {
    if (seq !== evidenceSeq) return
    evidence.value = null
    evidenceError.value = describeError(err)
  }
}

async function loadOrder(id: string) {
  const seq = ++orderSeq
  // 切单立即让上一单的证据、核验与文件读取失效，晚到的旧结果不再写回页面。
  evidenceSeq += 1
  verifySeq += 1
  verifying.value = false
  fileSeq += 1
  readingFile.value = false
  loading.value = true
  orderError.value = ''
  try {
    const res = await auditApi.getOrder(id)
    if (seq !== orderSeq) return
    if (res.data.order.orderId !== id || res.data.source.org !== 'OrgA') throw new Error()
    auditOrder.value = res.data
    const resolved = String(res.data.order.orderId ?? id)
    orderId.value = resolved
    loadedOrderId.value = resolved
    saveOrderId(resolved)
    evidence.value = null
    evidenceError.value = ''
    resetEvidenceForm()
    await loadEvidence(resolved)
  } catch (err) {
    if (seq !== orderSeq) return
    auditOrder.value = null
    loadedOrderId.value = ''
    evidence.value = null
    orderError.value = describeError(err)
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
  await loadOrder(id)
}

function onFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  const seq = ++fileSeq
  verifyResult.value = null
  verifyError.value = ''
  name.value = ''
  contentBase64.value = ''
  readingFile.value = false
  if (!file) return
  // 契约 A6：解码文件最多 5 MiB，超限 413；在读入内存前就拒绝。
  if (file.size > MAX_EVIDENCE_BYTES) {
    verifyError.value = `文件 ${file.size} 字节超过 5 MiB 上限（${MAX_EVIDENCE_BYTES} 字节），未读取`
    input.value = ''
    contentBase64.value = ''
    readingFile.value = false
    return
  }
  readingFile.value = true
  const reader = new FileReader()
  reader.onload = () => {
    // 切单后旧文件读取不得写入新订单的表单。
    if (seq !== fileSeq) return
    name.value = file.name
    const dataUrl = String(reader.result ?? '')
    contentBase64.value = dataUrl.includes(',') ? dataUrl.slice(dataUrl.indexOf(',') + 1) : ''
    omitContent.value = false
    verifyError.value = ''
    readingFile.value = false
  }
  reader.onerror = () => {
    if (seq !== fileSeq) return
    verifyError.value = '读取本地文件失败'
    readingFile.value = false
  }
  reader.readAsDataURL(file)
}

/** 发送前按契约 A6 预检格式与大小，避免把明显非法的内容送到服务端。 */
function contentIssue(content: string): string {
  try {
    decodeStrictBase64(content)
    return ''
  } catch (err) {
    return err instanceof ApiError ? `${err.code}：${err.message}` : 'contentBase64 校验失败'
  }
}

async function onVerify() {
  const id = loadedOrderId.value
  const target = evidenceId.value.trim()
  if (!id) {
    verifyError.value = 'INVALID_ARGUMENT：请先查询订单'
    return
  }
  if (readingFile.value) {
    verifyError.value = '请等待本地文件读取完成后再核验'
    return
  }
  if (!target) {
    verifyError.value = 'INVALID_ARGUMENT：需要 evidenceId'
    return
  }
  if (!omitContent.value) {
    const issue = contentIssue(contentBase64.value)
    if (issue) {
      verifyError.value = issue
      verifyResult.value = null
      return
    }
  }
  const seq = ++verifySeq
  verifying.value = true
  verifyError.value = ''
  verifyResult.value = null
  try {
    // 勾选“不提供文件”时省略 contentBase64（契约 A6：省略表示缺文件，空串表示零字节）。
    const res = await auditApi.verifyEvidence(id, target, omitContent.value ? undefined : contentBase64.value)
    if (seq !== verifySeq) return
    if (res.data.evidenceId !== target) throw new Error()
    verifyResult.value = res.data
  } catch (err) {
    if (seq !== verifySeq) return
    verifyError.value = describeError(err)
  } finally {
    if (seq === verifySeq) verifying.value = false
  }
}

const route = useRoute()
onMounted(() => {
  const saved = String(route.query.order || savedOrderId() || '')
  if (!saved) return
  orderId.value = saved
  // 刷新恢复只做只读查询，不触发任何写操作。
  void loadOrder(saved)
})
const name = ref('')
const order = computed(()=>auditOrder.value?.order as unknown as Order | undefined)
const materials = computed(()=>route.query.view==='materials')
const kinds = {QUOTE_SNAPSHOT:'报价快照',AGENT_TRACE:'智能体过程记录',EXECUTION_LOG:'下单执行日志'}
const timeline = computed(()=>{
  const data = auditOrder.value
  const o = order.value
  if (!data || !o) return []
  function event(label:string, type:string, id:unknown, tx:unknown, actor:unknown, waiting=false) {
    const info = data!.proofs?.find(p=>p.txId===tx)
    const recorded = data!.history.find(h=>h.type===type && h.id===id)?.items.some(item=>item.txId===tx&&!item.isDelete)
    const links = type!=='Execution' || (tx===o!.createTxId && data!.history.some(h=>h.type==='Order' &&
      h.id===o!.orderId && h.items.some(item=>!item.isDelete && item.txId===tx)))
    const ok = recorded && links && info?.validation==='VALID' && info.endorsers.includes('OrgPMSP') && info.endorsers.includes('OrgSMSP')
    return {label, id, tx, actor, waiting, info, ok, recorded:recorded && links}
  }
  const {grant:g, approval:a, permit:p, execution:e} = data
  const c=o.supplierConfirmation
  return [
    event('采购主管授权','Grant',g?.grantId,g?.createTxId,g?.principalId),
    event('主管批准方案','Approval',a?.approvalId,a?.createTxId,a?.approverIdentity),
    event('签发一次性凭证','Permit',p?.permitId,p?.createTxId,p?.agentIdentity),
    event('智能体消费凭证并下单','Execution',e?.executionId,e?.consumeTxId,e?.callerIdentity),
    event('供应商确认接单','Order',o.orderId,c?.confirmTxId,c?.supplierIdentity,o.status==='PendingSupplier')
  ]
})
const complete = computed(()=>!auditOrder.value?.missing.length && timeline.value.every(item=>item.waiting||item.ok))
const registered = computed(()=>evidence.value?.items.find(i=>i.evidenceId===evidenceId.value && i.result==='REGISTERED'))
const resultLabel = computed(()=>{
  const result=verifyResult.value
  if(!result) return ''
  if(result.result==='MATCH') return '内容一致'
  if(result.result==='MISMATCH') return '内容不一致'
  return result.reason==='CONTENT_NOT_PROVIDED'?'未提供文件':'未找到登记'
})
function choose(id:string) {
  resetEvidenceForm()
  evidenceId.value=id
}
onUnmounted(()=>{orderSeq++;evidenceSeq++;fileSeq++;verifySeq++})
</script>

<template>
  <section class="order-page">
    <form v-if="USE_MOCK" @submit.prevent="onQuery">本地样例 <input v-model="orderId"><button>查询订单</button></form>
    <div class="view-title"><h1>{{materials?'材料核验':'订单追溯'}}</h1><button class="refresh" :disabled="loading||verifying" @click="onQuery">重新读取</button></div>
    <p v-if="loading" role="status">正在从审计节点读取订单与交易记录…</p>
    <p v-else-if="orderError" role="alert" class="banner banner-error">{{orderError}}</p>
    <template v-else-if="auditOrder && order">
      <OrderSummary :order="order" :node="auditOrder.source.peerAlias" :time="auditOrder.source.checkedAt"/>
      <article class="sheet" v-if="!materials">
        <div class="tools"><h2>交易时间线</h2>
          <span class="state" :class="{attention:!complete}">{{complete?'已核对现有交易':'记录不完整'}}</span>
          <RouterLink class="switch-view" :to="{query:{...route.query,view:'materials'}}">核验本单材料 →</RouterLink>
        </div>
        <p>按业务顺序展示交易提案时间。展开各环节可查看审计节点返回的交易号和背书组织。</p>
        <ol>
          <li v-for="(item,index) in timeline" :key="item.label" :class="{muted:!item.ok}">
            <details>
              <summary><b>{{item.label}}</b>
                <span>{{item.waiting?'等待接单':item.ok?'采购、供应双方背书':item.recorded?'背书待核实':'历史记录缺失'}}</span>
                <time>{{item.info?.proposedAt?new Date(item.info.proposedAt).toLocaleString('zh-CN'):item.waiting?'':'时间缺失'}}</time>
              </summary>
              <p v-if="item.waiting">供应商尚未提交接单确认。</p>
              <dl v-else>
                <dt>查询来源</dt><dd>审计组织 · {{auditOrder.source.peerAlias}} · {{new Date(auditOrder.source.checkedAt).toLocaleString('zh-CN')}}</dd>
                <dt>业务编号</dt><dd>{{item.id||'缺失'}}</dd>
                <dt>{{index===2?'绑定智能体':'操作身份'}}</dt><dd>{{item.actor||'缺失'}}</dd>
                <dt>交易编号</dt><dd>{{item.tx||'缺失'}}</dd>
                <dt>背书组织</dt><dd>{{item.info?.endorsers.join('、')||'未取得有效背书记录'}}</dd>
                <dt>交易结果</dt><dd>{{item.info?.validation==='VALID'?'节点验证有效':'未核实'}}</dd>
                <template v-if="index===3"><dt>订单交易</dt><dd>{{order.createTxId}}</dd><dt>方案摘要</dt><dd>{{order.planHash}}</dd></template>
              </dl>
            </details>
          </li>
        </ol>
        <small>共同背书表示节点对交易的背书，供应商另行确认接单。此处读取节点的验证结果和背书身份，未在浏览器重新验签。</small>
      </article>
      <article v-else class="sheet">
        <div class="tools"><h2>登记材料</h2><RouterLink class="switch-view" :to="{query:{...route.query,view:'history'}}">查看交易时间线 →</RouterLink></div>
        <p v-if="evidenceError" role="alert">{{evidenceError}}</p>
        <p v-else-if="evidence && !evidence.items.some(i=>i.result==='REGISTERED')">本单暂未查到登记。新订单在智能体确认下单后异步归档，请稍后重新读取。历史订单可能没有材料。</p>
        <p v-if="archiveUnavailable">暂时无法读取归档进度，以下登记结果以审计节点为准。</p>
        <div class="choices">
          <button v-for="item in evidence?.items" :key="item.evidenceId||item.kind"
            :disabled="!item.evidenceId || item.result!=='REGISTERED' || verifying" :aria-pressed="!!item.evidenceId && evidenceId===item.evidenceId"
            @click="choose(item.evidenceId!)">
            <b>{{kinds[item.kind]}}</b><small>{{item.result==='REGISTERED'?'已登记':archiveLabel(item.kind)}}</small>
          </button>
        </div>
        <template v-if="registered">
          <details><summary>查看登记信息</summary>
            <dl><dt>登记身份</dt><dd>{{registered.registrantIdentity}}</dd><dt>登记交易</dt><dd>{{registered.createTxId}}</dd>
            <dt>材料编号</dt><dd>{{registered.evidenceId}}</dd><dt>登记摘要</dt><dd>{{registered.expectedHash}}</dd></dl>
          </details>
          <button v-if="!USE_MOCK && registered.evidenceId?.startsWith('auto_')" class="refresh" :disabled="verifying" @click="downloadOriginal">下载归档原件</button>
          <p>选择对应原件，最多 5 MB。审计服务将计算并比对文件摘要，内容一致仅表示字节相符。</p>
          <div class="tools">
            <input :key="evidenceId" type="file" aria-label="选择材料原件" :disabled="verifying" @change="onFile"/>
            <button class="primary" :disabled="readingFile||verifying||!!verifyError && !name" @click="omitContent=!name;onVerify()">{{verifying?'核验中…':readingFile?'读取中…':'核验材料'}}</button>
          </div>
          <p v-if="verifyError" role="alert">{{verifyError}}</p>
          <div v-if="verifyResult" class="notice" role="status" :class="{ok:verifyResult.result==='MATCH'}">
            <b>{{resultLabel}}</b><span v-if="verifyResult.result==='MATCH'"> · 文件摘要与登记一致</span>
            <details v-if="verifyResult.actualHash"><summary>对照摘要</summary>登记摘要 · {{verifyResult.expectedHash}}<br/>文件摘要 · {{verifyResult.actualHash}}</details>
          </div>
        </template>
      </article>
    </template>
  </section>
</template>
<style scoped>
.switch-view{margin-left:auto;color:var(--accent);font-size:14px;text-decoration:none;font-weight:600}
ol{list-style:none;padding:0 0 0 10px}
li{position:relative;border-left:2px solid #dce9e6;padding:0 0 0 24px}
li:last-child{border-color:transparent}
li:before{content:'';position:absolute;left:-7px;top:18px;border-radius:50%;width:12px;height:12px;background:var(--accent);box-shadow:0 0 0 5px var(--accent-soft)}
li.muted:before{background:#be8424;box-shadow:0 0 0 5px #fff4dc}
li details{margin:0;padding:12px 0}
summary b{color:var(--text);display:inline-block;min-width:210px}
summary time{float:right;color:var(--text-muted);font-weight:400}
.muted summary{color:#936110}
dl{display:grid;grid-template-columns:82px minmax(0,1fr);gap:10px;padding:16px;border-radius:10px;background:#f6f9fa}
dt{color:var(--text-muted)}dd{margin:0;user-select:all}
.choices{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,185px),1fr));gap:12px;margin:20px 0}
.order-page .choices button{padding:16px;display:grid;text-align:left;justify-content:start;border:1px solid var(--border);border-radius:10px}
.order-page .choices button[aria-pressed=true]{background:var(--accent-soft);border-color:var(--accent);color:var(--accent)}
input[type=file]{max-width:100%}
@media(max-width:900px){summary time,summary span{float:none;display:block}}
</style>
