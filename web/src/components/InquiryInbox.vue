<script setup lang="ts">
import {computed,onMounted,ref} from 'vue'
import {requestJson} from '../api/http'
import {productName} from '../api/products'
type Terms={minQuantity:number;maxQuantity:number;unitPrice:number;deliveryDays:number;warrantyMonths:number;description:string}
type Inquiry={taskId:string;revision:number;productId:string;quantity:number;maxDeliveryDays:number;minWarrantyMonths:number;specification:string;mine?:Terms & {quoteId:string}}
type Entry=Omit<Terms,'maxQuantity'|'minQuantity'> & {productId:string;quantity:number;minQuantity?:number;quoteId:string}
const base='/gateway/supplier'
const rows=ref<Inquiry[]>([]),catalog=ref<Entry[]>([]),active=ref<Inquiry>()
const busy=ref(false),message=ref(''),error=ref('')
const price=ref(''),min=ref(1),max=ref(1),days=ref(0),months=ref(0),notes=ref('')
const matching=computed(()=>catalog.value.filter(c=>active.value && c.productId===active.value.productId &&
  (c.minQuantity??c.quantity)<=active.value.quantity && active.value.quantity<=c.quantity))
const cents=computed(()=>/^\d+(\.\d{1,2})?$/.test(price.value)?Math.round(Number(price.value)*100):0)
async function load(){
  busy.value=true
  error.value=''
  active.value=undefined
  try{
    const [requests,entries]=await Promise.all([
      requestJson<{items:Inquiry[]}>(base,'/api/v1/inquiries',{method:'GET'},'询价'),
      requestJson<{items:Entry[]}>(base,'/api/v1/catalog',{method:'GET'},'商品目录')])
    rows.value=requests.data.items
    catalog.value=entries.data.items
  }catch{error.value='无法读取询价，请检查供应商服务并刷新。'}
  finally{busy.value=false}
}
function fill(t:Terms){
  price.value=(t.unitPrice/100).toFixed(2)
  min.value=t.minQuantity;max.value=t.maxQuantity;days.value=t.deliveryDays;months.value=t.warrantyMonths;notes.value=t.description
}
function use(c:Entry){
  fill({...c,minQuantity:c.minQuantity??c.quantity,maxQuantity:c.quantity})
}
function open(r:Inquiry){
  active.value=r
  message.value=error.value=''
  if(r.mine)fill(r.mine)
  else if(matching.value[0])use(matching.value[0])
  else {
    min.value=1;max.value=r.quantity;days.value=r.maxDeliveryDays;months.value=r.minWarrantyMonths
    notes.value=price.value=''
  }
}
async function submit(){
  const r=active.value
  if(!r || busy.value)return
  if(!cents.value || !Number.isSafeInteger(cents.value*r.quantity) || min.value>r.quantity || max.value<r.quantity){
    error.value='请检查金额及供货范围，必须能供应本次全部数量。';return
  }
  busy.value=true;error.value=''
  try{
    await requestJson(base,'/api/v1/inquiries/'+r.taskId+'/bid',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({revision:r.revision,previousQuoteId:r.mine?.quoteId??null,minQuantity:min.value,maxQuantity:max.value,unitPrice:cents.value,
        deliveryDays:days.value,warrantyMonths:months.value,description:notes.value})},'响应询价')
    message.value='已提交报价，主管现在可以查看。'
    await load()
  }catch{error.value='未能提交。询价可能已更新或结束，请刷新后核对。'}
  finally{busy.value=false}
}
onMounted(load)
</script>
<template>
<section>
  <div class="view-title"><h1>询价大厅</h1><button class="refresh" :disabled="busy" @click="load">刷新询价</button></div>
  <p>可直接报价，也可用目录中的商品预填。每笔询价只保留本供应商最后一次提交的有效报价。</p>
  <p role="status" v-if="message">{{message}}</p><p role="alert" v-if="error">{{error}}</p>
  <article v-if="!busy&&!rows.length&&!error">目前没有邀请您参与的开放询价。</article>
  <article v-for="r in rows" :key="r.taskId">
    <header><h2>{{productName(r.productId)}} × {{r.quantity}} 件</h2>
      <button class="primary" :disabled="busy" @click="open(r)">{{r.mine?'修改报价':'立即报价'}}</button></header>
    <small>询价编号 · {{r.taskId}}</small>
    <p>{{r.maxDeliveryDays}} 天内交付 · 至少保修 {{r.minWarrantyMonths}} 个月</p>
    <p v-if="r.specification">{{r.specification}}</p>
    <b v-if="r.mine">已响应 · 总价 {{(r.mine.unitPrice*r.quantity/100).toFixed(2)}} 元</b>
    <form v-if="active===r" @submit.prevent="submit">
      <button type="button" v-for="c in matching" :key="c.quoteId" class="refresh" @click="use(c)">引用目录 · {{(c.unitPrice/100).toFixed(2)}} 元 / 件 · {{c.deliveryDays}} 天</button>
      <div class="inputs">
        <label>最低起订量<input required type="number" min="1" :max="r.quantity" v-model.number="min"></label>
        <label>最大供货量<input required type="number" :min="r.quantity" v-model.number="max"></label>
        <label>含税到货单价（元）<input required inputmode="decimal" v-model.trim="price"></label>
        <label>交付天数<input required type="number" min="0" v-model.number="days"></label>
        <label>保修月数<input required type="number" min="0" v-model.number="months"></label>
      </div>
      <label>具体型号、规格与售后承诺<textarea required maxlength="800" v-model.trim="notes" placeholder="请说明与本次需求相关的性能、服务与限制"></textarea></label>
      <p>按 {{r.quantity}} 件计算 · 含税到货总价 <strong>{{(cents*r.quantity/100).toFixed(2)}} 元</strong></p>
      <button class="primary" :disabled="busy||!notes||!cents">提交报价</button>
      <button class="refresh" type="button" :disabled="busy" @click="active=undefined">取消</button>
    </form>
  </article>
</section>
</template>
<style scoped>
article{background:white;border:1px solid var(--border);border-radius:14px;padding:22px;margin:16px 0;overflow-wrap:anywhere}
header{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px}h2{font-size:18px;margin:0}
small,p{color:var(--text-muted);line-height:1.6}p[role=alert]{color:#b42318}
form{border-top:1px solid var(--border);padding-top:18px;margin-top:16px}
.inputs{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));margin:16px 0}
input,textarea{display:block;width:100%;padding:10px;font:inherit;border:1px solid var(--border);border-radius:8px;margin-top:6px}
textarea{min-height:80px}button{margin:4px}
</style>
