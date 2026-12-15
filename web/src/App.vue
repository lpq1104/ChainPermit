<script setup lang="ts">
import { computed } from 'vue'
import { USE_MOCK } from './api/config'

const modeLabel = computed(() => (USE_MOCK ? 'mock 模式' : 'real 模式'))
</script>

<template>
  <header class="topbar">
    <div class="brand">
      <span class="brand-dot" aria-hidden="true"></span>
      链证 ChainPermit 操作台
    </div>
    <nav class="topnav" aria-label="角色导航">
      <RouterLink to="/supervisor">采购主管</RouterLink>
      <RouterLink to="/supplier">供应商</RouterLink>
      <RouterLink to="/audit">审计</RouterLink>
    </nav>
    <span class="mode-badge" :class="USE_MOCK ? 'mock' : 'real'" role="status">{{ modeLabel }}</span>
    <span class="session-note">浏览器会话：主管 / 供应商 / 审计令牌仅本地配置</span>
  </header>

  <main class="page">
    <RouterView />
  </main>

  <footer class="page-footer">
    ChainPermit 课程项目 · 前端操作台 · 接口契约 docs/api-contract.md
  </footer>
</template>
