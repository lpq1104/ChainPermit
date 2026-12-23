<script setup lang="ts">
import { ref,onMounted } from 'vue'
import {requestJson} from '../api/http'
import {productName} from '../api/products'
const supplierId=ref('')
const rows=ref<Array<{quoteId:string;productId:string;quantity:number;minQuantity?:number;unitPrice:number;deliveryDays:number;warrantyMonths:number}>>([])
const minimum=ref<number>(1)
const name=ref(''),price=ref(''),quantity=ref<number>(),days=ref<number>(),warranty=ref<number>()
const busy=ref(false),error=ref(''),notice=ref('')
async function load(){
  try {const result=(await requestJson<{supplierId:string;items:typeof rows.value}>('/gateway/supplier','/api/v1/catalog',{method:'GET'},'商品报价')).data
    rows.value=result.items
    supplierId.value=result.supplierId
  }
  catch {error.value='无法读取报价，请稍后刷新。'}
}
const menu=ref(''),editing=ref('')
type Quote=(typeof rows.value)[number]
function fill(q?:Quote){
  editing.value=q?.quoteId??''
  menu.value=error.value=notice.value=''
  name.value=q?productName(q.productId):''
  price.value=q?(q.unitPrice/100).toFixed(2):''
  minimum.value=q?.minQuantity??q?.quantity??1
  quantity.value=q?.quantity
  days.value=q?.deliveryDays
  warranty.value=q?.warrantyMonths
  if(q) document.querySelector<HTMLInputElement>('.order-page form input')?.focus()
}
async function remove(q:Quote){
  menu.value=''
  if(busy.value||!window.confirm('删除「'+productName(q.productId)+'」的这条报价？历史订单仍保留原报价。'))return
  busy.value=true
  error.value=notice.value=''
  try{
    await requestJson('/gateway/supplier','/api/v1/catalog/'+q.quoteId+'/delete',
      {method:'POST',headers:{'Content-Type':'application/json'},body:'{}'},'删除报价')
    if(editing.value===q.quoteId)fill()
    notice.value='报价已删除。'
    await load()
  }catch{error.value='删除失败，请刷新报价后重试。'}
  finally{busy.value=false}
}
async function submit(){
  if(busy.value)return
  error.value='';notice.value=''
  if(!quantity.value||minimum.value>quantity.value){error.value='起订量不能大于最大供货量';return}
  if(!/^\d+(\.\d{1,2})?$/.test(price.value)){error.value='单价需大于零且最多两位小数';return}
  const unitPrice=Number(price.value.split('.')[0])*100+Number((price.value.split('.')[1]||'').padEnd(2,'0'))
  if(!Number.isSafeInteger(unitPrice)||unitPrice<=0){error.value='请输入有效单价';return}
  busy.value=true
  try{
    await requestJson('/gateway/supplier','/api/v1/catalog'+(editing.value?'/'+editing.value+'/edit':''),{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({productName:name.value,minQuantity:minimum.value,quantity:quantity.value,unitPrice,deliveryDays:days.value,warrantyMonths:warranty.value})},'商品报价')
    const changed=!!editing.value
    fill()
    notice.value=changed?'报价已修改。':'报价已发布。请到询价大厅响应具体采购需求。'
    await load()
  }catch{error.value='保存失败，请核对名称长度、数量、金额及服务状态。'}
  finally{busy.value=false}
}
onMounted(load)
</script>
<template>
<section class="order-page">
  <div class="view-title"><h1>商品报价 <small v-if="supplierId">· {{supplierId.replace('supplier_', '供应商 ')}}</small></h1><button class="refresh" :disabled="busy" @click="error='';load()">刷新</button></div>
  <form class="sheet" @submit.prevent="submit">
    <h2>{{editing?'修改报价':'发布采购报价'}}</h2><p>按供货区间维护参考价。目录仅用于预填，参加询价需在询价大厅确认报价。</p>
    <div class="fields">
      <label>物品名称<input required v-model.trim="name" maxlength="40" ></label>
      <label>最大供货量（件）<input required type="number" min="1" step="1" v-model.number="quantity"></label>
      <label>单价（元）<input required v-model.trim="price" inputmode="decimal" placeholder="最多两位小数"></label>
      <label>交付周期（天）<input required type="number" min="0" step="1" v-model.number="days"></label>
      <label>保修期（个月）<input required type="number" min="0" step="1" v-model.number="warranty"></label>
      <label>最低起订量（件）<input required type="number" min="1" step="1" v-model.number="minimum"></label>
    </div>
    <p v-if="error" role="alert">{{error}}</p><p v-if="notice" role="status">{{notice}}</p>
    <button class="primary" :disabled="busy">{{busy?'保存中…':editing?'保存修改':'发布报价'}}</button>
    <button type="button" v-if="editing" :disabled="busy" @click="fill()">取消修改</button>
  </form>
  <article class="sheet">
    <h2>已发布报价 · {{rows.length}}</h2><p v-if="!rows.length">尚未发布报价。发布后，采购主管即可选择该物品。</p>
    <div class="scroll"><table v-if="rows.length"><thead><tr><th>物品</th><th>供货范围</th><th>单价</th><th>交期</th><th>保修</th><th>操作</th></tr></thead><tbody>
      <tr v-for="q in rows" :key="q.quoteId"><td>{{productName(q.productId)}}</td><td>{{q.minQuantity??q.quantity}} – {{q.quantity}} 件</td><td>{{(q.unitPrice/100).toFixed(2)}} 元</td><td>{{q.deliveryDays}} 天</td><td>{{q.warrantyMonths}} 个月</td>
        <td @keydown.esc="menu=''">
          <button type="button" aria-label="报价操作" :aria-expanded="menu===q.quoteId" :disabled="busy" @click="menu=menu===q.quoteId?'':q.quoteId">•••</button>
          <template v-if="menu===q.quoteId">
            <button :disabled="busy" @click="fill(q)">修改</button>
            <button class="remove" :disabled="busy" @click="remove(q)">删除</button>
          </template>
        </td></tr>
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
button:not(.primary){background:transparent;border:0;color:#2357a0;cursor:pointer;padding:8px}
button.remove{color:#b42318}
.scroll{overflow:auto}table{width:100%;border-collapse:collapse;white-space:nowrap;font-size:14px}td,th{text-align:left;padding:12px;border-bottom:1px solid var(--border)}
</style>
