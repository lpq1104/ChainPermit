<script setup lang="ts">
import { productName } from '../api/products'
import {ref} from 'vue'
import { ShieldCheck, Copy } from 'lucide-vue-next'
import type { Order } from '../api/types'
const props = defineProps<{order:Order;node:string;time:string;supplier?:boolean}>()
const copied = ref('')
const money = (value:number) => (value/100).toLocaleString('zh-CN',{style:'currency',currency:'CNY'})
async function copy(){
  try { await navigator.clipboard.writeText(props.order.orderId); copied.value='已复制' }
  catch { copied.value='请手动复制' }
}
</script>
<template>
  <article class="sheet">
    <div class="tools">
      <h2>{{productName(order.planSnapshot.productId)}} × {{order.planSnapshot.quantity}}</h2>
      <span class="state" :class="{attention:order.status!=='Confirmed'}">{{order.status==='Confirmed'?'已确认接单':'待确认接单'}}</span>
      <strong class="total">{{money(order.amount)}}</strong>
    </div>
    <div class="facts">
      <span>采购方<b>采购机构</b></span>
      <span>供应商<b>{{order.supplierId.replace('supplier_','供应商 ')}}</b></span>
      <span>商品单价<b>{{money(order.planSnapshot.unitPrice)}}</b></span>
      <span>交付周期<b>{{order.planSnapshot.deliveryDays}} 天</b></span>
      <span>保修期<b>{{order.planSnapshot.warrantyMonths}} 个月</b></span>
    </div>
    <div class="tools"><span class="number">订单号 {{order.orderId}}</span><button class="btn-link" @click="copy"><Copy :size="15"/>{{copied||'复制'}}</button></div>
    <div class="tools origin"><ShieldCheck :size="18"/>{{supplier?'供应':'审计'}}组织节点 · {{node}} · {{new Date(time).toLocaleString('zh-CN')}} 读取</div>
    <details v-if="supplier"><summary>查看订单交易与方案摘要</summary><p>创建交易 · {{order.createTxId}}</p>方案摘要 · {{order.planHash}}</details>
  </article>
</template>
<style>
.order-page{display:grid;grid-template-columns:minmax(0,1fr);gap:18px;overflow-wrap:anywhere;line-height:1.6}
.order-page .sheet{background:white;border:1px solid var(--border);border-radius:14px;padding:clamp(16px,2.2vw,28px);box-shadow:var(--shadow)}
.order-page .tools{display:flex;align-items:center;flex-wrap:wrap;gap:12px}
.order-page .total{margin-left:auto;font-size:22px;letter-spacing:-.5px}
.order-page .facts{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;background:#f5f8fa;border-radius:10px;padding:16px;margin:18px 0}
.order-page .facts span,.order-page .number,.order-page p,.order-page small{font-size:14px;color:var(--text-muted)}
.order-page .facts b{display:block;color:var(--text);font-size:17px}
.order-page .origin{color:var(--accent);font-size:13px;margin-top:12px;gap:6px}
.order-page h2{font-size:18px;margin:0}
.order-page details{margin:12px 0;font-size:14px}
.order-page summary{cursor:pointer;color:var(--accent);font-weight:600}
.order-page .notice{margin-top:14px;padding:14px 18px;background:#fff5e4;color:#874c07;border-radius:10px}
.order-page .notice.ok{background:var(--accent-soft);color:var(--accent)}
.order-page .notice .tools{margin-top:12px}
@media(max-width:680px){.order-page .facts{grid-template-columns:1fr 1fr}.order-page .total{font-size:18px}}
</style>
