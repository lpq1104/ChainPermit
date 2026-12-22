<script setup lang="ts">
import { ref,onMounted } from 'vue'
import {requestJson} from '../api/http'
import {productName} from '../api/products'
const rows=ref<Array<{quoteId:string;productId:string;quantity:number;unitPrice:number;deliveryDays:number;warrantyMonths:number}>>([])
const name=ref(''),price=ref(''),quantity=ref<number>(),days=ref<number>(),warranty=ref<number>()
const busy=ref(false),error=ref(''),notice=ref('')
async function load(){
  try {rows.value=(await requestJson<{items:typeof rows.value}>('/gateway/supplier','/api/v1/catalog',{method:'GET'},'商品报价')).data.items}
  catch {error.value='无法读取报价，请稍后刷新。'}
}
async function submit(){
  if(busy.value)return
  error.value='';notice.value=''
  if(!/^\d+(\.\d{1,2})?$/.test(price.value)){error.value='单价需大于零且最多两位小数';return}
  const unitPrice=Number(price.value.split('.')[0])*100+Number((price.value.split('.')[1]||'').padEnd(2,'0'))
  if(!Number.isSafeInteger(unitPrice)||unitPrice<=0){error.value='请输入有效单价';return}
  busy.value=true
  try{
    await requestJson('/gateway/supplier','/api/v1/catalog',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({productName:name.value,quantity:quantity.value,unitPrice,deliveryDays:days.value,warrantyMonths:warranty.value})},'商品报价')
    notice.value='报价已发布，采购主管可以按物品名称和数量比价。'
    await load()
  }catch{error.value='发布失败，请核对名称长度、数量、金额及服务状态。'}
  finally{busy.value=false}
}
onMounted(load)
</script>
<template>
<section class="order-page">
  <div class="view-title"><h1>商品报价</h1><button class="refresh" :disabled="busy" @click="error='';load()">刷新</button></div>
  <form class="sheet" @submit.prevent="submit">
    <h2>发布采购报价</h2><p>填写商品、适用数量和单价，同一物品可以发布多份不同交期与保修条件的报价。报价发布后保留原版本，调整条件请发布新报价。</p>
    <div class="fields">
      <label>物品名称<input required v-model.trim="name" maxlength="40" placeholder="例如显示器"></label>
      <label>适用采购数量（件）<input required type="number" min="1" step="1" v-model.number="quantity"></label>
      <label>单价（元）<input required v-model.trim="price" inputmode="decimal" placeholder="最多两位小数"></label>
      <label>交付周期（天）<input required type="number" min="0" step="1" v-model.number="days"></label>
      <label>保修期（个月）<input required type="number" min="0" step="1" v-model.number="warranty"></label>
    </div>
    <p v-if="error" role="alert">{{error}}</p><p v-if="notice" role="status">{{notice}}</p>
    <button class="primary" :disabled="busy">{{busy?'发布中…':'发布报价'}}</button>
  </form>
  <article class="sheet">
    <h2>已发布报价 · {{rows.length}}</h2><p v-if="!rows.length">尚未发布报价。发布后，采购主管即可选择该物品。</p>
    <div class="scroll"><table v-if="rows.length"><thead><tr><th>物品</th><th>数量</th><th>单价</th><th>总价</th><th>交期</th><th>保修</th></tr></thead><tbody>
      <tr v-for="q in rows" :key="q.quoteId"><td>{{productName(q.productId)}}</td><td>{{q.quantity}} 件</td><td>{{(q.unitPrice/100).toFixed(2)}} 元</td><td>{{(q.unitPrice*q.quantity/100).toFixed(2)}} 元</td><td>{{q.deliveryDays}} 天</td><td>{{q.warrantyMonths}} 个月</td></tr>
    </tbody></table></div>
  </article>
</section>
</template>
<style scoped>
.order-page{display:grid;gap:18px;min-width:0}
.sheet{background:white;border:1px solid var(--border);border-radius:14px;padding:24px;overflow-wrap:anywhere}
h2{margin:0;font-size:18px}p{font-size:14px;color:var(--text-muted)}
.fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,180px),1fr));gap:16px;margin:20px 0}
label{font-size:14px}input{display:block;width:100%;padding:10px;border:1px solid var(--border);border-radius:8px;margin-top:6px;font:inherit}
.scroll{overflow:auto}table{width:100%;border-collapse:collapse;white-space:nowrap;font-size:14px}td,th{text-align:left;padding:12px;border-bottom:1px solid var(--border)}
</style>
