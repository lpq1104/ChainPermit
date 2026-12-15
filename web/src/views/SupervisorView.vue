<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { agentApi, simulateApproval } from '../api/client'
import { USE_MOCK } from '../api/config'
import { ApiError, BUSINESS_ID_RE, type ApiSuccess, type Run, type Trace } from '../api/types'
import RunTraces from '../components/RunTraces.vue'
import StatusBadge from '../components/StatusBadge.vue'
import { clearSession, confirmRun, discardAttempt, isUnconfirmedAttempt, restoreIds, saveAttempt, session } from '../stores/session'

const taskIdInput = ref('')
const runIdInput = ref('')
const run = ref<Run | null>(null)
const traces = ref<Trace[]>([])
const busy = ref(false)
const tracesLoading = ref(false)
const errorMsg = ref('')
const pendingInfo = ref<{ runId: string; operationId: string } | null>(null)
const pollError = ref('')
const lastMetaMode = ref<'' | 'mock' | 'real'>('')
const pollFailures = ref(0)

function newRunId() {
  return `run_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`
}

function noteMode(res: ApiSuccess<unknown>) {
  const mode = res.meta?.mode
  if (mode === 'mock' || mode === 'real') lastMetaMode.value = mode
}

function applyRun(runId: string, data: Run): boolean {
  // 响应身份校验：响应的 runId 必须与请求一致才采纳（契约 A2：返回的就是请求的对象）。
  // 不一致说明响应不可信，忽略该响应：不更新页面、不加载轨迹、不确认尝试。
  if (data.runId !== runId) {
    errorMsg.value = `响应的 runId（${data.runId}）与请求（${runId}）不一致，已忽略该响应，原 ID 已保留`
    return false
  }
  run.value = data
  // 成功取到该 Run（runId+taskId 匹配）即确认：清除未确认尝试、更新已确认记录，
  // 不依赖临时待查横幅（刷新后横幅会丢，恢复记录不会）。
  confirmRun(runId, data.taskId)
  if (pendingInfo.value?.runId === runId) pendingInfo.value = null
  return true
}

function applyError(err: unknown, runId?: string) {
  if (err instanceof ApiError) {
    errorMsg.value = `${err.code}（HTTP ${err.httpStatus}）：${err.message}`
    if (err.pending && runId) {
      // 结果待查：记录本次尝试的原 runId，只能按该 ID 查询，不查其他 Run
      pendingInfo.value = { runId, operationId: err.operationId ?? err.recovery?.operationId ?? '' }
    }
    // 404 只表示“当前查询未查到”，不能证明启动未生效（可能尚未持久化或尚未生效），
    // 因此不清除未确认尝试：可稍后继续按原 ID 查询或按原参数重试。
  } else {
    errorMsg.value = '请求失败：未知错误'
  }
}

let querySeq = 0
let pollTimer: number | undefined
let alive = true

async function loadTraces(runId: string, seq: number) {
  tracesLoading.value = true
  try {
    const tr = await agentApi.getTraces(runId)
    if (seq !== querySeq) return
    noteMode(tr)
    traces.value = tr.data.items
  } catch (err) {
    if (seq !== querySeq) return
    if (err instanceof ApiError && err.httpStatus === 404) {
      traces.value = []
    } else {
      throw err
    }
  } finally {
    if (seq === querySeq) tracesLoading.value = false
  }
}

async function refreshRun(runId: string) {
  cancelPoll()
  const seq = ++querySeq
  busy.value = true
  errorMsg.value = ''
  pollError.value = ''
  try {
    const res = await agentApi.getRun(runId)
    if (seq !== querySeq) return
    noteMode(res)
    if (applyRun(runId, res.data)) await loadTraces(runId, seq)
  } catch (err) {
    if (seq !== querySeq) return
    applyError(err, runId)
  } finally {
    if (seq === querySeq) busy.value = false
  }
  schedulePoll(runId)
}

// Run 异步执行：Running 期间按 agent 服务同款 2 秒节奏静默轮询，
// 离开 Running（等待审批 / 终态 / 待查）即停止，不产生额外启动请求。
function schedulePoll(runId: string) {
  if (!alive) return
  window.clearTimeout(pollTimer)
  if (run.value?.runId !== runId || run.value.status !== 'Running') return
  pollTimer = window.setTimeout(() => void pollRun(runId), 2000)
}

function cancelPoll() {
  window.clearTimeout(pollTimer)
}

async function pollRun(runId: string) {
  // 后台轮询不递增 querySeq：前台操作使轮询结果过期，轮询不得抢占前台请求。
  const seq = querySeq
  try {
    const res = await agentApi.getRun(runId)
    if (seq !== querySeq || busy.value || run.value?.runId !== runId) return
    noteMode(res)
    if (applyRun(runId, res.data)) await loadTraces(runId, seq)
    if (seq !== querySeq || busy.value || run.value?.runId !== runId) return
    pollFailures.value = 0
    pollError.value = ''
  } catch {
    // 轮询失败静默重试：连续失败后提示数据可能过期，保留原 runId。
    if (seq !== querySeq || busy.value) return
    pollFailures.value++
    if (pollFailures.value >= 3) {
      pollError.value = '自动轮询已连续失败 3 次，当前显示的可能是上次成功查询的结果，可点击“刷新”重试。'
    }
  }
  schedulePoll(runId)
}

async function onStart() {
  const taskId = taskIdInput.value.trim()
  errorMsg.value = ''
  if (!taskId || !BUSINESS_ID_RE.test(taskId)) {
    errorMsg.value = 'INVALID_ARGUMENT：taskId 需为 1—96 位 ASCII 字母数字、下划线或短横线'
    return
  }
  // 存在未确认尝试时不得换号重试：先点“按保存的 ID 恢复”用 GET 确认结果；
  // 确要重试 POST 也只能复用原 runId / taskId（契约 A3：结果未知沿用原编号原参数）。
  const attempt = session.attempt
  let runId: string
  if (attempt && isUnconfirmedAttempt()) {
    if (attempt.taskId !== taskId) {
      errorMsg.value = `存在未确认的启动尝试（runId=${attempt.runId}，taskId=${attempt.taskId}），请先点击“按保存的 ID 恢复”按原 ID 查询确认结果，再启动其他任务`
      return
    }
    runId = attempt.runId
  } else {
    runId = runIdInput.value.trim() || newRunId()
    if (!BUSINESS_ID_RE.test(runId)) {
      errorMsg.value = 'INVALID_ARGUMENT：runId 需为 1—96 位 ASCII 字母数字、下划线或短横线'
      return
    }
  }
  runIdInput.value = runId // 写回输入框：后续重试不再换号
  // 发送前先持久化原编号与原参数：响应丢失或结果待查时可按原 ID 恢复（契约 A3）。
  if (pendingInfo.value && pendingInfo.value.runId !== runId) pendingInfo.value = null
  const attemptBefore = session.attempt
  saveAttempt({ runId, taskId })
  // 本次 POST 是否为对更早未知结果的同参数重试：重试得到 503 不能证明首次未生效。
  const retryOfAttempt = !!attemptBefore && attemptBefore.runId === runId && attemptBefore.taskId === taskId
  cancelPoll()
  const seq = ++querySeq
  busy.value = true
  try {
    const res = await agentApi.startRun(runId, taskId)
    if (seq !== querySeq) return
    noteMode(res)
    if (applyRun(runId, res.data)) {
      await loadTraces(res.data.runId, seq)
      schedulePoll(res.data.runId)
    }
  } catch (err) {
    if (seq !== querySeq) return
    if (
      err instanceof ApiError
      && ((err.httpStatus === 400 && !retryOfAttempt)
        || (err.httpStatus === 409 && err.code === 'IDEMPOTENCY_CONFLICT')
        || (err.httpStatus === 503 && err.code === 'DEPENDENCY_UNAVAILABLE' && !retryOfAttempt))
    ) {
      // 仅当本次请求就是该尝试的首次发送时，400（明确拒绝）/ 503（确定未发送）才能证明
      // 该尝试未绑定成功结果；对更早未知结果的同参数重试失败，不能证明首次未生效，保留原尝试。
      // 409 IDEMPOTENCY_CONFLICT 表示该编号已绑定不同输入，无论第几次都丢弃本次尝试。
      discardAttempt()
    }
    applyError(err, runId)
  } finally {
    if (seq === querySeq) busy.value = false
  }
}

async function onRestore() {
  const ids = restoreIds()
  if (!ids) return
  runIdInput.value = ids.runId
  taskIdInput.value = ids.taskId
  await refreshRun(ids.runId)
}

// 表单提交（回车 / 提交按钮）：存在未确认尝试时只按原 ID 查询（GET），不重发 POST；
// 重试须显式点击“按原参数重试”，避免把查询误当成重发。
function onSubmit() {
  if (busy.value) return
  if (hasAttempt.value) void onRestore()
  else void onStart()
}

async function onSimulateApproval() {
  if (!run.value) return
  busy.value = true
  errorMsg.value = ''
  try {
    const res = await simulateApproval(run.value.runId)
    noteMode(res)
    run.value = res.data
    await loadTraces(run.value.runId, ++querySeq)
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

const savedIds = computed(() => session.attempt ?? session.confirmed)
const savedTag = computed(() => (isUnconfirmedAttempt() ? '（启动尝试，未确认）' : ''))
// 存在未确认尝试时：主按钮为“按原参数重试”（重发 POST），恢复按钮突出为主操作（仅 GET）
const hasAttempt = computed(() => isUnconfirmedAttempt())

onMounted(() => {
  alive = true
  const ids = restoreIds()
  if (ids) {
    runIdInput.value = ids.runId
    taskIdInput.value = ids.taskId
    void refreshRun(ids.runId)
  }
})

onUnmounted(() => {
  alive = false
  querySeq++ // 使在途响应过期，离页后不再更新页面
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
      <form class="form-row" @submit.prevent="onSubmit">
        <label class="field">
          <span>taskId（必填）</span>
          <input v-model="taskIdInput" name="taskId" placeholder="如 demo01_task" autocomplete="off" />
        </label>
        <label class="field">
          <span>runId（留空自动生成）</span>
          <input v-model="runIdInput" name="runId" placeholder="如 demo01_run" autocomplete="off" />
        </label>
        <template v-if="hasAttempt">
          <button type="submit" class="btn btn-primary" :disabled="busy || !savedIds">按保存的 ID 恢复</button>
          <button type="button" class="btn" :disabled="busy" @click="onStart">按原参数重试</button>
        </template>
        <template v-else>
          <button type="submit" class="btn btn-primary" :disabled="busy">启动 Run</button>
          <button type="button" class="btn" :disabled="busy || !savedIds" @click="onRestore">按保存的 ID 恢复</button>
        </template>
      </form>
      <p v-if="savedIds" class="hint">
        已保存{{ savedTag }}：<span class="mono">runId={{ savedIds.runId }}</span>，<span class="mono">taskId={{ savedIds.taskId }}</span>
        <button type="button" class="btn-link" @click="clearSession">清除</button>
      </p>
      <p v-else class="hint">尚无保存的 Run。启动或恢复查询成功后会记录 runId，页面刷新后可按原 ID 恢复。</p>
    </div>

    <p v-if="!USE_MOCK && lastMetaMode === 'mock'" class="hint">
      后端响应 meta.mode=mock：AI 服务当前运行在 mock 模式，显示的不是真实链上结果。
    </p>

    <p v-if="errorMsg" class="banner banner-error" role="alert">
      <span>{{ errorMsg }}</span>
      <span v-if="errorMsg.includes('INVALID_ARGUMENT')">请修正输入后重试。</span>
      <span v-else-if="errorMsg.includes('DEPENDENCY_UNAVAILABLE') || errorMsg.includes('NETWORK_ERROR')">可稍后按原 ID 重试，不产生新编号。</span>
    </p>

    <p v-if="pollError" class="banner banner-error" role="alert">
      <span>{{ pollError }}</span>
    </p>

    <div v-if="pendingInfo" class="banner banner-pending" role="status">
      <span>结果待查：请求已提交或可能已提交，请按原 runId 查询，不要重新启动。runId：<span class="pending-op">{{ pendingInfo.runId }}</span>，operationId：<span class="pending-op">{{ pendingInfo.operationId }}</span></span>
      <span class="spacer"></span>
      <button type="button" class="btn" :disabled="busy" @click="refreshRun(pendingInfo.runId)">按原 ID 查询</button>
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

