<script setup lang="ts">
import { ref } from 'vue'
import { BASE_URLS, USE_MOCK } from '../api/config'
import { fetchHealth, type HealthResult } from '../api/health'

const health = ref<HealthResult | null>(null)
const healthError = ref('')
const checking = ref(false)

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
</script>

<template>
  <section class="stack">
    <header class="page-head">
      <div>
        <h1>供应商工作台</h1>
        <p class="sub">本轮交付页面骨架。目录核验、凭证确认与结果展示待 D6—8 接真实服务后联调。</p>
      </div>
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

    <div class="card">
      <h2>待联调功能</h2>
      <ul class="todo-list">
        <li>商品目录与报价查询（供应商会话）</li>
        <li>订单核验与凭证确认（确认 orderId）</li>
        <li>业务状态与交易状态分栏展示，UNKNOWN 显示待查并按原 operation 轮询</li>
      </ul>
      <div class="placeholder-box">页面骨架预留区：接口样例就绪后按契约 A5 填充。</div>
    </div>
  </section>
</template>
