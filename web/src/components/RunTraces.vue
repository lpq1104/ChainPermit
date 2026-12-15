<script setup lang="ts">
import type { Trace } from '../api/types'

defineProps<{
  runId: string
  items: Trace[]
  loading: boolean
}>()

function formatTime(iso: string) {
  return iso
}

function durationMs(t: Trace) {
  return Math.max(0, Date.parse(t.finishedAt) - Date.parse(t.startedAt))
}

function businessChip([key, value]: [string, unknown]) {
  return `${key}=${String(value)}`
}
</script>

<template>
  <section class="card" aria-live="polite">
    <div class="card-head">
      <h2>执行轨迹</h2>
      <span class="hint" style="margin: 0">runId：<span class="mono">{{ runId }}</span></span>
    </div>

    <div v-if="loading && items.length === 0" class="skeleton-stack" aria-busy="true" aria-label="轨迹加载中">
      <div class="skeleton"></div>
      <div class="skeleton"></div>
    </div>

    <p v-else-if="items.length === 0" class="empty-note">暂无轨迹记录，Run 启动后按工具调用顺序记录。</p>

    <ol v-else class="trace-list">
      <li v-for="item in items" :key="item.sequence" class="trace-item">
        <div class="trace-head">
          <span class="trace-seq">#{{ item.sequence }}</span>
          <span class="trace-tool">{{ item.tool }}</span>
          <span class="trace-time">{{ formatTime(item.startedAt) }} → {{ formatTime(item.finishedAt) }}（{{ durationMs(item) }}ms）</span>
        </div>
        <div v-if="Object.keys(item.businessIds).length" class="chip-row">
          <span v-for="(value, key) in item.businessIds" :key="key" class="chip">{{ businessChip([key as string, value]) }}</span>
        </div>
        <details>
          <summary>查看输入 / 输出</summary>
          <pre>输入：{{ JSON.stringify(item.input, null, 2) }}</pre>
          <pre>输出：{{ JSON.stringify(item.output, null, 2) }}</pre>
        </details>
      </li>
    </ol>
  </section>
</template>
