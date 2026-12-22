<script setup lang="ts">
import { readContext, writeContext } from '../api/session'
import { computed, onMounted, ref } from 'vue'
import { auditApi } from '../api/audit'
import { MAX_EVIDENCE_BYTES, decodeStrictBase64 } from '../api/base64'
import { BASE_URLS, USE_MOCK } from '../api/config'
import { fetchHealth, type HealthResult } from '../api/health'
import { ApiError, type AuditEvidenceList, type AuditOrder, type EvidenceVerifyResult } from '../api/types'
import StatusBadge from '../components/StatusBadge.vue'

const SESSION_KEY = 'chainpermit.audit.session.v1'

const health = ref<HealthResult | null>(null)
const healthError = ref('')
const checking = ref(false)

const orderId = ref('')
const auditOrder = ref<AuditOrder | null>(null)
const evidence = ref<AuditEvidenceList | null>(null)
const orderError = ref('')
const evidenceError = ref('')
const loading = ref(false)
const evidenceLoading = ref(false)

const evidenceId = ref('')
const contentBase64 = ref('')
const omitContent = ref(false)
const verifying = ref(false)
const verifyError = ref('')
const verifyResult = ref<EvidenceVerifyResult | null>(null)

/** 已加载关联的订单号：证据清单与核验都绑定它，切单后不沿用上一单的状态。 */
const loadedOrderId = ref('')
// 慢响应不得覆盖更新的操作：关联、证据、核验、文件读取各自独立计数，只采纳最新一次。
let orderSeq = 0
let evidenceSeq = 0
let verifySeq = 0
let fileSeq = 0
/** 本地文件正在读入：此时核验按钮禁用，避免提交旧内容或误提交零字节。 */
const readingFile = ref(false)

const orderStatus = computed(() => String(auditOrder.value?.order?.status ?? '—'))
const orderAmount = computed(() => Number(auditOrder.value?.order?.amount ?? 0))
const missingText = computed(() => (auditOrder.value?.missing.length ? auditOrder.value.missing.join('、') : ''))

async function onCheckHealth() {
  checking.value = true
  healthError.value = ''
  health.value = null
  try {
    const res = await fetchHealth('audit')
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

function money(fen: number) {
  return `${(fen / 100).toFixed(2)} 元（${fen} 分）`
}

function describeError(err: unknown) {
  return err instanceof ApiError
    ? `${err.code}（HTTP ${err.httpStatus}）：${err.message}`
    : '审计请求失败：未知错误'
}

/** 关联对象为 null 表示 OrgA 未查到该对象，页面显示“缺失”而不是空白。 */
function objId(obj: Record<string, unknown> | null, key: string) {
  return obj ? String(obj[key] ?? '—') : '缺失'
}

function objStatus(obj: Record<string, unknown> | null) {
  return obj ? String(obj.status ?? '—') : '缺失'
}

function shortHash(value?: string) {
  return value ? `${value.slice(0, 12)}…` : '—'
}

function saveOrderId(id: string) {
  writeContext(SESSION_KEY, JSON.stringify({ orderId: id }))
}

function savedOrderId(): string {
  try {
    const raw = readContext(SESSION_KEY)
    const parsed = raw ? (JSON.parse(raw) as { orderId?: string }) : null
    return parsed?.orderId ?? ''
  } catch {
    return ''
  }
}

/** 切单时清空上一单的证据选择与核验结果，并让旧核验、旧文件读取失效。 */
function resetEvidenceForm() {
  evidenceId.value = ''
  contentBase64.value = ''
  omitContent.value = false
  verifyResult.value = null
  verifyError.value = ''
  // 旧核验的 finally 不会清忙碌状态（序号已变），这里显式复位，避免按钮一直禁用。
  verifySeq += 1
  verifying.value = false
  fileSeq += 1
  readingFile.value = false
}

async function loadEvidence(id: string) {
  const seq = ++evidenceSeq
  evidenceLoading.value = true
  evidenceError.value = ''
  try {
    const res = await auditApi.getEvidence(id)
    if (seq !== evidenceSeq) return
    evidence.value = res.data
    // 默认把已登记的证据编号带入核验表单，减少手工输入。
    const registered = res.data.items.find((item) => item.result === 'REGISTERED' && item.evidenceId)
    if (registered?.evidenceId && !evidenceId.value) evidenceId.value = registered.evidenceId
  } catch (err) {
    if (seq !== evidenceSeq) return
    evidence.value = null
    evidenceError.value = describeError(err)
  } finally {
    if (seq === evidenceSeq) evidenceLoading.value = false
  }
}

async function loadOrder(id: string) {
  const seq = ++orderSeq
  // 切单立即让上一单的证据、核验与文件读取失效，晚到的旧结果不再写回页面。
  evidenceSeq += 1
  verifySeq += 1
  verifying.value = false
  fileSeq += 1
  readingFile.value = false
  loading.value = true
  orderError.value = ''
  try {
    const res = await auditApi.getOrder(id)
    if (seq !== orderSeq) return
    auditOrder.value = res.data
    const resolved = String(res.data.order.orderId ?? id)
    orderId.value = resolved
    loadedOrderId.value = resolved
    saveOrderId(resolved)
    evidence.value = null
    evidenceError.value = ''
    resetEvidenceForm()
    await loadEvidence(resolved)
  } catch (err) {
    if (seq !== orderSeq) return
    auditOrder.value = null
    loadedOrderId.value = ''
    evidence.value = null
    orderError.value = describeError(err)
  } finally {
    if (seq === orderSeq) loading.value = false
  }
}

async function onQuery() {
  const id = orderId.value.trim()
  if (!id) {
    orderError.value = 'INVALID_ARGUMENT：请先填写 orderId'
    return
  }
  await loadOrder(id)
}

async function onRefreshEvidence() {
  // 证据清单只刷新已加载关联的订单，避免把输入框里尚未查询的编号当作当前订单。
  if (!loadedOrderId.value) {
    orderError.value = 'INVALID_ARGUMENT：请先查询订单，再刷新证据清单'
    return
  }
  await loadEvidence(loadedOrderId.value)
}

function onFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  const seq = ++fileSeq
  // 契约 A6：解码文件最多 5 MiB，超限 413；在读入内存前就拒绝。
  if (file.size > MAX_EVIDENCE_BYTES) {
    verifyError.value = `PAYLOAD_TOO_LARGE：文件 ${file.size} 字节超过 5 MiB 上限（${MAX_EVIDENCE_BYTES} 字节），未读取`
    input.value = ''
    contentBase64.value = ''
    readingFile.value = false
    return
  }
  readingFile.value = true
  const reader = new FileReader()
  reader.onload = () => {
    // 切单后旧文件读取不得写入新订单的表单。
    if (seq !== fileSeq) return
    const dataUrl = String(reader.result ?? '')
    contentBase64.value = dataUrl.includes(',') ? dataUrl.slice(dataUrl.indexOf(',') + 1) : ''
    omitContent.value = false
    verifyError.value = ''
    readingFile.value = false
  }
  reader.onerror = () => {
    if (seq !== fileSeq) return
    verifyError.value = '读取本地文件失败'
    readingFile.value = false
  }
  reader.readAsDataURL(file)
}

/** 发送前按契约 A6 预检格式与大小，避免把明显非法的内容送到服务端。 */
function contentIssue(content: string): string {
  try {
    decodeStrictBase64(content)
    return ''
  } catch (err) {
    return err instanceof ApiError ? `${err.code}：${err.message}` : 'contentBase64 校验失败'
  }
}

async function onVerify() {
  const id = loadedOrderId.value
  const target = evidenceId.value.trim()
  if (!id) {
    verifyError.value = 'INVALID_ARGUMENT：请先查询订单'
    return
  }
  if (readingFile.value) {
    verifyError.value = '请等待本地文件读取完成后再核验'
    return
  }
  if (!target) {
    verifyError.value = 'INVALID_ARGUMENT：需要 evidenceId'
    return
  }
  if (!omitContent.value) {
    const issue = contentIssue(contentBase64.value)
    if (issue) {
      verifyError.value = issue
      verifyResult.value = null
      return
    }
  }
  const seq = ++verifySeq
  verifying.value = true
  verifyError.value = ''
  verifyResult.value = null
  try {
    // 勾选“不提供文件”时省略 contentBase64（契约 A6：省略表示缺文件，空串表示零字节）。
    const res = await auditApi.verifyEvidence(id, target, omitContent.value ? undefined : contentBase64.value)
    if (seq !== verifySeq) return
    verifyResult.value = res.data
  } catch (err) {
    if (seq !== verifySeq) return
    verifyError.value = describeError(err)
  } finally {
    if (seq === verifySeq) verifying.value = false
  }
}

onMounted(() => {
  const saved = savedOrderId()
  if (!saved) return
  orderId.value = saved
  // 刷新恢复只做只读查询，不触发任何写操作。
  void loadOrder(saved)
})
</script>

<template>
  <section class="stack">
    <header class="page-head">
      <div>
        <h1>审计工作台</h1>
        <p class="sub">按订单号只读核验 OrgA 上的关联对象与证据摘要。缺失项单独列出，不推断为订单不存在。</p>
      </div>
      <span v-if="USE_MOCK" class="mock-tag">mock 数据</span>
    </header>

    <div class="card">
      <h2>服务配置</h2>
      <dl class="kv" style="margin-top: 12px">
        <div>
          <dt>审计 BASE_URL</dt>
          <dd>{{ BASE_URLS.audit }}</dd>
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
        <h2>关联核验</h2>
        <div class="actions">
          <button type="button" class="btn" :disabled="loading" @click="onQuery">查询关联</button>
          <button type="button" class="btn" :disabled="evidenceLoading" @click="onRefreshEvidence">刷新证据清单</button>
        </div>
      </div>
      <div class="form-row">
        <label class="field">
          <span>orderId</span>
          <input
            v-model="orderId"
            name="auditOrderId"
            placeholder="输入订单号；mock 可用 demo01_order / demo01_order_missing"
            @keyup.enter="onQuery"
          />
        </label>
      </div>
      <p v-if="orderError" class="banner banner-error" role="alert">{{ orderError }}</p>
      <p v-if="!auditOrder && !orderError && !loading" class="empty-note">尚未查询。输入 orderId 后点“查询关联”。</p>

      <template v-if="auditOrder">
        <div class="section-block">
          <div class="section-head">
            <h3>订单</h3>
            <StatusBadge :status="orderStatus" />
          </div>
          <dl class="kv">
            <div><dt>orderId</dt><dd>{{ objId(auditOrder.order, 'orderId') }}</dd></div>
            <div><dt>金额</dt><dd>{{ money(orderAmount) }}</dd></div>
            <div><dt>supplierId</dt><dd>{{ objId(auditOrder.order, 'supplierId') }}</dd></div>
          </dl>
        </div>

        <div class="section-block">
          <div class="section-head"><h3>关联对象</h3></div>
          <dl class="kv">
            <div><dt>Grant</dt><dd>{{ objId(auditOrder.grant, 'grantId') }}（{{ objStatus(auditOrder.grant) }}）</dd></div>
            <div><dt>Approval</dt><dd>{{ objId(auditOrder.approval, 'approvalId') }}（{{ objStatus(auditOrder.approval) }}）</dd></div>
            <div><dt>Permit</dt><dd>{{ objId(auditOrder.permit, 'permitId') }}（{{ objStatus(auditOrder.permit) }}）</dd></div>
            <div><dt>Execution</dt><dd>{{ objId(auditOrder.execution, 'executionId') }}（{{ objStatus(auditOrder.execution) }}）</dd></div>
          </dl>
          <p v-if="missingText" class="banner banner-pending" role="status">
            OrgA 未查到：{{ missingText }}。缺失项不代表订单不存在。
          </p>
        </div>

        <div class="section-block">
          <div class="section-head"><h3>历史记录</h3></div>
          <ul v-if="auditOrder.history.length" class="todo-list">
            <li v-for="group in auditOrder.history" :key="group.type + group.id">
              {{ group.type }} · {{ group.id }} · {{ group.items.length }} 条
            </li>
          </ul>
          <p v-else class="empty-note">该订单没有历史记录。</p>
        </div>

        <div class="section-block">
          <div class="section-head"><h3>查询来源</h3></div>
          <dl class="kv">
            <div><dt>组织</dt><dd>{{ auditOrder.source.org }}</dd></div>
            <div><dt>peer</dt><dd>{{ auditOrder.source.peerAlias }}</dd></div>
            <div><dt>查询时间</dt><dd>{{ auditOrder.source.checkedAt }}</dd></div>
          </dl>
        </div>
      </template>
    </div>

    <div class="card">
      <div class="card-head">
        <h2>证据核验</h2>
        <span v-if="evidence" class="hint-inline">{{ evidence.items.length }} 类证据</span>
      </div>
      <p v-if="evidenceError" class="banner banner-error" role="alert">{{ evidenceError }}</p>
      <p v-if="!evidence && !evidenceError" class="empty-note">先查询订单，或点“刷新证据清单”。</p>
      <template v-if="evidence">
        <dl class="kv">
          <div v-for="item in evidence.items" :key="item.kind">
            <dt>{{ item.kind }}</dt>
            <dd>
              <StatusBadge :status="item.result" />
              <span v-if="item.evidenceId"> · {{ item.evidenceId }}</span>
              <span v-if="item.expectedHash"> · {{ shortHash(item.expectedHash) }}</span>
              <span v-if="item.reason"> · {{ item.reason }}</span>
            </dd>
          </div>
        </dl>
        <p class="hint">REGISTERED 只证明摘要已登记，不代表文件已比较；是否一致看下方核验结果。</p>

        <div class="section-block">
          <div class="section-head"><h3>文件核验</h3></div>
          <div class="form-grid">
            <label class="field">
              <span>evidenceId</span>
              <input v-model="evidenceId" name="auditEvidenceId" placeholder="已登记的证据编号" />
            </label>
            <label class="field wide">
              <span>contentBase64（粘贴或选择文件）</span>
              <textarea
                v-model="contentBase64"
                name="auditEvidenceContent"
                rows="3"
                placeholder="标准 base64；留空表示零字节文件"
              />
            </label>
            <label class="field">
              <span>选择本地文件</span>
              <input type="file" name="auditEvidenceFile" @change="onFile" />
            </label>
            <div class="form-actions">
              <label class="hint-inline">
                <input v-model="omitContent" name="auditOmitContent" type="checkbox" />
                不提供文件（模拟缺文件）
              </label>
              <button type="button" class="btn btn-primary" :disabled="verifying || readingFile" @click="onVerify">核验文件</button>
            </div>
          </div>
          <p v-if="verifyError" class="banner banner-error" role="alert">{{ verifyError }}</p>
          <template v-if="verifyResult">
            <div class="section-head">
              <h3>核验结果</h3>
              <StatusBadge :status="verifyResult.result" />
            </div>
            <dl class="kv">
              <div><dt>evidenceId</dt><dd>{{ verifyResult.evidenceId }}</dd></div>
              <div><dt>expectedHash</dt><dd>{{ verifyResult.expectedHash ?? '—' }}</dd></div>
              <div><dt>actualHash</dt><dd>{{ verifyResult.actualHash ?? '—' }}</dd></div>
              <div v-if="verifyResult.reason"><dt>原因</dt><dd>{{ verifyResult.reason }}</dd></div>
            </dl>
          </template>
        </div>
      </template>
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
  </section>
</template>
