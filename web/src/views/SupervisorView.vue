<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { agentApi, simulateApproval } from '../api/client'
import { USE_MOCK } from '../api/config'
import { ApiError, BUSINESS_ID_RE, type Run, type Trace } from '../api/types'
import RunTraces from '../components/RunTraces.vue'
import StatusBadge from '../components/StatusBadge.vue'
import { clearSession, saveSession, session } from '../stores/session'

const taskIdInput = ref('')
const runIdInput = ref('')
const run = ref<Run | null>(null)
const traces = ref<Trace[]>([])
const busy = ref(false)
const tracesLoading = ref(false)
const errorMsg = ref('')
const pendingOpId = ref('')

function newRunId() {
  return `run_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`
}

function applyError(err: unknown) {
  if (err instanceof ApiError) {
    errorMsg.value = `${err.code}（HTTP ${err.httpStatus}）：${err.message}`
    if (err.pending) {
      pendingOpId.value = err.operationId ?? err.recovery?.operationId ?? ''
    }
  } else {
    errorMsg.value = '请求失败：未知错误'
  }
}

async function loadTraces(runId: string) {
  tracesLoading.value = true
  try {
    const res = await agentApi.getTraces(runId)
    traces.value = res.data.items
  } catch (err) {
    if (err instanceof ApiError && err.httpStatus === 404) {
      traces.value = []
    } else {
      applyError(err)
    }
  } finally {
    tracesLoading.value = false
  }
}

async function refreshRun(runId: string) {
  busy.value = true
  errorMsg.value = ''
  pendingOpId.value = ''
  try {
    const res = await agentApi.getRun(runId)
    run.value = res.data
    await loadTraces(runId)
  } catch (err) {
    applyError(err)
  } finally {
    busy.value = false
  }
  schedulePoll(runId)
}

// Run 异步执行：Running 期间按 agent 服务同款 2 秒节奏静默轮询，
// 离开 Running（等待审批 / 终态 / 待查）即停止，不产生额外启动请求。
let pollTimer: number | undefined

function schedulePoll(runId: string) {
  window.clearTimeout(pollTimer)
  if (run.value?.runId !== runId || run.value.status !== 'Running') return
  pollTimer = window.setTimeout(() => void pollRun(runId), 2000)
}

async function pollRun(runId: string) {
  try {
    const res = await agentApi.getRun(runId)
    if (run.value?.runId === runId) {
      run.value = res.data
      const tr = await agentApi.getTraces(runId)
      if (run.value?.runId === runId) traces.value = tr.data.items
    }
  } catch {
    // 轮询失败静默处理：保留当前状态与原 runId，待查时按原 ID 恢复。
  }
  schedulePoll(runId)
}

async function onStart() {
  const taskId = taskIdInput.value.trim()
  errorMsg.value = ''
  pendingOpId.value = ''
  if (!taskId || !BUSINESS_ID_RE.test(taskId)) {
    errorMsg.value = 'INVALID_ARGUMENT：taskId 需为 1—96 位 ASCII 字母数字、下划线或短横线'
    return
  }
  const runId = runIdInput.value.trim() || newRunId()
  if (!BUSINESS_ID_RE.test(runId)) {
    errorMsg.value = 'INVALID_ARGUMENT：runId 需为 1—96 位 ASCII 字母数字、下划线或短横线'
    return
  }
  busy.value = true
  try {
    const res = await agentApi.startRun(runId, taskId)
    run.value = res.data
    saveSession({ runId: res.data.runId, taskId: res.data.taskId })
    await loadTraces(res.data.runId)
    schedulePoll(res.data.runId)
  } catch (err) {
    // 请求已发出即保存原 runId 与原 taskId：结果待查时沿用原编号恢复，不重复启动（契约 A3）。
    if (err instanceof ApiError && err.httpStatus !== 400) {
      saveSession({ runId, taskId })
    }
    applyError(err)
  } finally {
    busy.value = false
  }
}

async function onRestore() {
  if (!session.saved) return
  runIdInput.value = session.saved.runId
  taskIdInput.value = session.saved.taskId
  await refreshRun(session.saved.runId)
}

async function onSimulateApproval() {
  if (!run.value) return
  busy.value = true
  errorMsg.value = ''
  try {
    const res = await simulateApproval(run.value.runId)
    run.value = res.data
    await loadTraces(run.value.runId)
  } catch (err) {
    applyError(err)
  } finally {
    busy.value = false
  }
}

const kvItems = computed(() => {
  const r = run.value
  if (!r) return []
  const entries: Array<[string, string | undefined]> = [
    ['runId', r.runId],
    ['taskId', r.taskId],
    ['planId', r.planId],
    ['approvalId', r.approvalId],
    ['permitId', r.permitId],
    ['requestId', r.requestId],
    ['executionId', r.executionId],
    ['operationId', r.operationId],
    ['reason', r.reason],
    ['createdAt', r.createdAt],
    ['updatedAt', r.updatedAt],
  ]
  return entries
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => ({ k, v: v as string }))
})

onMounted(() => {
  if (session.saved) {
    runIdInput.value = session.saved.runId
    taskIdInput.value = session.saved.taskId
    void refreshRun(session.saved.runId)
  }
})

onUnmounted(() => {
  window.clearTimeout(pollTimer)
})
</script>

<template>
  <section class="stack">
    <header class="page-head">
      <div>
        <h1>采购主管 · AI Run</h1>
        <p class="sub">输入 taskId 启动智能体 Run，查看运行状态与工具轨迹。刷新后按保存的 runId 恢复查询；结果待查时沿用原 ID，不重复启动。</p>
      </div>
      <StatusBadge v-if="run" :status="run.status" />
    </header>

    <div class="card">
      <h2>启动 / 恢复 Run</h2>
      <form class="form-row" @submit.prevent="onStart">
        <label class="field">
          <span>taskId（必填）</span>
          <input v-model="taskIdInput" name="taskId" placeholder="如 demo01_task" autocomplete="off" />
        </label>
        <label class="field">
          <span>runId（留空自动生成）</span>
          <input v-model="runIdInput" name="runId" placeholder="如 demo01_run" autocomplete="off" />
        </label>
        <button type="submit" class="btn btn-primary" :disabled="busy">启动 Run</button>
        <button type="button" class="btn" :disabled="busy || !session.saved" @click="onRestore">按保存的 ID 恢复</button>
      </form>
      <p v-if="session.saved" class="hint">
        已保存：<span class="mono">runId={{ session.saved.runId }}</span>，<span class="mono">taskId={{ session.saved.taskId }}</span>
        <button type="button" class="btn-link" @click="clearSession">清除</button>
      </p>
      <p v-else class="hint">尚无保存的 Run。启动或恢复查询成功后会记录 runId，页面刷新后可按原 ID 恢复。</p>
    </div>

    <p v-if="errorMsg" class="banner banner-error" role="alert">
      <span>{{ errorMsg }}</span>
      <span v-if="errorMsg.includes('INVALID_ARGUMENT')">请修正输入后重试。</span>
      <span v-else-if="errorMsg.includes('DEPENDENCY_UNAVAILABLE') || errorMsg.includes('NETWORK_ERROR')">可稍后按原 ID 重试，不产生新编号。</span>
    </p>

    <div v-if="pendingOpId" class="banner banner-pending" role="status">
      <span>结果待查：请求已提交或可能已提交，请按原 runId 查询，不要重新启动。operationId：<span class="pending-op">{{ pendingOpId }}</span></span>
      <span class="spacer"></span>
      <button type="button" class="btn" :disabled="busy" @click="run && refreshRun(run.runId)">按原 ID 查询</button>
    </div>

    <div v-if="run" class="card">
      <div class="card-head">
        <h2>运行状态</h2>
        <div class="actions">
          <StatusBadge :status="run.status" />
          <button type="button" class="btn" :disabled="busy" @click="refreshRun(run.runId)">刷新</button>
          <button
            v-if="USE_MOCK && run.status === 'WaitingApproval'"
            type="button"
            class="btn"
            :disabled="busy"
            @click="onSimulateApproval"
          >
            模拟审批通过（mock）
          </button>
        </div>
      </div>
      <dl class="kv">
        <div v-for="item in kvItems" :key="item.k">
          <dt>{{ item.k }}</dt>
          <dd>{{ item.v }}</dd>
        </div>
        <div v-if="run.error">
          <dt>error</dt>
          <dd class="plain">{{ run.error.code }}：{{ run.error.message }}</dd>
        </div>
      </dl>
      <p v-if="run.unmetConstraints && run.unmetConstraints.length" class="hint">
        未满足约束：<span class="mono">{{ run.unmetConstraints.join('、') }}</span>
      </p>
    </div>
    <div v-else-if="!busy && !errorMsg" class="card">
      <h2>运行状态</h2>
      <p class="empty-note">尚未启动 Run。输入 taskId 后点击“启动 Run”。</p>
    </div>
    <div v-else-if="busy && !run" class="card" aria-busy="true" aria-label="加载中">
      <h2>运行状态</h2>
      <div class="skeleton-stack" style="margin-top: 12px">
        <div class="skeleton"></div>
      </div>
    </div>

    <RunTraces v-if="run" :run-id="run.runId" :items="traces" :loading="tracesLoading" />
  </section>
</template>

