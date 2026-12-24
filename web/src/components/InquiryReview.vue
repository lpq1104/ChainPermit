<script setup lang="ts">
import { computed,ref,watch } from 'vue'
import type {Task} from '../api/types'
import {requestJson} from '../api/http'

type Bid={quoteId:string;supplierId:string;description:string;amount:number;unitPrice:number;deliveryDays:number;warrantyMonths:number}
type Inquiry={taskId:string;revision:number;items:Bid[];suppliers:string[];closed:boolean;review?:{quoteId:string;modelId:string;rationale:string};choice?:{quoteId:string;reason:string}}
const props=defineProps<{task:Task;locked:boolean;ready:boolean}>()
const emit=defineEmits<{submit:[]}>()
const state=ref<Inquiry|null>(null),loading=ref(''),error=ref('')
const selected=ref(''),reason=ref(''),notice=ref('')
const money=(n:number)=>(n/100).toFixed(2)+' 元'
const label=(b?:Bid)=>b?.supplierId.replace('supplier_','供应商 ')??''
const bid=computed(()=>state.value?.items.find(q=>q.quoteId===selected.value))
const alternative=computed(()=>!!selected.value && selected.value!==state.value?.review?.quoteId)
function issues(q:Bid){
  return [q.amount>props.task.budgetLimit?'超出预算':'',q.deliveryDays>props.task.maxDeliveryDays?'交期过长':'',
    q.warrantyMonths<props.task.minWarrantyMonths?'保修不足':''].filter(Boolean).join('、')
}
const eligible=computed(()=>state.value?.items.filter(q=>!issues(q))??[])
const validBid=computed(()=>!!bid.value && !issues(bid.value))
const canChoose=computed(()=>!!state.value?.review && !state.value.closed && validBid.value &&
  !props.locked && !loading.value && !error.value && (!alternative.value || !!reason.value))
function applyInquiry(next:Inquiry|null,refresh:boolean){
  const previous=state.value
  state.value=next
  if(refresh && previous?.review && !previous.closed && !next?.closed && !next?.choice){
    // 供应商更新报价和重新评审都会递增版本。仅保留同一版本中仍合格的选择。
    if(next && previous.taskId===next.taskId && previous.revision===next.revision &&
      previous.review.quoteId===next.review?.quoteId && validBid.value)return
    notice.value='报价或推荐已更新，请重新确认'
  }
  selected.value=next?.choice?.quoteId??next?.review?.quoteId??''
  reason.value=next?.choice?.reason??''
}
let requestId=0
async function act(action='inquiry'){
  if(loading.value || (action==='choose' && !canChoose.value))return
  const id=++requestId
  loading.value=action;error.value='';notice.value=''
  try{
    const input=action==='choose'?{revision:state.value?.revision,quoteId:selected.value,reason:alternative.value?reason.value:''}:{}
    const res=await requestJson<{inquiry:Inquiry|null}>('/gateway/agent','/api/v1/tasks/'+props.task.taskId+'/'+action,
      action==='inquiry'?{method:'GET'}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(input)},'采购询价')
    if(id!==requestId)return
    applyInquiry(res.data.inquiry,action==='inquiry')
    if(action==='choose' && state.value?.choice)emit('submit')
  }catch{
    if(id!==requestId)return
    error.value=action==='recommend'?'评审未完成。请刷新核对报价，若未变化请检查模型服务。':
      '未能核实询价状态，可能有供应商更新了报价。请先刷新报价。'
  }finally{if(id===requestId)loading.value=''}
}
watch(()=>props.task.taskId,()=>{
  applyInquiry(null,false)
  loading.value=''
  void act()
},{immediate:true})
</script>
<template>
<div class="review">
  <header><h2>询价与智能评审</h2><button class="refresh" :disabled="!!loading||locked" @click="act()">刷新报价</button></header>
  <p v-if="task.specification">公开规格 · {{task.specification}}</p>
  <p>内部偏好 · {{task.priorities||'综合考虑总成本、交付和售后'}}</p>
  <p role="alert" v-if="error">{{error}}</p>
  <p role="status" v-if="notice">{{notice}}</p>
  <p role="status" v-if="loading">{{loading==='recommend'?'模型正在比较合格报价与采购偏好…':'正在核对询价…'}}</p>
  <template v-if="state">
    <p>已响应 {{state.items.length}} / {{state.suppliers.length}} 家 · 合格 {{eligible.length}} 家</p>
    <p v-if="!state.items.length">询价已发布。受邀供应商可在「询价大厅」直接报价，无需先发布商品。</p>
    <p v-else-if="!eligible.length">暂时没有合格报价，可以等待供应商补充或修改报价。</p>
    <div class="bids">
      <label v-for="q in state.items" :key="q.quoteId" :class="{picked:selected===q.quoteId}">
        <span><input type="radio" v-if="state.review" v-model="selected" :value="q.quoteId" @change="reason=''"
          :disabled="!!issues(q)||state.closed||!!loading||locked">{{label(q)}}
          <b v-if="state.review?.quoteId===q.quoteId"> · AI 首选</b>
          <b v-else-if="state.review&&!issues(q)"> · 备选</b></span>
        <strong>{{money(q.amount)}}</strong>
        <span>单价 {{money(q.unitPrice)}} · {{q.deliveryDays}} 天交付 · 保修 {{q.warrantyMonths}} 个月</span>
        <span>{{q.description}}</span>
        <small :class="{fail:!!issues(q)}">{{issues(q)||'满足数量、预算、交付和保修条件'}}</small>
      </label>
    </div>
    <template v-if="!state.closed && eligible.length">
      <p>模型将收到需求、预算、偏好和合格报价。请勿填写敏感信息。请人工核实供应商自述与规格。</p>
      <button class="primary" :disabled="locked||!!loading" @click="act('recommend')">{{state.review?'重新评审':'AI 综合评审'}}</button>
    </template>
    <div v-if="state.review" class="analysis">
      <b>AI 推荐理由 · {{state.review.modelId}}</b><p>{{state.review.rationale}}</p>
    </div>
    <template v-if="state.review && bid && !state.closed">
      <h3>主管拟选 · {{label(bid)}} · {{money(bid.amount)}}</h3>
      <label v-if="alternative">改选理由（必填）<textarea v-model.trim="reason" :disabled="!!loading||locked" maxlength="500"></textarea></label>
      <p>点击上方合格报价可改选。确认后将结束询价、锁定报价并生成待审批方案，此时不会下单。</p>
      <button class="primary" :disabled="!canChoose" @click="act('choose')">结束询价并提交所选方案</button>
    </template>
    <template v-if="state.choice">
      <p>已锁定 {{label(bid)}} · {{state.choice.reason||'采纳推荐'}}</p>
      <button v-if="!ready" class="primary" :disabled="locked||!!loading" @click="emit('submit')">继续提交所选方案</button>
    </template>
  </template>
  <button v-else-if="!loading&&!error" class="primary" :disabled="locked" @click="act('publish')">发布询价</button>
</div>
</template>
<style scoped>
header{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap}
h2{font-size:18px}.bids{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(235px,100%),1fr));gap:12px}
.bids label,.analysis{display:grid;gap:9px;padding:16px;border:1px solid var(--border);border-radius:10px;overflow-wrap:anywhere}
.picked,.analysis{background:#f1faf8;border-color:#208576!important}
input{margin-right:8px;accent-color:#208576}strong{font-size:21px}b,small{color:#09695b}
p{line-height:1.7;white-space:pre-wrap;color:#46596b}.analysis{margin:16px 0}.analysis p{margin:0}
.fail,[role=alert]{color:#ab3028}textarea{display:block;width:100%;min-height:76px;padding:10px;border:1px solid var(--border);border-radius:8px}
</style>
