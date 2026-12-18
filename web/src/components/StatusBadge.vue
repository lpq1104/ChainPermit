<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{ status: string }>()

const TONES: Record<string, { label: string; tone: string }> = {
  Running: { label: '运行中', tone: 'tone-running' },
  WaitingApproval: { label: '等待审批', tone: 'tone-waiting' },
  Completed: { label: '已完成', tone: 'tone-completed' },
  NoSolution: { label: '无解', tone: 'tone-failed' },
  Failed: { label: '失败', tone: 'tone-failed' },
  PENDING: { label: '链上待查', tone: 'tone-pending' },
  UNKNOWN: { label: '结果待查', tone: 'tone-pending' },
  VALID: { label: '链上有效', tone: 'tone-completed' },
  INVALID: { label: '链上无效', tone: 'tone-failed' },
  // 供应商订单（契约 A5）与审计核验结果（契约 A6）。
  PendingSupplier: { label: '待供应商确认', tone: 'tone-waiting' },
  Confirmed: { label: '已确认接单', tone: 'tone-completed' },
  REGISTERED: { label: '已登记', tone: 'tone-completed' },
  MISSING: { label: '缺失', tone: 'tone-pending' },
  MATCH: { label: '摘要一致', tone: 'tone-completed' },
  MISMATCH: { label: '摘要不一致', tone: 'tone-failed' },
}

const view = computed(() => TONES[props.status] ?? { label: props.status, tone: 'tone-neutral' })
</script>

<template>
  <span class="badge" :class="view.tone">
    <span class="dot" aria-hidden="true"></span>
    {{ view.label }}
  </span>
</template>
