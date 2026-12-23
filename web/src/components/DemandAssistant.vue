<script lang="ts">
export interface Draft {
  itemName:string|null
  quantity:number|null
  budgetYuan:string|null
  maxDeliveryDays:number|null
  minWarrantyMonths:number|null
  specification:string
  priorities:string
  questions:string[]
}
</script>
<script setup lang="ts">
import { ref } from 'vue'
import { requestJson } from '../api/http'

const emit=defineEmits<{apply:[draft:Draft]}>()
const text=ref('')
const busy=ref(false)
const error=ref('')
const result=ref<Draft>()
const applied=ref(false)
async function extract() {
  busy.value=true
  result.value=undefined
  applied.value=false
  error.value=''
  try {
    result.value=(await requestJson<Draft>('/gateway/agent','/api/v1/demand-draft',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text:text.value})
    },'智能体')).data
  } catch {
    error.value='未能生成有效草稿，请稍后重试或手动填写。下方表单保持原样。'
  } finally { busy.value=false }
}
function apply(){
  if(!result.value)return
  emit('apply',result.value)
  result.value=undefined
  applied.value=true
}
</script>
<template>
  <details class="assistant">
    <summary>用 AI 整理采购需求（可选）</summary>
    <p>这段文字将发送给 DeepSeek。请勿输入个人信息或机密资料。一次描述一种商品。</p>
    <textarea v-model.trim="text" maxlength="2000" rows="3" :disabled="busy" aria-label="需求原文"
      placeholder="例如：机房要买 37 把有线键盘，总预算 4000 元，7 天内到货，保修至少一年，最好静音。"
      @input="result=undefined;applied=false;error=''"></textarea>
    <button type="button" class="refresh" :disabled="busy||!text" @click="extract">{{busy?'正在整理…':'分析需求'}}</button>
    <p v-if="error" role="alert">{{error}}</p>
    <p v-if="applied" role="status">已填入，尚未保存。请补齐空项，并检查公开内容。</p>
    <div v-if="result" aria-live="polite">
      <dl>
        <dt>品名</dt><dd>{{result.itemName??'待补充'}}</dd>
        <dt>数量（件）</dt><dd>{{result.quantity??'待补充'}}</dd>
        <dt>总预算（元）</dt><dd>{{result.budgetYuan??'待补充'}}</dd>
        <dt>最长交期（天）</dt><dd>{{result.maxDeliveryDays??'待补充'}}</dd>
        <dt>最低保修（月）</dt><dd>{{result.minWarrantyMonths??'待补充'}}</dd>
        <dt>公开规格</dt><dd>{{result.specification||'未填写'}}</dd>
        <dt>内部偏好</dt><dd>{{result.priorities||'未填写'}}</dd>
      </dl>
      <p v-for="q in result.questions" :key="q">请确认 · {{q}}</p>
      <p>可补充原文后重新分析。填入会替换下方内容，缺失项会清空。请核对总预算、单位，并从公开规格中移除敏感信息。</p>
      <button type="button" class="primary" @click="apply">替换表单内容并继续编辑</button>
    </div>
  </details>
</template>
<style scoped>
.assistant{padding:16px;background:#f2f7fa;border:1px solid #d8e4ed;border-radius:12px;margin:14px 0}
summary{cursor:pointer;font-weight:600;color:#18566b}
textarea{width:100%;box-sizing:border-box;margin-bottom:10px}
dl{display:grid;grid-template-columns:8em minmax(0,1fr);gap:8px}
dd{margin:0;overflow-wrap:anywhere;white-space:pre-wrap}
</style>
