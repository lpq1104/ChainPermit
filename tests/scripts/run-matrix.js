#!/usr/bin/env node
// 矩阵预跑执行器（9号）：按 --group 一次跑多组接口/越权/篡改/幂等/发证/健康用例。
// 每个用例独立 runPrefix 与产物目录；预跑一律 formal=false；失败保留 failure.json，不换号重发、不放宽断言。
import { readFileSync, mkdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import {
  executionId as executionIdOf,
  orderId as orderIdOf,
  permitId as permitIdOf,
  planHash,
  sha256Bytes,
} from '../lib/hash.js';
import { assertPrefix, assertPrefixUnused, makeConcurrentRequestIds } from '../lib/ids.js';
import { assertFormalAllowed, freezeFingerprint } from '../lib/freeze.js';
import { buildResult, resultRelPath } from '../lib/record.js';
import { validateBatch } from '../lib/formal.js';
import { healthProblems } from '../lib/health.mjs';

// 正式批次的冻结指纹；预跑为 null。写进 env.json 与 result.formal。
let ACTIVE_FREEZE = null;

const HERE = dirname(fileURLToPath(import.meta.url));
const TESTS_ROOT = resolve(HERE, '..');
const REPO_ROOT = resolve(TESTS_ROOT, '..');
const ARTIFACTS = join(REPO_ROOT, 'artifacts');
const SERVICES = join(REPO_ROOT, 'services');
const PROC = 'http://127.0.0.1:3101';
const SUP = 'http://127.0.0.1:3102';
const AUD = 'http://127.0.0.1:3103';
const AGENT = 'http://127.0.0.1:3104';

// 环境事实来自 artifacts/env/20261216/env-facts.json（2026-12-16 采集），不在此处重新推测。
const FABRIC_VERSION = '2.5.14（peer/orderer/tools），CA 1.5.22，nodeenv 2.5';
const CHAINCODE_VERSION = 'chainpermit 1.1 / sequence 1';

const IDENTITIES = {
  supervisor: 'orgp-supervisor',
  agent: 'orgp-agent-01',
  supplier: 'orgs-supplier-01',
  auditor: 'orga-auditor',
};

const QUOTE_C = {
  quoteId: 'quote_C', quoteVersion: 'v1', supplierId: 'supplier_01', productId: 'keyboard',
  quantity: 10, unitPrice: 19000, amount: 190000, deliveryDays: 2, warrantyMonths: 24,
};

function parseEnv(service) {
  const map = new Map();
  for (const line of readFileSync(join(SERVICES, service, '.env'), 'utf8').replace(/\r\n/g, '\n').split('\n')) {
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const index = line.indexOf('=');
    let value = line.slice(index + 1).trim();
    if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1);
    map.set(line.slice(0, index).trim(), value);
  }
  return map;
}

// 令牌只进内存，绝不写入产物；这里只保留身份别名与各服务的会话令牌。
function loadActors() {
  const proc = parseEnv('procurement');
  const sessions = JSON.parse(proc.get('AUTH_SESSIONS_JSON'));
  const supervisor = sessions.find((s) => s.role === 'supervisor');
  const agent = sessions.find((s) => s.role === 'agent');
  if (!supervisor || !agent) throw new Error('采购 .env 缺少 supervisor/agent 会话');
  const supplier = parseEnv('supplier');
  const audit = parseEnv('audit');
  return {
    supervisor: supervisor.token,
    agent: agent.token,
    supplier: supplier.get('SUPPLIER_TOKEN'),
    supplierAgent: supplier.get('AGENT_TOKEN'),
    auditor: audit.get('AUDITOR_TOKEN'),
    identities: {
      supervisor: supervisor.canonicalIdentity,
      agent: agent.canonicalIdentity,
      supplier: supplier.get('ORGS_CANONICAL_IDENTITY'),
      auditor: 'orga-auditor',
    },
  };
}

async function api(base, method, path, token, body) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(base + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  });
  const text = await response.text();
  let json; try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text.slice(0, 400) }; }
  return { status: response.status, json };
}

const REDACT = (value) => JSON.parse(JSON.stringify(value, (key, item) => {
  if (/token|authorization/i.test(key)) return '<redacted>';
  if (typeof item === 'string' && /^Bearer\s/i.test(item)) return '<redacted>';
  return item;
}));

const code = (reply) => reply?.json?.error?.code ?? null;

// 键排序后比较，避免仅因字段顺序不同误判“对象未变”。
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}
const sameJson = (left, right) => JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));

function brief(value, max = 200) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

// 失败时按“已拿到的最新回包”取最终状态，缺失留 null，不推测成成功。
function summarize(reply) {
  if (!reply) return null;
  const data = reply.json?.data;
  const out = { httpStatus: reply.status, code: code(reply) };
  if (reply.json?.transaction) {
    out.transaction = {
      status: reply.json.transaction.status ?? null,
      txId: reply.json.transaction.txId ?? null,
      validationCode: reply.json.transaction.validationCode ?? null,
    };
  }
  if (reply.json?.replayed !== undefined) out.replayed = reply.json.replayed;
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    if (data.status !== undefined) out.objectStatus = data.status;
    for (const key of ['permitId', 'planId', 'approvalId', 'taskId', 'quantity', 'budgetUsed']) {
      if (data[key] !== undefined) out[key] = data[key];
    }
    if (data.execution?.executionId) out.executionId = data.execution.executionId;
    if (data.order?.orderId) out.orderId = data.order.orderId;
    if (data.order?.status) out.orderStatus = data.order.status;
    if (data.permit?.status) out.permitStatus = data.permit.status;
    if (data.grant?.budgetUsed !== undefined) out.budgetUsed = data.grant.budgetUsed;
  }
  return out;
}

function createState({ prefix, caseId, batch, actors }) {
  const state = {
    prefix, caseId, batch, actors,
    ids: { taskId: `${prefix}_task`, grantId: `${prefix}_grant` },
    calls: {}, requests: {}, checks: [], txIds: {},
    // 停/起动作与前后快照按发生顺序累积，写进本轮 env.json 的 operations。
    operations: [],
    // 结算为 UNKNOWN 时由用例显式写入，failure 记录据此如实标 undetermined，不伪装成 NOT_SUBMITTED。
    finalCommit: null,
    startedAt: new Date().toISOString(),
  };
  state.check = (name, ok, detail) => {
    state.checks.push({ name, ok: Boolean(ok), detail: detail ?? null });
    if (!ok) {
      const error = new Error(`断言失败：${name}`);
      error.detail = detail ?? null;
      throw error;
    }
  };
  // 并发类用例要先把全部证据取完再判定，因此提供只记录不中断的 record + 末尾统一 assertNoFailure。
  state.record = (name, ok, detail) => {
    state.checks.push({ name, ok: Boolean(ok), detail: detail ?? null });
    return Boolean(ok);
  };
  state.assertNoFailure = () => {
    const failing = state.checks.filter((item) => !item.ok);
    if (failing.length === 0) return;
    const error = new Error(`断言失败：${failing[0].name}（共 ${failing.length} 项未通过）`);
    error.detail = failing[0].detail ?? null;
    throw error;
  };
  state.call = async (key, base, method, path, token, body, options = {}) => {
    const reply = await api(base, method, path, token, body);
    state.calls[key] = reply;
    state.requests[key] = {
      method, url: base + path,
      // 超限证据体可达 7MB，只在产物里留长度，避免把整段 base64 写进 request.json。
      body: options.recordBody === false
        ? { omitted: true, bytes: Buffer.byteLength(JSON.stringify(body ?? null)) }
        : body ?? null,
    };
    return reply;
  };
  return state;
}

function taskBody(r) {
  return {
    taskId: r.ids.taskId, grantId: r.ids.grantId,
    requirementText: '采购10把键盘，预算200000分，2天内到货，保修至少24个月',
    productId: 'keyboard', quantity: 10, budgetLimit: 200000,
    maxDeliveryDays: 3, minWarrantyMonths: 24, preference: 'FASTEST_DELIVERY',
  };
}

function grantBody(r) {
  return {
    grantId: r.ids.grantId, taskId: r.ids.taskId, agentIdentity: r.actors.identities.agent,
    allowedSuppliers: ['supplier_01'], allowedActions: ['CREATE_ORDER'],
    budgetLimit: 200000, policyVersion: 'v1',
  };
}

function snapshotOf(r, overrides = {}) {
  return { schemaVersion: 1, taskId: r.ids.taskId, grantId: r.ids.grantId, ...QUOTE_C, ...overrides };
}

function planBody(planId, snapshot, options = {}) {
  return {
    planId,
    planSnapshot: snapshot,
    planHash: options.planHash ?? planHash(snapshot),
    rationale: 'C 满足全部硬约束，到货最快',
    quoteRefs: options.quoteRefs ?? [{ quoteId: snapshot.quoteId, quoteVersion: snapshot.quoteVersion }],
  };
}

async function createTask(r, body = taskBody(r)) {
  const reply = await r.call('taskCreate', PROC, 'POST', '/api/v1/tasks', r.actors.supervisor, body);
  r.check('创建 Task 200', reply.status === 200, `status=${reply.status} code=${code(reply)}`);
  return reply;
}

async function createGrant(r) {
  const reply = await r.call('grantCreate', PROC, 'POST', '/api/v1/grants', r.actors.supervisor, grantBody(r));
  r.check(
    '创建 Grant 200/VALID',
    reply.status === 200 && reply.json?.transaction?.validationCode === 'VALID',
    `status=${reply.status} tx=${brief(reply.json?.transaction ?? null)}`,
  );
  r.txIds.createGrant = reply.json?.transaction?.txId;
  return reply;
}

async function submitPlan(r, planId, snapshot, options = {}, key = 'planCreate') {
  const body = planBody(planId, snapshot, options);
  r.ids.planId = planId;
  const reply = await r.call(key, PROC, 'POST', '/api/v1/plans', r.actors.agent, body);
  r.check('提交方案 200', reply.status === 200, `status=${reply.status} code=${code(reply)}`);
  return reply;
}

async function approve(r, approvalId, planId, key = 'approve') {
  r.ids.approvalId = approvalId;
  const reply = await r.call(key, PROC, 'POST', '/api/v1/approvals', r.actors.supervisor, { approvalId, planId });
  r.check(
    '审批 200/VALID',
    reply.status === 200 && reply.json?.transaction?.validationCode === 'VALID',
    `status=${reply.status} tx=${brief(reply.json?.transaction ?? null)}`,
  );
  r.txIds.approve = reply.json?.transaction?.txId;
  return reply;
}

async function issuePermit(r, approvalId, key = 'permitIssue') {
  const reply = await r.call(key, PROC, 'POST', `/api/v1/approvals/${approvalId}/permit`, r.actors.supervisor, {});
  r.check(
    '发证 200/VALID',
    reply.status === 200 && reply.json?.transaction?.validationCode === 'VALID',
    `status=${reply.status} tx=${brief(reply.json?.transaction ?? null)}`,
  );
  r.ids.permitId = reply.json?.data?.permitId;
  r.txIds.issuePermit = reply.json?.transaction?.txId;
  return reply;
}

async function consume(r, { requestId, permitId, snapshot, hash, supplierId = 'supplier_01', amount = 190000 }, key = 'consume') {
  r.ids.requestId = requestId;
  const body = {
    requestId, permitId, planSnapshot: snapshot, planHash: hash,
    supplierId, amount, action: 'CREATE_ORDER',
  };
  const reply = await r.call(key, PROC, 'POST', '/api/v1/executions', r.actors.agent, body);
  r.check(
    '消费 200 且交易 VALID',
    reply.status === 200 && reply.json?.transaction?.validationCode === 'VALID',
    `status=${reply.status} code=${code(reply)} tx=${brief(reply.json?.transaction ?? null)}`,
  );
  r.txIds.consume = reply.json?.transaction?.txId;
  r.ids.executionId = reply.json?.data?.execution?.executionId;
  r.ids.orderId = reply.json?.data?.order?.orderId;
  return reply;
}

const SERVICES_REAL = {
  procurement: { mode: 'real', baseUrl: PROC },
  supplier: { mode: 'real', baseUrl: SUP },
  audit: { mode: 'real', baseUrl: AUD },
};

// 1. 同 Task ID 不同输入：重放不新增、改字段 409、原对象不变。
async function caseApi001(r) {
  const body = taskBody(r);
  const first = await createTask(r, body);
  r.check('首次创建非重放', first.json?.replayed !== true, `replayed=${first.json?.replayed}`);

  const replay = await r.call('taskReplay', PROC, 'POST', '/api/v1/tasks', r.actors.supervisor, body);
  r.check('同输入重放 replayed=true', replay.status === 200 && replay.json?.replayed === true,
    `status=${replay.status} replayed=${replay.json?.replayed}`);
  r.check('重放对象与首次相等', sameJson(first.json?.data, replay.json?.data), `diff=${brief(replay.json?.data)}`);

  const conflict = await r.call('taskConflict', PROC, 'POST', '/api/v1/tasks', r.actors.supervisor, { ...body, quantity: 11 });
  r.check('改 quantity 提交 409', conflict.status === 409, `status=${conflict.status}`);
  r.check('冲突码 IDEMPOTENCY_CONFLICT', code(conflict) === 'IDEMPOTENCY_CONFLICT', `code=${code(conflict)}`);

  const got = await r.call('taskGet', PROC, 'GET', `/api/v1/tasks/${r.ids.taskId}`, r.actors.supervisor);
  r.check('GET 原任务 200', got.status === 200, `status=${got.status} code=${code(got)}`);
  r.check(
    '原对象未被改（quantity=10 且与首次完全一致）',
    got.json?.data?.quantity === 10 && sameJson(got.json?.data, first.json?.data),
    `quantity=${got.json?.data?.quantity}`,
  );

  return {
    businessIds: { taskId: r.ids.taskId },
    txIds: {}, commit: { status: 'NOT_SUBMITTED' },
    budgetUsed: 0, orderCount: 0, supplierBusinessCount: 0,
    services: { procurement: { mode: 'real', baseUrl: PROC } },
    reason: `同输入重放 replayed=true 且对象相等；改 quantity 被 409 IDEMPOTENCY_CONFLICT 拒绝；GET 证明原任务未被改（${r.checks.length}项断言）`,
    notes: '本用例不触发链上提交，commit 如实记 NOT_SUBMITTED。',
  };
}

// 2. 一 Plan 两个 approvalId：第二个 4xx 冲突，最终只产生一个 permitId。
async function caseApi002(r) {
  await createTask(r);
  await createGrant(r);
  const snapshot = snapshotOf(r);
  const hash = planHash(snapshot);
  const planId = `${r.prefix}_plan`;
  await submitPlan(r, planId, snapshot, { planHash: hash });

  const first = await approve(r, `${r.prefix}_approval_a`, planId, 'approveA');
  r.check('第一个 approvalId 审批对象返回', first.json?.data?.approvalId === `${r.prefix}_approval_a`,
    `approvalId=${first.json?.data?.approvalId}`);

  const second = await r.call('approveB', PROC, 'POST', '/api/v1/approvals', r.actors.supervisor, {
    approvalId: `${r.prefix}_approval_b`, planId,
  });
  r.check('第二个 approvalId 被 4xx 冲突拒绝', second.status >= 400 && second.status < 500,
    `status=${second.status} code=${code(second)}`);

  const issued = await issuePermit(r, r.ids.approvalId);
  const permitId = issued.json?.data?.permitId;
  r.check('发证只产生一个确定性 permitId',
    typeof permitId === 'string' && permitId === permitIdOf(`${r.prefix}_approval_a`),
    `permitId=${permitId ? `${permitId.slice(0, 12)}…` : null}`);

  const permitGet = await r.call('permitGet', PROC, 'GET', `/api/v1/permits/${permitId}`, r.actors.supervisor);
  r.check('凭证唯一关联第一个审批且 Active',
    permitGet.json?.data?.approvalId === `${r.prefix}_approval_a` && permitGet.json?.data?.status === 'Active',
    `approvalId=${permitGet.json?.data?.approvalId} status=${permitGet.json?.data?.status}`);

  const bGet = await r.call('approvalBGet', PROC, 'GET', `/api/v1/approvals/${r.prefix}_approval_b`, r.actors.supervisor);
  r.check('第二个 approvalId 未生成审批对象', bGet.status === 404, `status=${bGet.status} code=${code(bGet)}`);

  return {
    businessIds: { taskId: r.ids.taskId, grantId: r.ids.grantId, planId, approvalId: r.ids.approvalId, permitId },
    txIds: { approveA: r.txIds.approve, issuePermit: r.txIds.issuePermit },
    commit: { status: 'VALID', local: false, txId: r.txIds.approve },
    budgetUsed: 0, orderCount: 0, supplierBusinessCount: 0,
    services: SERVICES_REAL,
    reason: `第一个 approvalId 审批 VALID；第二个 approvalId 被 ${second.status} ${code(second)} 拒绝且未生成审批对象；发证只有一个确定性 permitId 且 Active`,
    notes: '本用例只审批+发证，不消费，预算占用 0。',
  };
}

// 3. 引用不存在 quoteVersion：拒单且该 planId 不可查（未保存为可审批方案）。
async function caseApi003(r) {
  await createTask(r);
  await createGrant(r);
  const badSnapshot = snapshotOf(r, { quoteVersion: 'v9' });
  const planId = `${r.prefix}_plan`;
  const rejected = await r.call('planBadQuote', PROC, 'POST', '/api/v1/plans', r.actors.agent, planBody(planId, badSnapshot));
  r.ids.planId = planId;
  r.check('引用不存在 quoteVersion 被拒（404/409）', [404, 409].includes(rejected.status),
    `status=${rejected.status} code=${code(rejected)}`);

  const got = await r.call('planGet', PROC, 'GET', `/api/v1/plans/${planId}`, r.actors.supervisor);
  r.check('该 planId GET 404（未保存可审批方案）', got.status === 404, `status=${got.status} code=${code(got)}`);

  return {
    businessIds: { taskId: r.ids.taskId, grantId: r.ids.grantId, planId },
    txIds: { createGrant: r.txIds.createGrant },
    commit: { status: 'NOT_SUBMITTED' },
    budgetUsed: 0, orderCount: 0, supplierBusinessCount: 0,
    services: SERVICES_REAL,
    reason: `引用不存在 quoteVersion=v9 的方案被 ${rejected.status} ${code(rejected)} 拒绝；该 planId GET 404，未保存可审批方案`,
    notes: 'plan 拒单不产生链上提交，commit 如实记 NOT_SUBMITTED；createGrant 为前置条件交易。',
  };
}

// 6. 非发起者查 operation、跨任务查对象：拒绝且不泄露存在性。
async function caseApi006(r) {
  await createTask(r);
  const grant = await createGrant(r);
  const operationId = grant.json?.operationId;
  r.ids.operationId = operationId;
  r.check('取得 supervisor 产生的 operationId', typeof operationId === 'string' && /^[A-Za-z0-9_-]{1,96}$/.test(operationId),
    `operationId=${operationId ? `${operationId.slice(0, 14)}…` : null}`);

  const asAgent = await r.call('operationAsAgent', PROC, 'GET', `/api/v1/operations/${operationId}`, r.actors.agent);
  r.check('agent 查 supervisor 的 operationId 被拒（403/404）', [403, 404].includes(asAgent.status),
    `status=${asAgent.status} code=${code(asAgent)}`);
  const operationText = JSON.stringify(asAgent.json ?? {});
  r.check('越权响应不泄露该 operation 的业务字段',
    !operationText.includes(r.ids.grantId) && !operationText.includes(r.ids.taskId)
      && !('operationId' in (asAgent.json ?? {})) && !('data' in (asAgent.json ?? {})),
    `body=${brief(operationText)}`);

  const unboundTaskId = `${r.prefix}_task_other`;
  const taskAsAgent = await r.call('taskAsAgent', PROC, 'GET', `/api/v1/tasks/${unboundTaskId}`, r.actors.agent);
  r.check('agent 查非绑定任务的 taskId 被拒（403/404）', [403, 404].includes(taskAsAgent.status),
    `status=${taskAsAgent.status} code=${code(taskAsAgent)}`);
  r.check('任务越权响应不含业务字段',
    !JSON.stringify(taskAsAgent.json ?? {}).includes('"taskId"') && !('data' in (taskAsAgent.json ?? {})),
    `body=${brief(JSON.stringify(taskAsAgent.json ?? {}))}`);

  return {
    businessIds: { taskId: r.ids.taskId, grantId: r.ids.grantId, operationId },
    txIds: { createGrant: r.txIds.createGrant },
    commit: { status: 'VALID', local: false, txId: r.txIds.createGrant },
    budgetUsed: 0, orderCount: 0, supplierBusinessCount: 0,
    services: SERVICES_REAL,
    reason: `agent 查 supervisor 的 operationId 返回 ${asAgent.status} 且无业务字段；查非绑定任务号返回 ${taskAsAgent.status}`,
    notes: '采购服务只有一名 agent 会话，所有任务都绑定同一 agent，因此“另一个任务”以未登记任务号验证存在性不泄露；operationId 的跨身份越权是本用例主证据。',
  };
}

// CP-AUTHZ-001：无令牌/agent 越权全部被拒，且最终对象未变。
async function caseAuthz001(r) {
  await createTask(r);

  const noToken = await r.call('taskNoToken', PROC, 'GET', `/api/v1/tasks/${r.ids.taskId}`, null);
  r.check('无令牌 GET task 401', noToken.status === 401, `status=${noToken.status} code=${code(noToken)}`);

  await createGrant(r);
  const snapshot = snapshotOf(r);
  const hash = planHash(snapshot);
  const planId = `${r.prefix}_plan`;
  await submitPlan(r, planId, snapshot, { planHash: hash });
  await approve(r, `${r.prefix}_approval`, planId);

  const agentApprove = await r.call('approvalAsAgent', PROC, 'POST', '/api/v1/approvals', r.actors.agent, {
    approvalId: `${r.prefix}_approval_x`, planId,
  });
  r.check('agent 调审批 403', agentApprove.status === 403, `status=${agentApprove.status} code=${code(agentApprove)}`);
  const approvalXGet = await r.call('approvalXGet', PROC, 'GET', `/api/v1/approvals/${r.prefix}_approval_x`, r.actors.supervisor);
  r.check('agent 审批未生成对象（404）', approvalXGet.status === 404, `status=${approvalXGet.status} code=${code(approvalXGet)}`);

  const permitBefore = await r.call('permitBefore', PROC, 'GET', `/api/v1/approvals/${r.ids.approvalId}/permit`, r.actors.supervisor);
  r.check('发证前审批无凭证（404）', permitBefore.status === 404, `status=${permitBefore.status} code=${code(permitBefore)}`);

  const agentPermit = await r.call('permitAsAgent', PROC, 'POST', `/api/v1/approvals/${r.ids.approvalId}/permit`, r.actors.agent, {});
  r.check('agent 发证 403', agentPermit.status === 403, `status=${agentPermit.status} code=${code(agentPermit)}`);

  const permitAfter = await r.call('permitAfter', PROC, 'GET', `/api/v1/approvals/${r.ids.approvalId}/permit`, r.actors.supervisor);
  r.check('agent 发证后凭证仍不存在（404，最终对象未变）', permitAfter.status === 404,
    `status=${permitAfter.status} code=${code(permitAfter)}`);

  const issued = await issuePermit(r, r.ids.approvalId);
  const permitId = issued.json?.data?.permitId;
  const consumed = await consume(r, {
    requestId: `${r.prefix}_request`, permitId, snapshot, hash,
  });
  const orderId = consumed.json?.data?.order?.orderId;

  const agentConfirm = await r.call('confirmAsAgent', SUP, 'POST', `/api/v1/orders/${orderId}/confirm`, r.actors.supplierAgent, {});
  r.check('agent 确认供应商订单 403', agentConfirm.status === 403, `status=${agentConfirm.status} code=${code(agentConfirm)}`);

  const orderAfter = await r.call('orderAfter', PROC, 'GET', `/api/v1/orders/${orderId}`, r.actors.supervisor);
  r.check('订单最终状态未变（PendingSupplier 且无确认记录）',
    orderAfter.json?.data?.status === 'PendingSupplier' && orderAfter.json?.data?.supplierConfirmation === null,
    `status=${orderAfter.json?.data?.status} confirmation=${brief(orderAfter.json?.data?.supplierConfirmation ?? null, 80)}`);

  return {
    businessIds: {
      taskId: r.ids.taskId, grantId: r.ids.grantId, planId, approvalId: r.ids.approvalId,
      permitId, requestId: r.ids.requestId, executionId: r.ids.executionId, orderId,
    },
    txIds: { approve: r.txIds.approve, issuePermit: r.txIds.issuePermit, consume: r.txIds.consume },
    commit: { status: 'VALID', local: false, txId: r.txIds.consume },
    budgetUsed: 190000, orderCount: 1, supplierBusinessCount: 0,
    services: SERVICES_REAL,
    reason: `无令牌 401；agent 审批 403、agent 发证 403（前后 permit 均 404）、agent 确认订单 403；订单仍 PendingSupplier 且无 supplierConfirmation`,
    notes: 'agent 确认订单使用供应商服务的 AGENT_TOKEN 会话，应在到达业务前被角色校验拦下。',
  };
}

// CP-TAMPER-001：保持 planHash 不变分别改金额/供应商/数量，三次都被 PLAN_MISMATCH 拒绝且不保存。
async function caseTamper001(r) {
  await createTask(r);
  await createGrant(r);
  const base = snapshotOf(r);
  const baseHash = planHash(base);
  const variants = [
    { key: 'amount', label: '改单价与金额(19001/190010)', snapshot: { ...base, unitPrice: 19001, amount: 190010 } },
    { key: 'supplier', label: '改供应商(supplier_02)', snapshot: { ...base, supplierId: 'supplier_02' } },
    { key: 'quantity', label: '改数量(12/228000)', snapshot: { ...base, quantity: 12, amount: 228000 } },
  ];
  const planIds = [];
  for (const variant of variants) {
    const planId = `${r.prefix}_plan_${variant.key}`;
    planIds.push(planId);
    const rejected = await r.call(`plan_${variant.key}`, PROC, 'POST', '/api/v1/plans', r.actors.agent,
      planBody(planId, variant.snapshot, { planHash: baseHash }));
    r.check(`${variant.label} 被 409 PLAN_MISMATCH 拒绝`,
      rejected.status === 409 && code(rejected) === 'PLAN_MISMATCH',
      `status=${rejected.status} code=${code(rejected)}`);
    const got = await r.call(`planGet_${variant.key}`, PROC, 'GET', `/api/v1/plans/${planId}`, r.actors.supervisor);
    r.check(`${variant.label} 后该 planId GET 404`, got.status === 404, `status=${got.status} code=${code(got)}`);
  }

  return {
    businessIds: { taskId: r.ids.taskId, grantId: r.ids.grantId },
    txIds: { createGrant: r.txIds.createGrant },
    commit: { status: 'NOT_SUBMITTED' },
    budgetUsed: 0, orderCount: 0, supplierBusinessCount: 0,
    services: SERVICES_REAL,
    reason: `改金额/供应商/数量的三次提交（planHash 不变）均被 409 PLAN_MISMATCH 拒绝，三个 planId 均 GET 404；被拒方案 planId 为 ${planIds.join(', ')}`,
    notes: '快照 amount 必须等于 quantity×unitPrice，故“改金额”同时改 unitPrice 以满足结构校验，摘要随之不符；提交不触发链上交易。',
  };
}

// CP-IDEM-001：同 requestId 改消费关键参数被拒，Execution 与预算不变。
async function caseIdem001(r) {
  await createTask(r);
  await createGrant(r);
  const snapshot = snapshotOf(r);
  const hash = planHash(snapshot);
  const planId = `${r.prefix}_plan`;
  await submitPlan(r, planId, snapshot, { planHash: hash });
  await approve(r, `${r.prefix}_approval`, planId);
  const issued = await issuePermit(r, r.ids.approvalId);
  const permitId = issued.json?.data?.permitId;

  const requestId = `${r.prefix}_request`;
  const consumed = await consume(r, { requestId, permitId, snapshot, hash });
  const executionId = consumed.json?.data?.execution?.executionId;

  const grantBefore = await r.call('grantBefore', PROC, 'GET', `/api/v1/grants/${r.ids.grantId}`, r.actors.supervisor);
  r.check('首次消费后 budgetUsed=190000', grantBefore.json?.data?.budgetUsed === 190000,
    `budgetUsed=${grantBefore.json?.data?.budgetUsed}`);

  const attempt = (patch) => ({
    requestId, permitId, planSnapshot: snapshot, planHash: hash,
    supplierId: 'supplier_01', amount: 190000, action: 'CREATE_ORDER', ...patch,
  });
  const amountConflict = await r.call('idemAmount', PROC, 'POST', '/api/v1/executions', r.actors.agent, attempt({ amount: 190001 }));
  r.check('同 requestId 改 amount 409 IDEMPOTENCY_CONFLICT',
    amountConflict.status === 409 && code(amountConflict) === 'IDEMPOTENCY_CONFLICT',
    `status=${amountConflict.status} code=${code(amountConflict)}`);

  const supplierConflict = await r.call('idemSupplier', PROC, 'POST', '/api/v1/executions', r.actors.agent, attempt({ supplierId: 'supplier_02' }));
  r.check('同 requestId 改 supplierId 409 IDEMPOTENCY_CONFLICT',
    supplierConflict.status === 409 && code(supplierConflict) === 'IDEMPOTENCY_CONFLICT',
    `status=${supplierConflict.status} code=${code(supplierConflict)}`);

  const byRequest = await r.call('executionByRequest', PROC, 'GET', `/api/v1/executions/by-request/${requestId}`, r.actors.agent);
  r.check('按 requestId 查询只有原 executionId',
    byRequest.status === 200 && byRequest.json?.data?.execution?.executionId === executionId
      && byRequest.json?.data?.execution?.requestId === requestId,
    `status=${byRequest.status} executionId=${byRequest.json?.data?.execution?.executionId}`);

  const grantAfter = await r.call('grantAfter', PROC, 'GET', `/api/v1/grants/${r.ids.grantId}`, r.actors.supervisor);
  r.check('预算未增加（budgetUsed 仍 190000）', grantAfter.json?.data?.budgetUsed === 190000,
    `budgetUsed=${grantAfter.json?.data?.budgetUsed}`);

  return {
    businessIds: {
      taskId: r.ids.taskId, grantId: r.ids.grantId, planId, approvalId: r.ids.approvalId,
      permitId, requestId, executionId, orderId: r.ids.orderId,
    },
    txIds: { approve: r.txIds.approve, issuePermit: r.txIds.issuePermit, consume: r.txIds.consume },
    commit: { status: 'VALID', local: false, txId: r.txIds.consume },
    budgetUsed: 190000, orderCount: 1, supplierBusinessCount: 0,
    services: SERVICES_REAL,
    reason: '合法消费 VALID；同 requestId 改 amount/supplierId 均 409 IDEMPOTENCY_CONFLICT；by-request 仅原 executionId，budgetUsed 仍 190000',
    notes: '本用例不确认供应商订单，supplierBusinessCount 记 0。',
  };
}

// CP-PERMIT-001：同一审批并发 5 次发证（修订判定，3 轮）。
// 200（带 permitId + VALID）与 202（COMMIT_TIMEOUT + operationId）都算合法结果：
// 202 必须能按 operationId 追到同一凭证，最终 permitId 唯一、状态 Active、顺序重试 replayed=true。
async function casePermit001(r) {
  const base = await setupTaskGrant(r, '');
  const planId = `${r.prefix}_plan`;
  const approvalId = `${r.prefix}_approval`;
  await submitPlan(r, planId, base.snapshot);
  await approve(r, approvalId, planId);
  r.ids.approvalId = approvalId;

  const planBefore = await r.call('planBeforeIssue', PROC, 'GET', `/api/v1/plans/${planId}`, r.actors.supervisor);
  r.check('审批 VALID 后 plan 为 Approved 且未暴露 permitId',
    planBefore.json?.data?.status === 'Approved' && planBefore.json?.data?.permitId === undefined,
    `status=${planBefore.json?.data?.status} permitId=${planBefore.json?.data?.permitId ?? null}`);

  // 同一 approval 并发 5 次；单个请求网络失败也留一行，不能当成业务拒绝。
  const replies = await postConcurrently(r, Array.from({ length: 5 }, (_, index) => ({
    key: `permitIssue_${index + 1}`,
    path: `/api/v1/approvals/${approvalId}/permit`,
    token: r.actors.supervisor,
    body: {},
  })));
  const rows = replies.map((reply, index) => ({
    index: index + 1,
    http: reply.status,
    code: code(reply),
    permitId: reply.json?.data?.permitId ?? null,
    transactionStatus: reply.json?.transaction?.status ?? null,
    validationCode: reply.json?.transaction?.validationCode ?? null,
    txId: reply.json?.transaction?.txId ?? null,
    operationId: reply.json?.recovery?.operationId ?? null,
    poll: null,
    fallbackPermitId: null,
  }));

  // 202 只给 operationId：逐个轮询到定案取 resourceId；发证 Operation 不带 resourceId 时用审批回读兜底。
  const collected = [];
  for (const row of rows) {
    if (row.http === 200) {
      if (row.permitId) collected.push({ from: `reply_${row.index}`, permitId: row.permitId });
      continue;
    }
    if (row.http !== 202 || !row.operationId) continue;
    const polled = await pollOperation(r, row.operationId, { token: r.actors.supervisor, keyPrefix: `operationPoll_${row.index}_` });
    row.poll = polled;
    if (polled.data?.status === 'VALID') {
      const fallback = await r.call(`approvalPermitFallback_${row.index}`, PROC, 'GET',
        `/api/v1/approvals/${approvalId}/permit`, r.actors.supervisor);
      row.fallbackPermitId = fallback.json?.data?.permitId ?? null;
    }
    const permitId = polled.data?.resourceId ?? row.fallbackPermitId;
    if (permitId) collected.push({ from: `operation_${row.index}`, permitId });
  }

  const distribution = rows.map((row) => `${row.http}${row.code ? `/${row.code}` : ''}`).join(',');
  r.record('并发 5 次只出现 200（permitId+VALID）或 202（COMMIT_TIMEOUT+operationId）',
    rows.every((row) => (row.http === 200 && typeof row.permitId === 'string' && row.transactionStatus === 'VALID')
      || (row.http === 202 && row.code === 'COMMIT_TIMEOUT' && typeof row.operationId === 'string')),
    `分布=${distribution}`);

  const unsettled = rows.filter((row) => row.http === 202 && row.poll && !row.poll.settled);
  if (unsettled.length > 0) {
    r.record('每个 202 都能在 30s 内定案',
      false,
      `未决=${unsettled.map((row) => `#${row.index}:${row.operationId}:${row.poll.data?.status ?? null}`).join(';')}`);
  }

  const permitId = collected[0]?.permitId ?? null;
  r.check('至少取得一个 permitId', typeof permitId === 'string' && permitId.length > 0,
    `collected=${collected.length} 分布=${distribution}`);
  r.ids.permitId = permitId;
  r.record('所有可取得的 permitId 完全相同',
    collected.every((item) => item.permitId === permitId),
    `permitIds=${collected.map((item) => `${item.from}=${item.permitId.slice(0, 8)}…`).join(',')}`);

  // 并发批次结束后顺序再发一次：必须 200 replayed=true 且同 permitId（202 时先按 operationId 追到定案）。
  const reissueAttempts = [];
  let reissue = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    reissue = await r.call(`permitReissue_${attempt}`, PROC, 'POST', `/api/v1/approvals/${approvalId}/permit`, r.actors.supervisor, {});
    reissueAttempts.push(`${reissue.status}${code(reissue) ? `/${code(reissue)}` : ''}`);
    if (reissue.status === 200) break;
    const reissueOperation = reissue.json?.recovery?.operationId;
    if (reissue.status !== 202 || !reissueOperation) break;
    const polled = await pollOperation(r, reissueOperation, {
      token: r.actors.supervisor, keyPrefix: `reissuePoll_${attempt}_`, timeoutMs: 15000,
    });
    if (!polled.settled) break;
  }
  r.check('顺序再发一次 200 replayed=true 且同 permitId',
    reissue.status === 200 && reissue.json?.replayed === true && reissue.json?.data?.permitId === permitId,
    `attempts=${reissueAttempts.join(',')} replayed=${reissue.json?.replayed ?? null} permitId=${reissue.json?.data?.permitId ? `${reissue.json.data.permitId.slice(0, 8)}…` : null}`);

  const permitGet = await r.call('permitGet', PROC, 'GET', `/api/v1/permits/${permitId}`, r.actors.supervisor);
  r.check('凭证状态 Active（未被重试重置）', permitGet.json?.data?.status === 'Active',
    `status=${permitGet.json?.data?.status ?? null}`);
  r.check('permitId 等于由 approvalId 确定性派生的唯一ID',
    permitId === permitIdOf(approvalId),
    `permitId=${permitId.slice(0, 10)}… 期望=${permitIdOf(approvalId).slice(0, 10)}…`);

  const approvalPermit = await r.call('approvalPermitGet', PROC, 'GET', `/api/v1/approvals/${approvalId}/permit`, r.actors.supervisor);
  r.check('审批只关联该 permitId 且 Active',
    approvalPermit.json?.data?.permitId === permitId && approvalPermit.json?.data?.status === 'Active',
    `permitId=${approvalPermit.json?.data?.permitId ? `${approvalPermit.json.data.permitId.slice(0, 8)}…` : null} status=${approvalPermit.json?.data?.status ?? null}`);
  const approvalRead = await r.call('approvalReadBack', PROC, 'GET', `/api/v1/approvals/${approvalId}`, r.actors.supervisor);
  r.check('审批对象回读同一个 permitId',
    approvalRead.json?.data?.permitId === permitId,
    `permitId=${approvalRead.json?.data?.permitId ? `${approvalRead.json.data.permitId.slice(0, 8)}…` : null}`);

  if (unsettled.length > 0) {
    r.finalCommit = { status: 'UNKNOWN', local: false, ...(unsettled[0].txId ? { txId: unsettled[0].txId } : {}) };
    throw new Error(`并发发证有 ${unsettled.length} 个 202 在 30s 内仍未定案（UNKNOWN）`);
  }

  const match200 = rows.find((row) => row.http === 200 && row.txId);
  const issueTxId = match200?.txId
    ?? rows.map((row) => row.poll?.data?.txId).find(Boolean)
    ?? null;
  r.txIds.issuePermit = issueTxId ?? undefined;

  return {
    businessIds: {
      taskId: base.taskId, grantId: base.grantId, planId, approvalId, permitId,
    },
    txIds: { createGrant: base.grantCreateTxId, approve: r.txIds.approve, issuePermit: issueTxId },
    commit: { status: 'VALID', local: false, txId: issueTxId },
    budgetUsed: 0, orderCount: 0, supplierBusinessCount: 0,
    services: SERVICES_REAL,
    reason: `同一审批并发 5 次发证分布 ${distribution}；按 200 的 permitId 与各 202 的 operationId 追到的 permitId 全部相同（${permitId.slice(0, 8)}…），凭证 Active，顺序重试 200 replayed=true 且同 permitId`,
    notes: '凭证唯一性用 permitId 由 approvalId 确定性派生、审批回读与 GET /permits/:id 三方一致证明（未直接调 ListRecords）；202 的 permitId 优先取 operation.resourceId，取不到时用审批回读。',
  };
}

// CP-HEALTH-001: the batch specifies the expected agent mode; default is real.
async function caseHealth001(r) {
  const expectedAgentMode = process.env.CP_EXPECTED_AGENT_MODE ?? 'real';
  const targets = [
    { name: 'procurement', base: PROC, mode: 'real' },
    { name: 'supplier', base: SUP, mode: 'real' },
    { name: 'audit', base: AUD, mode: 'real' },
    { name: 'agent', base: AGENT, mode: expectedAgentMode },
  ];
  const downDeps = {};
  for (const target of targets) {
    const reply = await r.call(`health_${target.name}`, target.base, 'GET', '/health', null);
    const dependencies = reply.json?.data?.dependencies ?? {};
    const problems = healthProblems(reply, target.mode, target.name);
    r.check(`${target.name} batch health and dependencies`, problems.length === 0, problems.join('; '));
    if (target.mode === 'real') {
      r.check(`${target.name} /health 200`, reply.status === 200,
        `status=${reply.status} code=${code(reply)} deps=${brief(dependencies)}`);
      r.check(`${target.name} mode=real`, reply.json?.data?.mode === 'real', `mode=${reply.json?.data?.mode}`);
    } else {
      r.check('agent /health 带 meta.mode=mock', reply.json?.meta?.mode === 'mock', `meta=${brief(reply.json?.meta ?? null)}`);
      r.check('agent 声明 mode=mock', reply.json?.data?.mode === 'mock', `mode=${reply.json?.data?.mode}`);
      const body = JSON.stringify(reply.json ?? {});
      r.check('agent 响应不含 VALID 交易号',
        !body.includes('VALID') && !body.includes('txId') && !body.includes('transaction'),
        `body=${brief(body)}`);
      if (reply.status === 503) {
        downDeps.agent = Object.entries(dependencies)
          .filter(([, value]) => value?.status !== 'UP')
          .map(([name, value]) => `${name}=${value?.status}`);
        r.check('503 响应记录了依赖项名称', downDeps.agent.length > 0, `down=${downDeps.agent.join(',')}`);
      }
    }
  }

  return {
    businessIds: {},
    txIds: {}, commit: { status: 'NOT_SUBMITTED' },
    budgetUsed: 0, orderCount: 0, supplierBusinessCount: 0,
    services: { ...SERVICES_REAL, agent: { mode: expectedAgentMode, baseUrl: AGENT } },
    reason: `Four services match the batch configuration; expected agent mode=${expectedAgentMode}.`,
    notes: 'Read-only health checks; no transaction submitted.',
  };
}

// ---------- 第二组（证据/撤销/并发/预算） ----------
const EVIDENCE_MAX_BYTES = 5 * 1024 * 1024;
// 服务端在解码前按 base64 字符数判超限；这里刚好越过 5MiB 的边，避免真的传输 5MiB 文件。
const OVERSIZE_BASE64 = 'A'.repeat(4 * Math.ceil(EVIDENCE_MAX_BYTES / 3) + 4);

// 本地证据文件放在本轮产物目录下，便于“改文件/删文件”按轮留痕。
function evidenceFile(r, name) {
  const dir = join(ARTIFACTS, r.batch, r.caseId, r.prefix, 'input');
  mkdirSync(dir, { recursive: true });
  return join(dir, name);
}

async function auditVerify(r, key, { orderId, evidenceId, content }) {
  const body = { orderId, evidenceId };
  if (content !== undefined) body.contentBase64 = Buffer.from(content).toString('base64');
  return r.call(key, AUD, 'POST', '/api/v1/audit/verify-evidence', r.actors.auditor, body);
}

const auditEvidenceList = (r, key, orderId) =>
  r.call(key, AUD, 'GET', `/api/v1/audit/orders/${orderId}/evidence`, r.actors.auditor);

// 同一任务/授权下建一条授权链；tag 只用于区分同轮的多个方案/审批/凭证。
async function setupTaskGrant(r, tag = '') {
  const taskId = `${r.prefix}${tag}_task`;
  const grantId = `${r.prefix}${tag}_grant`;
  const snapshot = snapshotOf(r, { taskId, grantId });
  const taskReply = await r.call(`taskCreate${tag}`, PROC, 'POST', '/api/v1/tasks', r.actors.supervisor, { ...taskBody(r), taskId, grantId });
  r.check(`创建 Task${tag} 200`, taskReply.status === 200, `status=${taskReply.status} code=${code(taskReply)}`);
  const grantReply = await r.call(`grantCreate${tag}`, PROC, 'POST', '/api/v1/grants', r.actors.supervisor, { ...grantBody(r), grantId, taskId });
  r.check(`创建 Grant${tag} 200/VALID`,
    grantReply.status === 200 && grantReply.json?.transaction?.validationCode === 'VALID',
    `status=${grantReply.status} code=${code(grantReply)} tx=${brief(grantReply.json?.transaction ?? null)}`);
  return { taskId, grantId, snapshot, grantCreateTxId: grantReply.json?.transaction?.txId };
}

async function authorisePlanPermit(r, tag, snapshot) {
  const planId = `${r.prefix}_plan${tag}`;
  const approvalId = `${r.prefix}_approval${tag}`;
  const planReply = await r.call(`planCreate${tag}`, PROC, 'POST', '/api/v1/plans', r.actors.agent, planBody(planId, snapshot));
  r.check(`提交方案${tag} 200`, planReply.status === 200, `status=${planReply.status} code=${code(planReply)}`);
  const approveReply = await r.call(`approve${tag}`, PROC, 'POST', '/api/v1/approvals', r.actors.supervisor, { approvalId, planId });
  r.check(`审批${tag} 200/VALID`,
    approveReply.status === 200 && approveReply.json?.transaction?.validationCode === 'VALID',
    `status=${approveReply.status} code=${code(approveReply)} tx=${brief(approveReply.json?.transaction ?? null)}`);
  const issueReply = await r.call(`permitIssue${tag}`, PROC, 'POST', `/api/v1/approvals/${approvalId}/permit`, r.actors.supervisor, {});
  r.check(`发证${tag} 200/VALID`,
    issueReply.status === 200 && issueReply.json?.transaction?.validationCode === 'VALID',
    `status=${issueReply.status} code=${code(issueReply)} tx=${brief(issueReply.json?.transaction ?? null)}`);
  const permitId = issueReply.json?.data?.permitId;
  r.check(`发证${tag} 返回 permitId`, typeof permitId === 'string' && permitId.length > 0,
    `permitId=${permitId ? `${permitId.slice(0, 10)}…` : null}`);
  return {
    planId, approvalId, permitId,
    approveTxId: approveReply.json?.transaction?.txId,
    permitTxId: issueReply.json?.transaction?.txId,
  };
}

async function openAuthorisation(r, tag = '') {
  const base = await setupTaskGrant(r, tag);
  const auth = await authorisePlanPermit(r, tag, base.snapshot);
  r.ids.permitId = auth.permitId;
  return { ...base, ...auth };
}

function consumeBody({ requestId, permitId, snapshot, amount = 190000 }) {
  return {
    requestId, permitId, planSnapshot: snapshot, planHash: planHash(snapshot),
    supplierId: 'supplier_01', amount, action: 'CREATE_ORDER',
  };
}

async function consumeOne(r, { key, requestId, permitId, snapshot, amount = 190000 }) {
  const reply = await r.call(key, PROC, 'POST', '/api/v1/executions', r.actors.agent,
    consumeBody({ requestId, permitId, snapshot, amount }));
  r.check(`消费${key} 200 且 VALID`,
    reply.status === 200 && reply.json?.transaction?.validationCode === 'VALID',
    `status=${reply.status} code=${code(reply)} tx=${brief(reply.json?.transaction ?? null)}`);
  return reply;
}

async function createOrder(r, tag = '') {
  const base = await openAuthorisation(r, tag);
  const requestId = `${r.prefix}${tag}_request`;
  r.ids.requestId = requestId;
  const reply = await consumeOne(r, { key: `consume${tag}`, requestId, permitId: base.permitId, snapshot: base.snapshot });
  r.ids.executionId = reply.json?.data?.execution?.executionId;
  r.ids.orderId = reply.json?.data?.order?.orderId;
  return {
    ...base, requestId, consumeReply: reply,
    executionId: r.ids.executionId, orderId: r.ids.orderId,
    consumeTxId: reply.json?.transaction?.txId,
  };
}

// 并发请求逐个取证：单个请求网络失败也留一行结果，避免把超时误当成业务拒绝。
async function consumeConcurrently(r, items) {
  return Promise.all(items.map(async (item) => {
    try {
      const reply = await r.call(item.key, PROC, 'POST', '/api/v1/executions', r.actors.agent, item.body);
      return { item, reply };
    } catch (error) {
      const reply = { status: 0, json: { error: { code: `NETWORK_ERROR:${error?.name ?? 'Error'}` } } };
      r.calls[item.key] = reply;
      r.requests[item.key] = { method: 'POST', url: PROC + '/api/v1/executions', body: item.body };
      return { item, reply };
    }
  }));
}

// 同一路径并发多次 POST（发证用例）：单个请求网络失败也留一行结果，不中断其余请求。
async function postConcurrently(r, requests) {
  return Promise.all(requests.map(async (item) => {
    try {
      return await r.call(item.key, PROC, 'POST', item.path, item.token, item.body);
    } catch (error) {
      const reply = { status: 0, json: { error: { code: `NETWORK_ERROR:${error?.name ?? 'Error'}` } } };
      r.calls[item.key] = reply;
      r.requests[item.key] = { method: 'POST', url: PROC + item.path, body: item.body ?? null };
      return reply;
    }
  }));
}

// 202 只给 operationId：轮询到 VALID/INVALID 定案；超时仍 UNKNOWN 时留 settled=false 由用例记为未决。
async function pollOperation(r, operationId, { token, keyPrefix, timeoutMs = 30000, intervalMs = 2000 }) {
  const began = Date.now();
  const rows = [];
  let reply = null;
  let data = null;
  while (true) {
    reply = await r.call(`${keyPrefix}${rows.length + 1}`, PROC, 'GET', `/api/v1/operations/${operationId}`, token);
    data = reply.json?.data ?? null;
    rows.push({
      afterMs: Date.now() - began, http: reply.status, code: code(reply),
      status: data?.status ?? null, resourceId: data?.resourceId ?? null, txId: data?.txId ?? null,
    });
    if (['VALID', 'INVALID'].includes(data?.status)) break;
    if (Date.now() - began >= timeoutMs) break;
    await sleep(intervalMs);
  }
  return {
    reply, data, rows, elapsedMs: Date.now() - began,
    settled: ['VALID', 'INVALID'].includes(data?.status),
  };
}

function consumeRow(item, reply) {
  return {
    requestId: item.requestId, status: reply.status, code: code(reply),
    validationCode: reply.json?.transaction?.validationCode ?? null,
    transactionStatus: reply.json?.transaction?.status ?? null,
    executionId: reply.json?.data?.execution?.executionId ?? null,
    orderId: reply.json?.data?.order?.orderId ?? null,
    replayed: reply.json?.replayed ?? null,
    txId: reply.json?.transaction?.txId ?? null,
  };
}

const distributionOf = (rows) => rows
  .map((row) => `${row.status}${row.code ? `/${row.code}` : ''}${row.validationCode ? `(${row.validationCode})` : ''}`)
  .join(',');

// CP-EVID-001：登记→MATCH，改本地文件→MISMATCH，删文件→MISSING（3 轮）。
async function caseEvid001(r) {
  const flow = await createOrder(r);
  const evidenceId = `${r.prefix}_evid`;
  const original = Buffer.from(JSON.stringify({
    kind: 'EXECUTION_LOG', taskId: flow.taskId, orderId: flow.orderId,
    executionId: flow.executionId, requestId: flow.requestId,
  }, null, 2), 'utf8');
  const file = evidenceFile(r, 'execution-log.json');
  writeFileSync(file, original);

  const upload = await r.call('evidenceUpload', PROC, 'POST', `/api/v1/orders/${flow.orderId}/evidence`, r.actors.supervisor,
    { evidenceId, kind: 'EXECUTION_LOG', contentBase64: original.toString('base64') });
  r.check('证据登记 200 且 VALID',
    upload.status === 200 && upload.json?.transaction?.validationCode === 'VALID',
    `status=${upload.status} code=${code(upload)} tx=${brief(upload.json?.transaction ?? null)}`);
  r.txIds.registerEvidence = upload.json?.transaction?.txId;
  r.check('登记摘要为服务端实算的文件摘要', upload.json?.data?.sha256 === sha256Bytes(original),
    `sha256=${upload.json?.data?.sha256} 实算=${sha256Bytes(original)}`);

  const download = await r.call('evidenceDownload', PROC, 'GET', `/api/v1/evidence/${evidenceId}/content`, r.actors.supervisor);
  r.check('读回材料 200', download.status === 200, `status=${download.status} code=${code(download)}`);
  const registeredHash = download.json?.data?.sha256;
  r.check('读回摘要与登记一致', registeredHash === sha256Bytes(original), `sha256=${registeredHash}`);

  const match = await auditVerify(r, 'auditMatch', { orderId: flow.orderId, evidenceId, content: readFileSync(file) });
  r.check('审计核对 MATCH', match.status === 200 && match.json?.data?.result === 'MATCH',
    `status=${match.status} code=${code(match)} data=${brief(match.json?.data ?? null)}`);
  r.check('MATCH 的 expectedHash 只来自链上登记', match.json?.data?.expectedHash === registeredHash,
    `expectedHash=${match.json?.data?.expectedHash}`);
  r.check('MATCH 的 actualHash 为本地文件摘要', match.json?.data?.actualHash === sha256Bytes(readFileSync(file)),
    `actualHash=${match.json?.data?.actualHash}`);

  const tampered = Buffer.concat([original, Buffer.from('\n{"tampered":true}\n', 'utf8')]);
  writeFileSync(file, tampered);
  const mismatch = await auditVerify(r, 'auditMismatch', { orderId: flow.orderId, evidenceId, content: readFileSync(file) });
  r.check('改本地文件后 MISMATCH', mismatch.status === 200 && mismatch.json?.data?.result === 'MISMATCH',
    `status=${mismatch.status} code=${code(mismatch)} result=${mismatch.json?.data?.result}`);
  r.check('MISMATCH 的 expectedHash 仍是链上登记摘要', mismatch.json?.data?.expectedHash === registeredHash,
    `expectedHash=${mismatch.json?.data?.expectedHash}`);
  r.check('MISMATCH 的 actualHash 为篡改后文件摘要', mismatch.json?.data?.actualHash === sha256Bytes(tampered),
    `actualHash=${mismatch.json?.data?.actualHash}`);

  unlinkSync(file);
  const missing = await auditVerify(r, 'auditMissing', { orderId: flow.orderId, evidenceId });
  r.check('删本地文件后 MISSING', missing.status === 200 && missing.json?.data?.result === 'MISSING',
    `status=${missing.status} result=${missing.json?.data?.result}`);
  r.check('缺件 reason=CONTENT_NOT_PROVIDED', missing.json?.data?.reason === 'CONTENT_NOT_PROVIDED',
    `reason=${missing.json?.data?.reason}`);
  r.check('缺件仍给链上登记摘要且不报 MATCH',
    missing.json?.data?.expectedHash === registeredHash && missing.json?.data?.result !== 'MATCH',
    `expectedHash=${missing.json?.data?.expectedHash} result=${missing.json?.data?.result}`);
  r.check('缺件不提供 actualHash', missing.json?.data?.actualHash === undefined,
    `actualHash=${missing.json?.data?.actualHash}`);

  return {
    businessIds: {
      taskId: flow.taskId, grantId: flow.grantId, planId: flow.planId, approvalId: flow.approvalId,
      permitId: flow.permitId, requestId: flow.requestId, executionId: flow.executionId,
      orderId: flow.orderId, evidenceId,
    },
    txIds: { approve: flow.approveTxId, issuePermit: flow.permitTxId, consume: flow.consumeTxId, registerEvidence: r.txIds.registerEvidence },
    commit: { status: 'VALID', local: false, txId: flow.consumeTxId },
    budgetUsed: 190000, orderCount: 1, supplierBusinessCount: 0,
    services: SERVICES_REAL,
    reason: `登记 EXECUTION_LOG 后审计核对 MATCH；改本地文件后 MISMATCH（expectedHash 仍为链上登记摘要）；删文件后 MISSING/CONTENT_NOT_PROVIDED，未报 MATCH`,
    notes: '审计核验内容取自本轮产物目录下的证据文件；expectedHash 只来自链上登记（GET /evidence/:evidenceId/content 与审计 expectedHash 一致）。',
  };
}

// CP-EVID-002：损坏 base64→400，超限→413，同 ID 不同文件→409 且原登记不覆盖（3 轮）。
async function caseEvid002(r) {
  const flow = await createOrder(r);
  const evidenceId = `${r.prefix}_evid`;
  const original = Buffer.from(JSON.stringify({ kind: 'EXECUTION_LOG', orderId: flow.orderId, round: 'upload-guard' }), 'utf8');
  const file = evidenceFile(r, 'execution-log.json');
  writeFileSync(file, original);

  const upload = await r.call('evidenceUpload', PROC, 'POST', `/api/v1/orders/${flow.orderId}/evidence`, r.actors.supervisor,
    { evidenceId, kind: 'EXECUTION_LOG', contentBase64: original.toString('base64') });
  r.check('基线证据登记 200 且 VALID',
    upload.status === 200 && upload.json?.transaction?.validationCode === 'VALID',
    `status=${upload.status} code=${code(upload)} tx=${brief(upload.json?.transaction ?? null)}`);
  r.txIds.registerEvidence = upload.json?.transaction?.txId;
  const hashOriginal = upload.json?.data?.sha256;
  r.check('基线登记摘要为实算值', hashOriginal === sha256Bytes(original), `sha256=${hashOriginal}`);

  const damaged = await r.call('evidenceDamagedBase64', PROC, 'POST', `/api/v1/orders/${flow.orderId}/evidence`, r.actors.supervisor,
    { evidenceId: `${r.prefix}_evid_bad`, kind: 'EXECUTION_LOG', contentBase64: 'this-is-not_base64!!!' });
  r.check('损坏 base64 返回 400', damaged.status === 400, `status=${damaged.status} code=${code(damaged)}`);
  r.check('损坏 base64 错误码 INVALID_ARGUMENT', code(damaged) === 'INVALID_ARGUMENT', `code=${code(damaged)}`);
  r.check('损坏 base64 未提交链上交易', damaged.json?.transaction === undefined, `body=${brief(damaged.json)}`);

  const oversized = await r.call('evidenceOversized', PROC, 'POST', `/api/v1/orders/${flow.orderId}/evidence`, r.actors.supervisor,
    { evidenceId: `${r.prefix}_evid_big`, kind: 'EXECUTION_LOG', contentBase64: OVERSIZE_BASE64 }, { recordBody: false });
  r.check('超限返回 413', oversized.status === 413, `status=${oversized.status} code=${code(oversized)}`);
  r.check('超限错误码 PAYLOAD_TOO_LARGE', code(oversized) === 'PAYLOAD_TOO_LARGE', `code=${code(oversized)}`);
  r.check('超限未提交链上交易', oversized.json?.transaction === undefined, `body=${brief(oversized.json)}`);

  const changed = Buffer.concat([original, Buffer.from('\n{"replaced":true}\n', 'utf8')]);
  const conflict = await r.call('evidenceConflict', PROC, 'POST', `/api/v1/orders/${flow.orderId}/evidence`, r.actors.supervisor,
    { evidenceId, kind: 'EXECUTION_LOG', contentBase64: changed.toString('base64') });
  r.check('同 evidenceId 不同文件返回 409', conflict.status === 409, `status=${conflict.status} code=${code(conflict)}`);
  r.check('冲突码 IDEMPOTENCY_CONFLICT', code(conflict) === 'IDEMPOTENCY_CONFLICT', `code=${code(conflict)}`);
  r.check('冲突请求未提交链上交易', conflict.json?.transaction === undefined, `body=${brief(conflict.json)}`);

  const download = await r.call('evidenceDownloadAfter', PROC, 'GET', `/api/v1/evidence/${evidenceId}/content`, r.actors.supervisor);
  r.check('原登记摘要未被覆盖', download.json?.data?.sha256 === sha256Bytes(original),
    `sha256=${download.json?.data?.sha256} 实算=${sha256Bytes(original)}`);

  const list = await auditEvidenceList(r, 'auditListAfter', flow.orderId);
  const registered = (list.json?.data?.items ?? []).filter((item) => item.result === 'REGISTERED');
  r.check('链上只保留一条登记记录',
    registered.length === 1 && registered[0]?.evidenceId === evidenceId,
    `registered=${brief(registered, 400)}`);
  r.check('链上登记摘要仍为原文件摘要', registered[0]?.expectedHash === sha256Bytes(original),
    `expectedHash=${registered[0]?.expectedHash}`);

  const match = await auditVerify(r, 'auditMatchAfter', { orderId: flow.orderId, evidenceId, content: readFileSync(file) });
  r.check('原文件仍可核对 MATCH', match.status === 200 && match.json?.data?.result === 'MATCH',
    `status=${match.status} result=${match.json?.data?.result}`);

  return {
    businessIds: {
      taskId: flow.taskId, grantId: flow.grantId, planId: flow.planId, approvalId: flow.approvalId,
      permitId: flow.permitId, requestId: flow.requestId, executionId: flow.executionId,
      orderId: flow.orderId, evidenceId,
    },
    txIds: { approve: flow.approveTxId, issuePermit: flow.permitTxId, consume: flow.consumeTxId, registerEvidence: r.txIds.registerEvidence },
    commit: { status: 'VALID', local: false, txId: flow.consumeTxId },
    budgetUsed: 190000, orderCount: 1, supplierBusinessCount: 0,
    services: SERVICES_REAL,
    reason: `损坏 base64 → 400 INVALID_ARGUMENT；5MiB 超限 → 413 PAYLOAD_TOO_LARGE；同 evidenceId 换文件 → 409 IDEMPOTENCY_CONFLICT；三次失败均无 transaction，原登记摘要与链上记录未变`,
    notes: '超限请求体只在本轮产物里记长度，不写 7MB base64；基线与审计清单均证明原登记未被覆盖。',
  };
}

// CP-EVID-003：有登记但缺文件 → MISSING/CONTENT_NOT_PROVIDED，REGISTERED 不得当 MATCH（3 轮）。
async function caseEvid003(r) {
  const flow = await createOrder(r);
  const evidenceId = `${r.prefix}_evid`;
  const original = Buffer.from(JSON.stringify({ kind: 'EXECUTION_LOG', orderId: flow.orderId, case: 'registered-but-missing' }), 'utf8');
  const file = evidenceFile(r, 'execution-log.json');
  writeFileSync(file, original);

  const upload = await r.call('evidenceUpload', PROC, 'POST', `/api/v1/orders/${flow.orderId}/evidence`, r.actors.supervisor,
    { evidenceId, kind: 'EXECUTION_LOG', contentBase64: original.toString('base64') });
  r.check('证据登记 200 且 VALID',
    upload.status === 200 && upload.json?.transaction?.validationCode === 'VALID',
    `status=${upload.status} code=${code(upload)} tx=${brief(upload.json?.transaction ?? null)}`);
  r.txIds.registerEvidence = upload.json?.transaction?.txId;

  const listBefore = await auditEvidenceList(r, 'auditListBefore', flow.orderId);
  const registered = (listBefore.json?.data?.items ?? []).filter((item) => item.evidenceId === evidenceId);
  r.check('审计清单显示该 evidenceId 已登记',
    registered.length === 1 && registered[0]?.result === 'REGISTERED' && registered[0]?.expectedHash === sha256Bytes(original),
    `registered=${brief(registered, 400)}`);

  unlinkSync(file);
  const missing = await auditVerify(r, 'auditMissing', { orderId: flow.orderId, evidenceId });
  r.check('有登记但缺文件返回 MISSING', missing.status === 200 && missing.json?.data?.result === 'MISSING',
    `status=${missing.status} code=${code(missing)} result=${missing.json?.data?.result}`);
  r.check('缺件 reason=CONTENT_NOT_PROVIDED', missing.json?.data?.reason === 'CONTENT_NOT_PROVIDED',
    `reason=${missing.json?.data?.reason}`);
  r.check('REGISTERED 不得当作 MATCH',
    missing.json?.data?.result !== 'MATCH' && missing.json?.data?.actualHash === undefined,
    `result=${missing.json?.data?.result} actualHash=${missing.json?.data?.actualHash}`);
  r.check('expectedHash 仍只来自链上登记', missing.json?.data?.expectedHash === sha256Bytes(original),
    `expectedHash=${missing.json?.data?.expectedHash}`);

  return {
    businessIds: {
      taskId: flow.taskId, grantId: flow.grantId, planId: flow.planId, approvalId: flow.approvalId,
      permitId: flow.permitId, requestId: flow.requestId, executionId: flow.executionId,
      orderId: flow.orderId, evidenceId,
    },
    txIds: { approve: flow.approveTxId, issuePermit: flow.permitTxId, consume: flow.consumeTxId, registerEvidence: r.txIds.registerEvidence },
    commit: { status: 'VALID', local: false, txId: flow.consumeTxId },
    budgetUsed: 190000, orderCount: 1, supplierBusinessCount: 0,
    services: SERVICES_REAL,
    reason: `登记后删除本地证据文件，审计清单仍显示 REGISTERED，但核对结果为 MISSING（reason=CONTENT_NOT_PROVIDED、无 actualHash），未报 MATCH`,
    notes: '采购服务按设计保留原始字节供恢复，本轮“删文件”指删除提交方持有的本地文件，并以省略 contentBase64 的核对请求取证。',
  };
}

// CP-REVOKE-001：发证后先撤销（Permit / Grant），再用该凭证消费必须被拒且无订单（3 轮）。
async function caseRevoke001(r) {
  // 变体 A：撤销 Permit 后消费
  const a = await openAuthorisation(r, '_a');
  const requestA = `${r.prefix}_a_request`;
  const revokePermit = await r.call('permitRevoke', PROC, 'POST', `/api/v1/permits/${a.permitId}/revoke`, r.actors.supervisor, {});
  r.check('撤销 Permit 200/VALID',
    revokePermit.status === 200 && revokePermit.json?.transaction?.validationCode === 'VALID',
    `status=${revokePermit.status} code=${code(revokePermit)} tx=${brief(revokePermit.json?.transaction ?? null)}`);
  r.check('Permit 状态为 Revoked', revokePermit.json?.data?.status === 'Revoked', `status=${revokePermit.json?.data?.status}`);

  const consumeRevoked = await r.call('consumeAfterPermitRevoke', PROC, 'POST', '/api/v1/executions', r.actors.agent,
    consumeBody({ requestId: requestA, permitId: a.permitId, snapshot: a.snapshot }));
  r.check('撤销 Permit 后消费被拒 409', consumeRevoked.status === 409,
    `status=${consumeRevoked.status} code=${code(consumeRevoked)}`);
  r.check('拒绝码 PERMIT_REVOKED', code(consumeRevoked) === 'PERMIT_REVOKED', `code=${code(consumeRevoked)}`);
  r.check('被拒消费未提交链上交易', consumeRevoked.json?.transaction === undefined, `body=${brief(consumeRevoked.json)}`);
  const byRequestA = await r.call('byRequestAfterPermitRevoke', PROC, 'GET', `/api/v1/executions/by-request/${requestA}`, r.actors.agent);
  r.check('撤销 Permit 后无该 requestId 的执行记录（404）', byRequestA.status === 404,
    `status=${byRequestA.status} code=${code(byRequestA)}`);
  const grantA = await r.call('grantAfterPermitRevoke', PROC, 'GET', `/api/v1/grants/${a.grantId}`, r.actors.supervisor);
  r.check('撤销 Permit 后预算未增加（budgetUsed=0）', grantA.json?.data?.budgetUsed === 0, `budgetUsed=${grantA.json?.data?.budgetUsed}`);

  // 变体 B：撤销 Grant 后消费
  const b = await openAuthorisation(r, '_b');
  const requestB = `${r.prefix}_b_request`;
  const revokeGrant = await r.call('grantRevoke', PROC, 'POST', `/api/v1/grants/${b.grantId}/revoke`, r.actors.supervisor, {});
  r.check('撤销 Grant 200/VALID',
    revokeGrant.status === 200 && revokeGrant.json?.transaction?.validationCode === 'VALID',
    `status=${revokeGrant.status} code=${code(revokeGrant)} tx=${brief(revokeGrant.json?.transaction ?? null)}`);
  r.check('Grant 状态为 Revoked', revokeGrant.json?.data?.status === 'Revoked', `status=${revokeGrant.json?.data?.status}`);

  const consumeRevokedGrant = await r.call('consumeAfterGrantRevoke', PROC, 'POST', '/api/v1/executions', r.actors.agent,
    consumeBody({ requestId: requestB, permitId: b.permitId, snapshot: b.snapshot }));
  r.check('撤销 Grant 后消费被拒 409', consumeRevokedGrant.status === 409,
    `status=${consumeRevokedGrant.status} code=${code(consumeRevokedGrant)}`);
  r.check('拒绝码 GRANT_REVOKED', code(consumeRevokedGrant) === 'GRANT_REVOKED', `code=${code(consumeRevokedGrant)}`);
  r.check('被拒消费未提交链上交易', consumeRevokedGrant.json?.transaction === undefined, `body=${brief(consumeRevokedGrant.json)}`);
  const byRequestB = await r.call('byRequestAfterGrantRevoke', PROC, 'GET', `/api/v1/executions/by-request/${requestB}`, r.actors.agent);
  r.check('撤销 Grant 后无该 requestId 的执行记录（404）', byRequestB.status === 404,
    `status=${byRequestB.status} code=${code(byRequestB)}`);
  const grantB = await r.call('grantAfterGrantRevoke', PROC, 'GET', `/api/v1/grants/${b.grantId}`, r.actors.supervisor);
  r.check('撤销 Grant 后预算未增加（budgetUsed=0）', grantB.json?.data?.budgetUsed === 0, `budgetUsed=${grantB.json?.data?.budgetUsed}`);
  const permitB = await r.call('permitAfterGrantRevoke', PROC, 'GET', `/api/v1/permits/${b.permitId}`, r.actors.supervisor);
  r.check('撤销 Grant 不改写未使用的凭证状态（仍 Active）', permitB.json?.data?.status === 'Active', `status=${permitB.json?.data?.status}`);

  r.ids.taskId = a.taskId;
  r.ids.grantId = a.grantId;
  r.txIds.revokePermit = revokePermit.json?.transaction?.txId;

  return {
    businessIds: {
      taskId: a.taskId, grantId: a.grantId, planId: a.planId, approvalId: a.approvalId,
      permitId: a.permitId, requestId: requestA,
    },
    txIds: { approve: a.approveTxId, issuePermit: a.permitTxId, revokePermit: revokePermit.json?.transaction?.txId },
    commit: { status: 'VALID', local: false, txId: revokePermit.json?.transaction?.txId },
    budgetUsed: 0, orderCount: 0, supplierBusinessCount: 0,
    services: SERVICES_REAL,
    reason: `撤销 Permit 后消费 409 PERMIT_REVOKED、撤销 Grant 后消费 409 GRANT_REVOKED；两次均无 transaction、按 requestId 查无执行记录、budgetUsed=0`,
    notes: `变体 B 编号：taskId=${b.taskId}、grantId=${b.grantId}、permitId=${String(b.permitId).slice(0, 12)}…；撤销只发链上撤销交易，被拒消费在背书阶段终止，未广播。`,
  };
}

// CP-REVOKE-002：消费 VALID 后再撤销，订单与预算保留，原请求重试返回既有结果（3 轮）。
async function caseRevoke002(r) {
  const flow = await createOrder(r);
  const orderBefore = await r.call('orderBefore', PROC, 'GET', `/api/v1/orders/${flow.orderId}`, r.actors.supervisor);
  r.check('消费后订单为 PendingSupplier 且未确认',
    orderBefore.json?.data?.status === 'PendingSupplier' && orderBefore.json?.data?.supplierConfirmation === null,
    `status=${orderBefore.json?.data?.status}`);

  const permitRevoke = await r.call('permitRevokeAfterConsume', PROC, 'POST', `/api/v1/permits/${flow.permitId}/revoke`, r.actors.supervisor, {});
  r.check('已消费 Permit 撤销被拒 409', permitRevoke.status === 409,
    `status=${permitRevoke.status} code=${code(permitRevoke)}`);
  r.check('撤销已消费 Permit 的实际码 INVALID_STATE', code(permitRevoke) === 'INVALID_STATE', `code=${code(permitRevoke)}`);

  const grantRevoke = await r.call('grantRevokeAfterConsume', PROC, 'POST', `/api/v1/grants/${flow.grantId}/revoke`, r.actors.supervisor, {});
  r.check('撤销 Grant 200/VALID',
    grantRevoke.status === 200 && grantRevoke.json?.transaction?.validationCode === 'VALID',
    `status=${grantRevoke.status} code=${code(grantRevoke)} tx=${brief(grantRevoke.json?.transaction ?? null)}`);
  r.check('Grant 状态为 Revoked', grantRevoke.json?.data?.status === 'Revoked', `status=${grantRevoke.json?.data?.status}`);

  const orderAfter = await r.call('orderAfter', PROC, 'GET', `/api/v1/orders/${flow.orderId}`, r.actors.supervisor);
  r.check('撤销后订单仍在且状态不回退',
    orderAfter.status === 200 && orderAfter.json?.data?.status === 'PendingSupplier' && orderAfter.json?.data?.supplierConfirmation === null,
    `status=${orderAfter.status} orderStatus=${orderAfter.json?.data?.status}`);
  r.check('订单与执行关联未被改写',
    orderAfter.json?.data?.orderId === flow.orderId && orderAfter.json?.data?.executionId === flow.executionId,
    `orderId=${orderAfter.json?.data?.orderId} executionId=${orderAfter.json?.data?.executionId}`);

  const byRequest = await r.call('byRequestAfterRevoke', PROC, 'GET', `/api/v1/executions/by-request/${flow.requestId}`, r.actors.agent);
  r.check('by-request 重试返回原 executionId/orderId',
    byRequest.status === 200 && byRequest.json?.data?.execution?.executionId === flow.executionId
      && byRequest.json?.data?.order?.orderId === flow.orderId,
    `status=${byRequest.status} executionId=${byRequest.json?.data?.execution?.executionId}`);

  const retry = await r.call('consumeRetryAfterRevoke', PROC, 'POST', '/api/v1/executions', r.actors.agent,
    consumeBody({ requestId: flow.requestId, permitId: flow.permitId, snapshot: flow.snapshot }));
  r.check('同 requestId 重试 200 且 replayed=true', retry.status === 200 && retry.json?.replayed === true,
    `status=${retry.status} replayed=${retry.json?.replayed} code=${code(retry)}`);
  r.check('重试仍返回原执行与订单，不产生第二订单',
    retry.json?.data?.execution?.executionId === flow.executionId && retry.json?.data?.order?.orderId === flow.orderId,
    `executionId=${retry.json?.data?.execution?.executionId} orderId=${retry.json?.data?.order?.orderId}`);

  const grantAfter = await r.call('grantAfterRevoke', PROC, 'GET', `/api/v1/grants/${flow.grantId}`, r.actors.supervisor);
  r.check('预算不退（budgetUsed 仍 190000）', grantAfter.json?.data?.budgetUsed === 190000, `budgetUsed=${grantAfter.json?.data?.budgetUsed}`);
  r.check('撤销后的 Grant 保留已占用预算', grantAfter.json?.data?.status === 'Revoked' && grantAfter.json?.data?.budgetUsed === 190000,
    `status=${grantAfter.json?.data?.status} budgetUsed=${grantAfter.json?.data?.budgetUsed}`);

  const permitGet = await r.call('permitAfterRevoke', PROC, 'GET', `/api/v1/permits/${flow.permitId}`, r.actors.supervisor);
  r.check('凭证仍为 Consumed', permitGet.json?.data?.status === 'Consumed', `status=${permitGet.json?.data?.status}`);

  return {
    businessIds: {
      taskId: flow.taskId, grantId: flow.grantId, planId: flow.planId, approvalId: flow.approvalId,
      permitId: flow.permitId, requestId: flow.requestId, executionId: flow.executionId, orderId: flow.orderId,
    },
    txIds: { approve: flow.approveTxId, issuePermit: flow.permitTxId, consume: flow.consumeTxId, revokeGrant: grantRevoke.json?.transaction?.txId },
    commit: { status: 'VALID', local: false, txId: flow.consumeTxId },
    budgetUsed: 190000, orderCount: 1, supplierBusinessCount: 0,
    services: SERVICES_REAL,
    reason: `消费 VALID 后撤销已消费 Permit 返回 409 INVALID_STATE；撤销 Grant 200/VALID 后订单仍 PendingSupplier、by-request 与同 requestId 重试都返回原 executionId/orderId，budgetUsed 仍 190000`,
    notes: '已消费凭证不能撤销，因此“撤销”以 Grant 撤销落地；重试走既有 Operation 重放路径（replayed=true），没有新增订单或预算占用。',
  };
}

// CP-CONC-001：同一凭证 10 个不同 requestId 并发消费，最多一个订单（3 轮 × 10 请求）。
async function caseConc001(r) {
  const base = await openAuthorisation(r, '');
  const requestIds = makeConcurrentRequestIds(r.prefix, 10);
  const results = await consumeConcurrently(r, requestIds.map((requestId, index) => ({
    key: `consume_${index + 1}`, requestId,
    body: consumeBody({ requestId, permitId: base.permitId, snapshot: base.snapshot }),
  })));
  const rows = results.map(({ item, reply }) => consumeRow(item, reply));
  const distribution = distributionOf(rows);
  const successes = rows.filter((row) => row.status === 200 && typeof row.orderId === 'string');
  const pending = rows.filter((row) => row.status === 202);
  const rejected = rows.filter((row) => row.status !== 200 && row.status !== 202);

  r.record('10 个请求中只有 1 个成功创建订单', successes.length === 1,
    `successes=${successes.length} pending=${pending.length} rejected=${rejected.length} distribution=${distribution}`);
  r.record('成功订单唯一', new Set(successes.map((row) => row.orderId)).size === 1 && successes.length === 1,
    `orderIds=${successes.map((row) => row.orderId).join(',')}`);
  r.record('其余请求都没有产生订单', [...pending, ...rejected].every((row) => row.orderId === null), distribution);
  r.record('其余请求返回 PERMIT_CONSUMED / COMMIT_INVALID / 202',
    rejected.every((row) => ['PERMIT_CONSUMED', 'COMMIT_INVALID'].includes(row.code)),
    `rejected=${rejected.map((row) => `${row.status}/${row.code}${row.validationCode ? `(${row.validationCode})` : ''}`).join(',') || 'none'}`);
  r.assertNoFailure();

  const success = successes[0];
  const expectedOrderId = orderIdOf(executionIdOf(r.actors.identities.agent, success.requestId));
  r.record('成功订单号与该 requestId 的确定性ID一致', success.orderId === expectedOrderId,
    `orderId=${success.orderId} 期望=${expectedOrderId}`);

  const byRequest = await r.call('byRequestSuccess', PROC, 'GET', `/api/v1/executions/by-request/${success.requestId}`, r.actors.agent);
  r.record('成功 requestId 可查回同一 executionId',
    byRequest.status === 200 && byRequest.json?.data?.execution?.executionId === success.executionId,
    `status=${byRequest.status} executionId=${byRequest.json?.data?.execution?.executionId}`);

  const otherRequest = [...rejected, ...pending].find((row) => row.requestId !== success.requestId);
  if (otherRequest) {
    const other = await r.call('byRequestRejected', PROC, 'GET', `/api/v1/executions/by-request/${otherRequest.requestId}`, r.actors.agent);
    r.record('被拒 requestId 没有执行记录（404）', other.status === 404, `status=${other.status} code=${code(other)}`);
  }

  const grantAfter = await r.call('grantAfterConcurrent', PROC, 'GET', `/api/v1/grants/${base.grantId}`, r.actors.supervisor);
  r.record('最终预算与单一订单吻合（budgetUsed=190000）', grantAfter.json?.data?.budgetUsed === 190000,
    `budgetUsed=${grantAfter.json?.data?.budgetUsed}`);
  r.assertNoFailure();

  r.ids.permitId = base.permitId;
  r.ids.requestId = success.requestId;
  r.ids.executionId = success.executionId;
  r.ids.orderId = success.orderId;

  return {
    businessIds: {
      taskId: base.taskId, grantId: base.grantId, planId: base.planId, approvalId: base.approvalId,
      permitId: base.permitId, requestId: success.requestId,
      executionId: success.executionId, orderId: success.orderId,
    },
    txIds: { approve: base.approveTxId, issuePermit: base.permitTxId, consume: success.txId },
    commit: { status: 'VALID', local: false, txId: success.txId },
    budgetUsed: 190000, orderCount: 1, supplierBusinessCount: 0,
    services: SERVICES_REAL,
    reason: `同一 permitId 并发 10 个 requestId：1 个 VALID 订单（${String(success.requestId)}），其余 ${rejected.length} 个拒绝、${pending.length} 个待定；分布 ${distribution}；最终 budgetUsed=190000`,
    notes: '409 COMMIT_INVALID 携带 MVCC_READ_CONFLICT 表示提交期同 key（凭证/授权）冲突回滚；被拒请求按 requestId 查无执行记录，预算只记一次。',
  };
}

// CP-BUDG-001：同一 Grant 下 3 个凭证合计超预算并发消费，占用不得超 budgetLimit（3 轮 × 3 凭证）。
async function caseBudg001(r) {
  const base = await setupTaskGrant(r, '');
  const auths = [];
  for (let index = 1; index <= 3; index += 1) {
    auths.push(await authorisePlanPermit(r, `_i${index}`, base.snapshot));
  }
  const items = auths.map((auth, index) => {
    const requestId = `${r.prefix}_request_i${index + 1}`;
    return { key: `consume_${index + 1}`, requestId, permitId: auth.permitId, body: consumeBody({ requestId, permitId: auth.permitId, snapshot: base.snapshot }) };
  });
  const results = await consumeConcurrently(r, items);
  const rows = results.map(({ item, reply }) => ({ ...consumeRow(item, reply), permitId: item.permitId }));
  const distribution = distributionOf(rows);
  const successes = rows.filter((row) => row.status === 200 && typeof row.orderId === 'string');
  const pending = rows.filter((row) => row.status === 202);
  const rejected = rows.filter((row) => row.status !== 200 && row.status !== 202);

  r.record('3 个凭证合计超预算，最多 1 个订单成功', successes.length === 1,
    `successes=${successes.length} pending=${pending.length} rejected=${rejected.length} distribution=${distribution}`);
  r.record('其余请求都没有产生订单', [...pending, ...rejected].every((row) => row.orderId === null), distribution);

  // 提交期同 key 冲突的请求用同一 requestId 重试，取得预算拒绝的确定码（不是新请求）。
  const retryRow = rows.find((row) => row.code === 'COMMIT_INVALID' && row.validationCode === 'MVCC_READ_CONFLICT');
  let retry = null;
  if (retryRow) {
    retry = await r.call('consumeRetry', PROC, 'POST', '/api/v1/executions', r.actors.agent,
      consumeBody({ requestId: retryRow.requestId, permitId: retryRow.permitId, snapshot: base.snapshot }));
  }

  const grantAfter = await r.call('grantAfter', PROC, 'GET', `/api/v1/grants/${base.grantId}`, r.actors.supervisor);
  const budgetUsed = grantAfter.json?.data?.budgetUsed;
  r.record('有效占用不超 budgetLimit（budgetUsed ≤ 200000）',
    typeof budgetUsed === 'number' && budgetUsed <= 200000, `budgetUsed=${budgetUsed} budgetLimit=200000`);
  r.record('预算只记成功订单的金额', budgetUsed === successes.length * 190000,
    `budgetUsed=${budgetUsed} successes=${successes.length}`);

  const refusalCodes = [...rejected.map((row) => row.code), retry ? code(retry) : null].filter(Boolean);
  r.record('超出预算的消费被拒（BUDGET_EXCEEDED 或提交期 INVALID 回滚）',
    refusalCodes.length > 0 && refusalCodes.every((item) => ['BUDGET_EXCEEDED', 'COMMIT_INVALID'].includes(item)),
    `codes=${refusalCodes.join(',') || 'none'} distribution=${distribution}`);
  r.record('取证到 BUDGET_EXCEEDED 拒绝码',
    refusalCodes.includes('BUDGET_EXCEEDED')
      || (retry !== null && code(retry) === 'BUDGET_EXCEEDED'),
    `batchCodes=${rejected.map((row) => row.code).join(',') || 'none'} retry=${retry ? `${retry.status}/${code(retry)}` : 'none'}`);
  if (retry) {
    r.record('MVCC 回滚后同 requestId 重试得 BUDGET_EXCEEDED',
      retry.status === 409 && code(retry) === 'BUDGET_EXCEEDED',
      `status=${retry.status} code=${code(retry)} body=${brief(retry.json)}`);
    r.record('重试被拒后仍未产生订单', retry.json?.data === undefined || retry.json?.data?.order === undefined,
      `body=${brief(retry.json)}`);
  }
  r.assertNoFailure();

  const success = successes[0];
  const successAuth = auths[rows.findIndex((row) => row.requestId === success.requestId)];
  if (success) {
    r.ids.permitId = success.permitId;
    r.ids.requestId = success.requestId;
    r.ids.executionId = success.executionId;
    r.ids.orderId = success.orderId;
  }

  return {
    businessIds: {
      taskId: base.taskId, grantId: base.grantId,
      planId: (successAuth ?? auths[0]).planId,
      approvalId: (successAuth ?? auths[0]).approvalId,
      permitId: success ? success.permitId : auths[0].permitId,
      requestId: success ? success.requestId : items[0].requestId,
      ...(success ? { executionId: success.executionId, orderId: success.orderId } : {}),
    },
    txIds: {
      approve: auths[0].approveTxId, issuePermit: auths[0].permitTxId,
      ...(success ? { consume: success.txId } : {}),
    },
    commit: success ? { status: 'VALID', local: false, txId: success.txId } : { status: 'NOT_SUBMITTED' },
    budgetUsed: typeof budgetUsed === 'number' ? budgetUsed : 0,
    orderCount: successes.length,
    supplierBusinessCount: 0,
    services: SERVICES_REAL,
    reason: `同一 Grant 下 3 个各 190000 的凭证并发消费（合计 570000 > 200000）：成功 ${successes.length} 个，其余 ${rejected.length} 拒绝 / ${pending.length} 待定；分布 ${distribution}；最终 budgetUsed=${budgetUsed}，未超上限`,
    notes: `三个凭证：${auths.map((auth) => `${String(auth.permitId).slice(0, 10)}…`).join(', ')}；提交期 MVCC 回滚者以同一 requestId 重试${retry ? `得到 ${retry.status}/${code(retry)}` : '（本轮未出现 MVCC 回滚）'}。`,
  };
}

// ---------- 第三组（恢复/离线/仲裁）：停/起服务与 peer ----------
// 只动本机进程与已存在容器；不建网络、不删容器/卷/库，每次停起都成对执行并留痕。
const PEER_ORGP = 'peer0.orgp.example.com';
const PEER_ORGS = 'peer0.orgs.example.com';
const PEER_ORGA = 'peer0.orga.example.com';
const ORDERER = 'orderer.example.com';

const SERVICE_BASE = { procurement: PROC, supplier: SUP, audit: AUD, agent: AGENT };
const NODE_SERVICE = {
  procurement: {
    dir: join(SERVICES, 'procurement'), base: PROC, port: 3101,
    args: ['--env-file=.env', 'dist/src/server.js'],
  },
  supplier: {
    dir: join(SERVICES, 'supplier'), base: SUP, port: 3102,
    args: ['--env-file-if-exists=.env', 'dist/src/main.js'],
  },
};

const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });

function exec(file, args, timeout = 120000) {
  return execFileSync(file, args, { encoding: 'utf8', timeout, windowsHide: true }).trim();
}

// docker ps 原样记录（容器名 → 状态）；停/起前后各取一次。
function containerStates() {
  const states = {};
  for (const line of exec('docker', ['ps', '--format', '{{.Names}}\t{{.Status}}']).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [name, status] = line.split('\t');
    states[name] = status ?? '';
  }
  return states;
}

const isContainerUp = (name) => /^Up\b/.test(containerStates()[name] ?? '');

async function healthProbe(base) {
  try {
    const reply = await api(base, 'GET', '/health', null);
    return {
      status: reply.status, code: code(reply),
      mode: reply.json?.data?.mode ?? reply.json?.meta?.mode ?? null,
      dependencies: reply.json?.data?.dependencies ?? null,
    };
  } catch (error) {
    return {
      status: 0, code: `NETWORK_ERROR:${error?.name ?? 'Error'}`,
      mode: null, dependencies: null,
    };
  }
}

async function environmentSnapshot() {
  const health = {};
  for (const [name, base] of Object.entries(SERVICE_BASE)) health[name] = await healthProbe(base);
  return { containers: containerStates(), health };
}

async function waitUntil(predicate, timeoutMs, interval = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(interval);
  }
  return Boolean(await predicate());
}

async function waitForHealth(base, expected, timeoutMs) {
  let last = null;
  const reached = await waitUntil(async () => {
    last = await healthProbe(base);
    return last.status === expected;
  }, timeoutMs);
  return reached ? last : last ?? { status: 0, code: 'NO_PROBE' };
}

// 只按端口定位监听进程，杀该进程树；不影响同机其他服务。
function listeningPid(port) {
  const needle = new RegExp(`:${port}\\s+\\S+\\s+LISTENING\\s+(\\d+)`);
  for (const line of exec('netstat', ['-ano'], 60000).split(/\r?\n/)) {
    const matched = needle.exec(line);
    if (matched) return Number(matched[1]);
  }
  return null;
}

async function stopNodeService(name) {
  const spec = NODE_SERVICE[name];
  const pid = listeningPid(spec.port);
  if (!pid) return { pid: null, note: '端口上没有监听进程' };
  exec('taskkill', ['/PID', String(pid), '/T', '/F']);
  if (!(await waitUntil(() => listeningPid(spec.port) === null, 15000))) {
    throw new Error(`${name} 端口 ${spec.port} 未在 15s 内释放`);
  }
  return { pid };
}

// 用 WMI 建进程：脱离当前 shell 的作业对象，脚本跑完服务仍存活（spawn 的子进程会被作业一起回收）。
function startDetached(cwd, args) {
  const quote = (value) => `'${String(value).replace(/'/g, "''")}'`;
  const commandLine = [process.execPath, ...args].map((item) => `"${item}"`).join(' ');
  const script = [
    '$created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{',
    `CommandLine=${quote(commandLine)}; CurrentDirectory=${quote(cwd)}};`,
    'if ($created.ReturnValue -ne 0) { throw "WMI_CREATE_FAILED:" + $created.ReturnValue }',
    'Write-Output $created.ProcessId',
  ].join(' ');
  const output = exec('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], 60000);
  return Number(output.trim()) || null;
}

async function startNodeService(name) {
  const spec = NODE_SERVICE[name];
  const pid = startDetached(spec.dir, spec.args);
  const health = await waitForHealth(spec.base, 200, 90000);
  if (health.status !== 200) {
    throw new Error(`${name} 重启后 /health=${health.status}${health.code ? `/${health.code}` : ''}`);
  }
  return { pid, health };
}

async function stopContainer(name) {
  exec('docker', ['stop', '-t', '3', name]);
  if (!(await waitUntil(() => !isContainerUp(name), 30000))) {
    throw new Error(`容器 ${name} 未在 30s 内停止`);
  }
  return { container: name };
}

async function startContainer(name) {
  exec('docker', ['start', name]);
  if (!(await waitUntil(() => isContainerUp(name), 90000))) {
    throw new Error(`容器 ${name} 未在 90s 内变为 Up`);
  }
  return { container: name };
}

// 恢复判定：进程/容器起来不算数，必须 /health 200 且相关容器 Up 才允许继续。
function serviceGate(name) {
  return async () => {
    const spec = NODE_SERVICE[name];
    const health = await waitForHealth(spec.base, 200, 30000);
    if (health.status !== 200) throw new Error(`${name} /health=${health.status}`);
    return { health };
  };
}

// peer 容器重启后 gossip 成员视图需要重新收敛：这段时间双背书写会报
// “failed to find any endorsing peers for org(s): OrgSMSP”，与业务无关，故恢复判定里等它收敛。
const PEER_SETTLE_MS = 25000;

function peerGate(container, serviceName, timeoutMs = 60000) {
  return async () => {
    if (!isContainerUp(container)) throw new Error(`容器 ${container} 未 Up`);
    const settleBegan = Date.now();
    await sleep(PEER_SETTLE_MS);
    const health = await waitForHealth(NODE_SERVICE[serviceName].base, 200, timeoutMs);
    if (health.status !== 200) throw new Error(`${serviceName} /health=${health.status}`);
    return {
      container: { name: container, status: containerStates()[container] ?? null },
      settleMs: Date.now() - settleBegan, health,
    };
  };
}

// orderer 重启后客户端要重建连接、排序服务要追平账本；这段收敛等待只算在恢复闸门里，不计入停机时长。
const ORDERER_SETTLE_MS = 25000;

function ordererGate(timeoutMs = 60000) {
  return async () => {
    if (!isContainerUp(ORDERER)) throw new Error(`容器 ${ORDERER} 未 Up`);
    const settleBegan = Date.now();
    await sleep(ORDERER_SETTLE_MS);
    const health = await waitForHealth(NODE_SERVICE.procurement.base, 200, timeoutMs);
    if (health.status !== 200) throw new Error(`procurement /health=${health.status}`);
    const supplierHealth = await waitForHealth(NODE_SERVICE.supplier.base, 200, timeoutMs);
    if (supplierHealth.status !== 200) throw new Error(`supplier /health=${supplierHealth.status}`);
    return {
      container: { name: ORDERER, status: containerStates()[ORDERER] ?? null },
      settleMs: Date.now() - settleBegan, health, supplierHealth,
    };
  };
}

// orderer 停机时长按“停到位 → 发起启动”计（不含启动与收敛等待），并写入 operations 留痕。
const ORDERER_DOWN_LIMIT_MS = 20000;

function ordererDownWindow(r, label) {
  const starts = r.operations.filter((item) => item.action === 'start' && item.target === ORDERER);
  const stops = r.operations.filter((item) => item.action === 'stop' && item.target === ORDERER);
  const start = starts[starts.length - 1];
  const stop = stops[stops.length - 1];
  if (!start || !stop) return { downMs: null, ok: false, label };
  const downMs = Date.parse(start.at) - (Date.parse(stop.at) + (stop.ms ?? 0));
  const record = {
    at: new Date().toISOString(), action: 'orderer-down-window', label, target: ORDERER,
    stopAt: stop.at, stopMs: stop.ms ?? null, startAt: start.at,
    downMs, limitMs: ORDERER_DOWN_LIMIT_MS, ok: downMs >= 0 && downMs <= ORDERER_DOWN_LIMIT_MS,
  };
  r.operations.push(record);
  return record;
}

// 停/起统一入口：before/during/after 各记一次 docker ps + 四服务 /health；
// 恢复失败一律 fatal（终止整批），不继续下一组。
async function withOutage(r, spec, action) {
  const began = Date.now();
  const outage = {
    label: spec.label, target: spec.target,
    startedAt: new Date().toISOString(), stop: null, start: null,
    during: null, after: null, recovered: false, outageMs: null,
  };
  const before = await environmentSnapshot();
  r.operations.push({ at: outage.startedAt, action: 'snapshot', label: `${spec.label}:before`, ...before });

  let failure = null;
  let value;
  try {
    const stopAt = new Date().toISOString();
    const stopBegan = Date.now();
    try {
      const detail = await spec.stop();
      outage.stop = { at: stopAt, ms: Date.now() - stopBegan, ok: true, detail };
    } catch (error) {
      outage.stop = { at: stopAt, ms: Date.now() - stopBegan, ok: false, error: String(error?.message ?? error) };
      r.operations.push({ at: stopAt, action: 'stop', target: spec.target, ...outage.stop });
      const fatal = new Error(`停止 ${spec.target} 失败：${outage.stop.error}`);
      fatal.fatal = true;
      throw fatal;
    }
    r.operations.push({ at: stopAt, action: 'stop', target: spec.target, ...outage.stop });

    outage.during = await environmentSnapshot();
    r.operations.push({ at: new Date().toISOString(), action: 'snapshot', label: `${spec.label}:during`, ...outage.during });

    value = await action();
  } catch (error) {
    failure = error;
  } finally {
    const startAt = new Date().toISOString();
    const startBegan = Date.now();
    try {
      const detail = await spec.start();
      const gate = await spec.gate();
      outage.start = { at: startAt, ms: Date.now() - startBegan, ok: true, detail, gate };
    } catch (error) {
      outage.start = { at: startAt, ms: Date.now() - startBegan, ok: false, error: String(error?.message ?? error) };
    }
    r.operations.push({ at: startAt, action: 'start', target: spec.target, ...outage.start });

    outage.after = await environmentSnapshot();
    r.operations.push({ at: new Date().toISOString(), action: 'snapshot', label: `${spec.label}:after`, ...outage.after });
    outage.recovered = outage.start.ok === true;
    outage.outageMs = Date.now() - began;
    r.operations.push({
      at: new Date().toISOString(), action: 'outage-summary', label: spec.label, target: spec.target,
      recovered: outage.recovered, outageMs: outage.outageMs, stop: outage.stop, start: outage.start,
    });
  }

  if (!outage.recovered) {
    const error = new Error(`停起后恢复失败：${outage.target}（${outage.start?.error ?? '未验证'}）`);
    error.detail = brief(outage, 600);
    error.fatal = true;
    throw error;
  }
  if (failure) throw failure;
  return value;
}

// 目标可能正好停着，网络失败按 status=0 留痕，不能当成业务拒绝。
async function tryCall(r, key, base, method, path, token, body) {
  try {
    return await r.call(key, base, method, path, token, body);
  } catch (error) {
    const reply = { status: 0, json: { error: { code: `NETWORK_ERROR:${error?.name ?? 'Error'}` } } };
    r.calls[key] = reply;
    r.requests[key] = { method, url: base + path, body: body ?? null };
    return reply;
  }
}

// 先挂好成功/失败两个分支：停机期间连接被断的 rejection 必须当场接住，不能变成未处理异常。
function inFlightReply(base, method, path, token, body) {
  return api(base, method, path, token, body).then(
    (reply) => ({ reply }),
    (error) => ({ reply: { status: 0, json: { error: { code: `NETWORK_ERROR:${error?.name ?? 'Error'}` } } } }),
  );
}

function recordSettled(r, key, settled, request) {
  r.calls[key] = settled.reply;
  if (request) r.requests[key] = request;
  return settled.reply;
}

// 依赖刚恢复时仍可能回 503（服务自己标 retryable），用同一输入有限次重试并逐次留证。
async function retryWrite(r, key, call, { attempts = 3, gapMs = 6000 } = {}) {
  const rows = [];
  let reply = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    reply = await call(`${key}${attempt}`);
    rows.push({ attempt, status: reply.status, code: code(reply) });
    if (reply.status !== 503) break;
    if (attempt < attempts) await sleep(gapMs);
  }
  return { reply, rows };
}

// 供应商本地库只读统计：证明接单只有一行。读不到就返回 error，由接口回读兜底。
async function supplierReceiptRows(orderId) {
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const configured = parseEnv('supplier').get('DATABASE_PATH') ?? './data/supplier-real.sqlite';
    const file = resolve(SERVICES, 'supplier', configured);
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const one = (sql) => Number(db.prepare(sql).get(orderId)?.n ?? 0);
      return {
        file,
        confirmations: one('SELECT count(*) AS n FROM confirmations WHERE order_id=?'),
        business: one('SELECT count(*) AS n FROM supplier_business WHERE order_id=?'),
        operations: one("SELECT count(*) AS n FROM operations WHERE resourceType='Order' AND resourceId=?"),
      };
    } finally {
      db.close();
    }
  } catch (error) {
    return { error: `READ_ONLY_FAILED:${error?.name ?? 'Error'}` };
  }
}

const confirmOrder = (r, orderId, key) =>
  r.call(key, SUP, 'POST', `/api/v1/orders/${orderId}/confirm`, r.actors.supplier, {});

// CP-RECOV-001：消费 VALID 后采购进程退出，重启后用原 requestId 取回同一执行，不换号、不重发证（3 轮）。
async function caseRecov001(r) {
  const flow = await createOrder(r);
  r.check('消费后订单为 PendingSupplier',
    flow.consumeReply.json?.data?.order?.status === 'PendingSupplier',
    `orderStatus=${flow.consumeReply.json?.data?.order?.status}`);

  const during = await withOutage(r, {
    label: 'procurement-exit-after-consume', target: `procurement :${NODE_SERVICE.procurement.port}（kill 监听进程）`,
    stop: () => stopNodeService('procurement'),
    start: () => startNodeService('procurement'),
    gate: serviceGate('procurement'),
  }, async () => {
    const procurementDown = await healthProbe(PROC);
    r.check('停机期间采购 /health 不再 200', procurementDown.status !== 200,
      `status=${procurementDown.status} code=${procurementDown.code}`);

    const audit = await tryCall(r, 'auditDuringProcurementOutage', AUD, 'GET',
      `/api/v1/audit/orders/${flow.orderId}`, r.actors.auditor);
    r.check('停机期间审计仍可查该订单（200）', audit.status === 200,
      `status=${audit.status} code=${code(audit)}`);
    r.check('停机期间审计看到的订单状态仍在（PendingSupplier）',
      audit.json?.data?.order?.status === 'PendingSupplier',
      `orderStatus=${audit.json?.data?.order?.status}`);

    const supplierOrder = await tryCall(r, 'supplierOrderDuringProcurementOutage', SUP, 'GET',
      `/api/v1/orders/${flow.orderId}`, r.actors.supplier);
    r.check('停机期间供应商仍可读该订单（200）', supplierOrder.status === 200,
      `status=${supplierOrder.status} code=${code(supplierOrder)}`);

    const procurementRead = await tryCall(r, 'procurementReadDuringOutage', PROC, 'GET',
      `/api/v1/executions/by-request/${flow.requestId}`, r.actors.agent);
    return {
      auditOrderStatus: audit.json?.data?.order?.status ?? null,
      auditStatus: audit.status,
      supplierOrderStatus: supplierOrder.status,
      procurementReadStatus: procurementRead.status,
      procurementReadCode: code(procurementRead),
    };
  });

  const byRequest = await r.call('byRequestAfterRestart', PROC, 'GET',
    `/api/v1/executions/by-request/${flow.requestId}`, r.actors.agent);
  r.check('重启后 by-request 200 且返回原 executionId/orderId',
    byRequest.status === 200
      && byRequest.json?.data?.execution?.executionId === flow.executionId
      && byRequest.json?.data?.order?.orderId === flow.orderId,
    `status=${byRequest.status} executionId=${byRequest.json?.data?.execution?.executionId} orderId=${byRequest.json?.data?.order?.orderId}`);

  const retry = await r.call('consumeRetryAfterRestart', PROC, 'POST', '/api/v1/executions', r.actors.agent,
    consumeBody({ requestId: flow.requestId, permitId: flow.permitId, snapshot: flow.snapshot }));
  r.check('原 requestId 重试 200 且 replayed=true',
    retry.status === 200 && retry.json?.replayed === true,
    `status=${retry.status} replayed=${retry.json?.replayed} code=${code(retry)}`);
  r.check('重试仍是原 executionId/orderId（不换号、不产生第二订单）',
    retry.json?.data?.execution?.executionId === flow.executionId
      && retry.json?.data?.order?.orderId === flow.orderId,
    `executionId=${retry.json?.data?.execution?.executionId} orderId=${retry.json?.data?.order?.orderId}`);
  r.check('重试没有提交新交易（originalTxId 为原消费交易）',
    retry.json?.originalTxId === flow.consumeTxId,
    `originalTxId=${retry.json?.originalTxId} consumeTxId=${flow.consumeTxId}`);

  const permit = await r.call('permitAfterRestart', PROC, 'GET', `/api/v1/permits/${flow.permitId}`, r.actors.supervisor);
  r.check('凭证未被重发/重置（仍 Consumed）', permit.json?.data?.status === 'Consumed',
    `status=${permit.json?.data?.status}`);

  const confirm = await confirmOrder(r, flow.orderId, 'supplierConfirmAfterRestart');
  r.check('重启后供应商确认 200/VALID',
    confirm.status === 200 && confirm.json?.transaction?.validationCode === 'VALID',
    `status=${confirm.status} code=${code(confirm)} tx=${brief(confirm.json?.transaction ?? null)}`);

  const order = await r.call('orderAfterConfirm', PROC, 'GET', `/api/v1/orders/${flow.orderId}`, r.actors.supervisor);
  r.check('订单最终 Confirmed', order.json?.data?.status === 'Confirmed', `status=${order.json?.data?.status}`);

  const grant = await r.call('grantAfterRecovery', PROC, 'GET', `/api/v1/grants/${flow.grantId}`, r.actors.supervisor);
  r.check('预算仍为 190000（只有一单占用）', grant.json?.data?.budgetUsed === 190000,
    `budgetUsed=${grant.json?.data?.budgetUsed}`);

  return {
    businessIds: {
      taskId: flow.taskId, grantId: flow.grantId, planId: flow.planId, approvalId: flow.approvalId,
      permitId: flow.permitId, requestId: flow.requestId,
      executionId: flow.executionId, orderId: flow.orderId,
    },
    txIds: {
      approve: flow.approveTxId, issuePermit: flow.permitTxId,
      consume: flow.consumeTxId, confirm: confirm.json?.transaction?.txId,
    },
    commit: { status: 'VALID', local: false, txId: flow.consumeTxId },
    budgetUsed: 190000, orderCount: 1, supplierBusinessCount: 1,
    services: SERVICES_REAL,
    reason: `消费 VALID 后停采购 ${during && 'procurement'}：停机期间审计仍读到订单 ${during?.auditOrderStatus}；重启后 by-request 与原 requestId 重试都返回原 executionId/orderId，replayed=true 且 originalTxId 等于原消费交易，凭证仍 Consumed，最终订单 Confirmed、budgetUsed=190000`,
    notes: '停机只杀 3101 监听进程（供应商/审计未动）；重启按同一条启动命令（node --env-file=.env dist/src/server.js）拉起，等 /health 200 才继续。',
  };
}

// CP-RECOV-002：供应商确认中断后重启，同 orderId 重试仍是同一 txId/同一确认，本地接单只有一行（3 轮）。
async function caseRecov002(r) {
  const flow = await createOrder(r);

  // 发起确认后 ~300ms 内停供应商，模拟客户端未拿到响应。
  const inFlight = inFlightReply(SUP, 'POST', `/api/v1/orders/${flow.orderId}/confirm`, r.actors.supplier, {});
  await sleep(300);

  const during = await withOutage(r, {
    label: 'supplier-killed-during-confirm', target: `supplier :${NODE_SERVICE.supplier.port}（kill 监听进程）`,
    stop: () => stopNodeService('supplier'),
    start: () => startNodeService('supplier'),
    gate: serviceGate('supplier'),
  }, async () => {
    const audit = await tryCall(r, 'auditDuringSupplierOutage', AUD, 'GET',
      `/api/v1/audit/orders/${flow.orderId}`, r.actors.auditor);
    r.check('停机期间审计仍可查该订单（200）', audit.status === 200,
      `status=${audit.status} code=${code(audit)}`);
    return {
      auditStatus: audit.status,
      auditOrderStatus: audit.json?.data?.order?.status ?? null,
      auditConfirmation: audit.json?.data?.order?.supplierConfirmation?.confirmationId ?? null,
    };
  });

  const interrupted = recordSettled(r, 'confirmInterrupted',
    await inFlight, { method: 'POST', url: `${SUP}/api/v1/orders/${flow.orderId}/confirm`, body: {} });
  r.operations.push({
    at: new Date().toISOString(), action: 'inflight-result', label: 'confirm-interrupted',
    status: interrupted.status, code: code(interrupted),
    txId: interrupted.json?.transaction?.txId ?? null,
    replayed: interrupted.json?.replayed ?? null,
  });

  // 启动时的 pending 操作对账是异步的，先给一小段时间再读订单（读订单本身也会补齐本地接单）。
  await sleep(1500);
  const orderAfter = await r.call('supplierOrderAfterRestart', SUP, 'GET',
    `/api/v1/orders/${flow.orderId}`, r.actors.supplier);
  r.check('重启后供应商仍可读该订单（200）', orderAfter.status === 200,
    `status=${orderAfter.status} code=${code(orderAfter)}`);
  const orderState = orderAfter.json?.data?.order ?? null;
  const confirmation = orderState?.supplierConfirmation ?? null;
  const firstTxId = interrupted.json?.transaction?.txId ?? confirmation?.confirmTxId ?? null;
  const firstConfirmationId = confirmation?.confirmationId ?? null;

  let retry = await confirmOrder(r, flow.orderId, 'confirmRetry');
  if (retry.status === 202) {
    // 202 表示本地仍有未定案操作；按文档做法先读订单再重试，最多再等一次。
    await sleep(2000);
    retry = await confirmOrder(r, flow.orderId, 'confirmRetryAfterReconcile');
  }
  r.check('同 orderId 重试确认 200（未被 202 卡死）', retry.status === 200,
    `status=${retry.status} code=${code(retry)} body=${brief(retry.json, 300)}`);

  const retriedOrder = retry.json?.data ?? null;
  const retriedConfirmationId = retriedOrder?.supplierConfirmation?.confirmationId ?? null;
  const retriedTxId = retry.json?.originalTxId ?? retriedOrder?.supplierConfirmation?.confirmTxId ?? retry.json?.transaction?.txId ?? null;
  r.check('重试后订单为 Confirmed', retriedOrder?.status === 'Confirmed',
    `status=${retriedOrder?.status}`);
  r.check('重试命中的是同一 txId（未产生第二笔确认）',
    Boolean(firstTxId) && retriedTxId === firstTxId,
    `firstTxId=${firstTxId} retriedTxId=${retriedTxId}`);
  r.check('confirmationId 与首次一致',
    Boolean(retriedConfirmationId)
      && (firstConfirmationId === null || retriedConfirmationId === firstConfirmationId),
    `first=${firstConfirmationId} retried=${retriedConfirmationId}`);

  const rows = await supplierReceiptRows(flow.orderId);
  if (rows.error) {
    r.check('本地接单行数经接口回读为 1（只读查库不可用）',
      retriedOrder?.supplierConfirmation !== null && retriedOrder?.status === 'Confirmed',
      `sqlite=${rows.error}`);
  } else {
    r.check('供应商本地接单行数为 1', rows.confirmations === 1 && rows.business === 1,
      `confirmations=${rows.confirmations} business=${rows.business} operations=${rows.operations}`);
  }

  return {
    businessIds: {
      taskId: flow.taskId, grantId: flow.grantId, planId: flow.planId, approvalId: flow.approvalId,
      permitId: flow.permitId, requestId: flow.requestId,
      executionId: flow.executionId, orderId: flow.orderId,
      ...(retriedConfirmationId ? { confirmationId: retriedConfirmationId } : {}),
    },
    txIds: {
      approve: flow.approveTxId, issuePermit: flow.permitTxId,
      consume: flow.consumeTxId, confirm: retriedTxId ?? undefined,
    },
    commit: { status: 'VALID', local: false, txId: flow.consumeTxId },
    budgetUsed: 190000, orderCount: 1, supplierBusinessCount: 1,
    services: SERVICES_REAL,
    reason: `发起确认后 300ms 内停供应商（中断回包 ${interrupted.status}${code(interrupted) ? `/${code(interrupted)}` : ''}），停机期间审计仍读到订单 ${during?.auditOrderStatus}；重启后同 orderId 重试 200/replayed=true，txId 仍为 ${String(retriedTxId).slice(0, 8)}…，本地接单 ${rows.error ? '行数由接口回读' : `行数=${rows.confirmations}`}，未出现第二笔确认`,
    notes: rows.error
      ? `只读查库不可用（${rows.error}），接单唯一性以接口回读 order.supplierConfirmation + replayed=true 证明。`
      : `只读打开 ${rows.file}（readOnly）统计 confirmations/supplier_business 各 1 行。`,
  };
}

// CP-OFFLINE-001：OrgP peer 离线时其他组织仍可读、采购写操作不落账（3 轮）。
async function caseOffline001(r) {
  const flow = await createOrder(r);
  const confirm = await confirmOrder(r, flow.orderId, 'supplierConfirmBeforeOffline');
  r.check('离线前订单已确认（200/VALID）',
    confirm.status === 200 && confirm.json?.transaction?.validationCode === 'VALID',
    `status=${confirm.status} code=${code(confirm)}`);

  // 离线期间要试的写入，其 Task 必须先在本地建好（Task 是本地输入，不写链）。
  const downTaskId = `${r.prefix}_tdown`;
  const downGrantId = `${r.prefix}_gdown`;
  const upTaskId = `${r.prefix}_tup`;
  const upGrantId = `${r.prefix}_gup`;
  for (const [taskId, grantId] of [[downTaskId, downGrantId], [upTaskId, upGrantId]]) {
    const taskReply = await r.call(`taskCreate_${grantId}`, PROC, 'POST', '/api/v1/tasks', r.actors.supervisor,
      { ...taskBody(r), taskId, grantId });
    r.check(`离线前建立本地 Task ${grantId} 200`, taskReply.status === 200,
      `status=${taskReply.status} code=${code(taskReply)}`);
  }

  const during = await withOutage(r, {
    label: 'peer-orgp-offline', target: PEER_ORGP,
    stop: () => stopContainer(PEER_ORGP),
    start: () => startContainer(PEER_ORGP),
    gate: peerGate(PEER_ORGP, 'procurement'),
  }, async () => {
    const supplierOrder = await tryCall(r, 'supplierOrderDuringOrgPOffline', SUP, 'GET',
      `/api/v1/orders/${flow.orderId}`, r.actors.supplier);
    r.check('供应商仍可经 OrgS 读到该订单（200）', supplierOrder.status === 200,
      `status=${supplierOrder.status} code=${code(supplierOrder)}`);

    const audit = await tryCall(r, 'auditOrderDuringOrgPOffline', AUD, 'GET',
      `/api/v1/audit/orders/${flow.orderId}`, r.actors.auditor);
    r.check('审计仍可经 OrgA 读到订单历史（200）', audit.status === 200,
      `status=${audit.status} code=${code(audit)}`);
    r.check('审计返回了订单历史条目',
      Array.isArray(audit.json?.data?.history) && audit.json.data.history.length > 0,
      `history=${brief(audit.json?.data?.history ?? null, 300)}`);

    const write = await tryCall(r, 'grantCreateDuringOrgPOffline', PROC, 'POST', '/api/v1/grants',
      r.actors.supervisor,
      { ...grantBody(r), grantId: downGrantId, taskId: downTaskId });
    r.check('OrgP 离线时采购写操作未成功（非 200）', write.status !== 200,
      `status=${write.status} code=${code(write)}`);
    r.check('离线期间的写操作没有返回 VALID 交易',
      write.json?.transaction?.validationCode !== 'VALID' && !write.json?.transaction?.txId,
      `transaction=${brief(write.json?.transaction ?? null)}`);
    r.check('离线期间的写操作没有返回业务对象',
      write.json?.data?.grantId === undefined,
      `data=${brief(write.json?.data ?? null, 200)}`);

    const procurementHealth = await healthProbe(PROC);
    r.check('OrgP 离线时采购 /health 不再 200', procurementHealth.status !== 200,
      `status=${procurementHealth.status} code=${procurementHealth.code}`);

    return {
      supplierOrderStatus: supplierOrder.status,
      auditStatus: audit.status,
      writeStatus: write.status, writeCode: code(write),
      procurementHealth: procurementHealth.status,
    };
  });

  const landed = await r.call('grantAfterOrgPBack', PROC, 'GET', `/api/v1/grants/${downGrantId}`, r.actors.supervisor);
  r.check('离线期间的写入未落账（GET 404）', landed.status === 404,
    `status=${landed.status} code=${code(landed)}`);

  const writeAfter = await retryWrite(r, 'grantCreateAfterRecovery', (key) =>
    r.call(key, PROC, 'POST', '/api/v1/grants', r.actors.supervisor,
      { ...grantBody(r), grantId: upGrantId, taskId: upTaskId }));
  r.check('OrgP 恢复后写操作 200/VALID',
    writeAfter.reply.status === 200 && writeAfter.reply.json?.transaction?.validationCode === 'VALID',
    `attempts=${brief(writeAfter.rows, 200)} status=${writeAfter.reply.status} code=${code(writeAfter.reply)} tx=${brief(writeAfter.reply.json?.transaction ?? null)}`);

  return {
    businessIds: {
      taskId: flow.taskId, grantId: flow.grantId, planId: flow.planId, approvalId: flow.approvalId,
      permitId: flow.permitId, requestId: flow.requestId,
      executionId: flow.executionId, orderId: flow.orderId,
    },
    txIds: {
      approve: flow.approveTxId, issuePermit: flow.permitTxId,
      consume: flow.consumeTxId,
      grantAfterRecovery: writeAfter.reply.json?.transaction?.txId,
    },
    commit: { status: 'VALID', local: false, txId: flow.consumeTxId },
    budgetUsed: 190000, orderCount: 1, supplierBusinessCount: 1,
    services: SERVICES_REAL,
    reason: `停 ${PEER_ORGP}：供应商经 OrgS 读订单 ${during?.supplierOrderStatus}、审计经 OrgA 读历史 ${during?.auditStatus}；采购写操作 ${during?.writeStatus}${during?.writeCode ? `/${during.writeCode}` : ''} 未成功且无 VALID 交易，恢复后该 grant GET 404（未落账），复跑写操作 200/VALID`,
    notes: '本地篡改部分（改采购本地库把未确认订单显示为已确认）需要写服务数据库，超出本批授权范围，未实施，故未覆盖；离线期间只做了只读核对与一次注定失败的写操作。',
    notApplicable: ['本地篡改：需修改采购服务 sqlite 才能伪造“已确认”，未在停 peer 场景中实施'],
  };
}

// CP-QUORUM-001：背书组织 OrgS 离线时双背书写操作必须失败且不留半成品，恢复后写操作可用（3 轮）。
async function caseQuorum001(r) {
  const base = await setupTaskGrant(r, '');
  const planId = `${r.prefix}_plan_q`;
  const approvalId = `${r.prefix}_approval_q`;
  await submitPlan(r, planId, base.snapshot, {}, 'planCreate_q');
  await approve(r, approvalId, planId, 'approve_q');

  // 另备一条完整授权链（凭证 Active），用于“离线期间撤销”。
  const other = await setupTaskGrant(r, '_r');
  const otherAuth = await authorisePlanPermit(r, '_r', other.snapshot);

  const during = await withOutage(r, {
    label: 'peer-orgs-offline', target: PEER_ORGS,
    stop: () => stopContainer(PEER_ORGS),
    start: () => startContainer(PEER_ORGS),
    gate: peerGate(PEER_ORGS, 'supplier'),
  }, async () => {
    const issue = await tryCall(r, 'permitIssueDuringOrgSOffline', PROC, 'POST',
      `/api/v1/approvals/${approvalId}/permit`, r.actors.supervisor, {});
    r.check('OrgS 离线时发证未成功（非 200）', issue.status !== 200,
      `status=${issue.status} code=${code(issue)}`);
    r.check('OrgS 离线时发证没有返回 permitId/ VALID',
      issue.json?.data?.permitId === undefined && issue.json?.transaction?.validationCode !== 'VALID',
      `data=${brief(issue.json?.data ?? null, 200)} transaction=${brief(issue.json?.transaction ?? null)}`);

    const halfPermit = await tryCall(r, 'approvalPermitDuringOrgSOffline', PROC, 'GET',
      `/api/v1/approvals/${approvalId}/permit`, r.actors.supervisor);
    r.check('没有产生半成品凭证（GET approvals/:id/permit 404）', halfPermit.status === 404,
      `status=${halfPermit.status} code=${code(halfPermit)} data=${brief(halfPermit.json?.data ?? null, 200)}`);

    const revoke = await tryCall(r, 'permitRevokeDuringOrgSOffline', PROC, 'POST',
      `/api/v1/permits/${otherAuth.permitId}/revoke`, r.actors.supervisor, {});
    r.check('OrgS 离线时撤销未成功（非 200）', revoke.status !== 200,
      `status=${revoke.status} code=${code(revoke)}`);
    r.check('离线期间的撤销没有返回 VALID 交易',
      revoke.json?.transaction?.validationCode !== 'VALID',
      `transaction=${brief(revoke.json?.transaction ?? null)}`);

    const permitState = await tryCall(r, 'permitDuringOrgSOffline', PROC, 'GET',
      `/api/v1/permits/${otherAuth.permitId}`, r.actors.supervisor);
    r.check('离线期间凭证仍为 Active（未显示已撤销）', permitState.json?.data?.status === 'Active',
      `status=${permitState.json?.data?.status ?? null} http=${permitState.status}`);

    return {
      issueStatus: issue.status, issueCode: code(issue),
      halfPermitStatus: halfPermit.status,
      revokeStatus: revoke.status, revokeCode: code(revoke),
      permitStatusDuring: permitState.json?.data?.status ?? null,
    };
  });

  const permitAfter = await r.call('permitAfterOrgSBack', PROC, 'GET',
    `/api/v1/permits/${otherAuth.permitId}`, r.actors.supervisor);
  r.check('OrgS 恢复后凭证仍未撤销（Active）', permitAfter.json?.data?.status === 'Active',
    `status=${permitAfter.json?.data?.status}`);

  const halfPermitAfter = await r.call('permitAfterOrgSBackApproval', PROC, 'GET',
    `/api/v1/approvals/${approvalId}/permit`, r.actors.supervisor);
  r.check('恢复后仍无半成品凭证（404）', halfPermitAfter.status === 404,
    `status=${halfPermitAfter.status} code=${code(halfPermitAfter)}`);

  const revokeAfter = await retryWrite(r, 'permitRevokeAfterOrgSBack', (key) =>
    r.call(key, PROC, 'POST', `/api/v1/permits/${otherAuth.permitId}/revoke`, r.actors.supervisor, {}));
  r.check('OrgS 恢复后写操作 200/VALID（撤销成功）',
    revokeAfter.reply.status === 200 && revokeAfter.reply.json?.transaction?.validationCode === 'VALID',
    `attempts=${brief(revokeAfter.rows, 200)} status=${revokeAfter.reply.status} code=${code(revokeAfter.reply)} tx=${brief(revokeAfter.reply.json?.transaction ?? null)}`);

  const revoked = await r.call('permitAfterRevoke', PROC, 'GET', `/api/v1/permits/${otherAuth.permitId}`, r.actors.supervisor);
  r.check('恢复后撤销生效（状态 Revoked）', revoked.json?.data?.status === 'Revoked',
    `status=${revoked.json?.data?.status}`);

  r.ids.taskId = base.taskId;
  r.ids.grantId = base.grantId;
  r.ids.permitId = otherAuth.permitId;

  return {
    businessIds: {
      taskId: base.taskId, grantId: base.grantId, planId, approvalId,
      permitId: otherAuth.permitId,
    },
    txIds: {
      approve: base.approveTxId, issuePermit: otherAuth.permitTxId,
      revokePermit: revokeAfter.reply.json?.transaction?.txId,
    },
    commit: { status: 'VALID', local: false, txId: revokeAfter.reply.json?.transaction?.txId },
    budgetUsed: 0, orderCount: 0, supplierBusinessCount: 0,
    services: SERVICES_REAL,
    reason: `停 ${PEER_ORGS}（链码要求 OrgP+OrgS 双背书）：发证 ${during?.issueStatus}${during?.issueCode ? `/${during.issueCode}` : ''}、撤销 ${during?.revokeStatus}${during?.revokeCode ? `/${during.revokeCode}` : ''} 均未成功且无 VALID；离线期与恢复后均无半成品凭证（404），凭证仍 Active；恢复后撤销 200/VALID`,
    notes: '停机只停 peer 容器（dev 容器与 orderer 未动）；恢复判定要求容器 Up 且供应商 /health 200（其依赖 OrgS evaluate）。',
  };
}

// CP-API-004：审批提交时 orderer 停机 → 202 COMMIT_TIMEOUT，Plan 不提前 Approved、不暴露未确认 ID；
// 恢复后原 operationId 可查，定案后才允许 Approved（3 轮）。
async function caseApi004(r) {
  const base = await setupTaskGrant(r, '');
  const planId = `${r.prefix}_plan`;
  const approvalId = `${r.prefix}_approval`;
  r.ids.approvalId = approvalId;
  await submitPlan(r, planId, base.snapshot);

  const during = await withOutage(r, {
    label: 'orderer-down-before-approve', target: ORDERER,
    stop: () => stopContainer(ORDERER),
    start: () => startContainer(ORDERER),
    gate: ordererGate(),
  }, async () => {
    const began = Date.now();
    const approval = await tryCall(r, 'approveDuringOrdererOutage', PROC, 'POST',
      '/api/v1/approvals', r.actors.supervisor, { approvalId, planId });
    const approvalMs = Date.now() - began;
    const plan = await tryCall(r, 'planDuringOrdererOutage', PROC, 'GET',
      `/api/v1/plans/${planId}`, r.actors.supervisor);
    const approvalRead = await tryCall(r, 'approvalReadDuringOrdererOutage', PROC, 'GET',
      `/api/v1/approvals/${approvalId}`, r.actors.supervisor);
    return {
      approval: {
        status: approval.status, code: code(approval), ms: approvalMs,
        transaction: approval.json?.transaction ?? null,
        operationId: approval.json?.recovery?.operationId ?? approval.json?.operationId ?? null,
        data: approval.json?.data ?? null,
      },
      plan: {
        status: plan.status, code: code(plan),
        objectStatus: plan.json?.data?.status ?? null,
        permitId: plan.json?.data?.permitId ?? null,
        operationId: plan.json?.data?.operationId ?? null,
      },
      approvalRead: {
        status: approvalRead.status, code: code(approvalRead),
        objectStatus: approvalRead.json?.data?.status ?? null,
        permitId: approvalRead.json?.data?.permitId ?? null,
      },
    };
  });

  const down = ordererDownWindow(r, 'orderer-down-before-approve');
  r.check('orderer 单次停机 ≤20 秒', down.ok === true, `downMs=${down.downMs} limitMs=${ORDERER_DOWN_LIMIT_MS}`);
  r.check('停机期间 POST /approvals 未返回 200', during.approval.status !== 200,
    `status=${during.approval.status} code=${during.approval.code} ms=${during.approval.ms}`);
  r.record('POST /approvals 返回 202 COMMIT_TIMEOUT', during.approval.status === 202 && during.approval.code === 'COMMIT_TIMEOUT',
    `status=${during.approval.status} code=${during.approval.code} ms=${during.approval.ms}`);
  r.check('审批响应未声明 VALID、未返回审批报文',
    during.approval.transaction?.validationCode !== 'VALID' && during.approval.data === null,
    `transaction=${brief(during.approval.transaction, 200)} data=${brief(during.approval.data, 200)}`);
  r.check('停机期间 plan 仍 PendingApproval（未提前 Approved）', during.plan.objectStatus === 'PendingApproval',
    `http=${during.plan.status} status=${during.plan.objectStatus} code=${during.plan.code}`);
  r.check('停机期间 plan 未暴露未确认 permitId', (during.plan.permitId ?? null) === null,
    `permitId=${during.plan.permitId ?? null}`);
  r.check('停机期间审批回读未暴露未确认 permitId',
    (during.approvalRead.permitId ?? null) === null,
    `http=${during.approvalRead.status} code=${during.approvalRead.code} permitId=${during.approvalRead.permitId ?? null}`);

  const operationId = during.approval.operationId;
  r.check('202 给出 recovery.operationId', typeof operationId === 'string' && operationId.length > 0,
    `operationId=${operationId}`);
  r.ids.operationId = operationId;

  const polled = await pollOperation(r, operationId, { token: r.actors.supervisor, keyPrefix: 'operationPoll_' });
  r.check('恢复后按原 operationId 可查（200 且 ID 相同）',
    polled.reply.status === 200 && polled.data?.operationId === operationId,
    `http=${polled.reply.status} code=${code(polled.reply)} operationId=${polled.data?.operationId ?? null}`);
  r.check('Operation 归属为审批动作与审批键',
    polled.data?.resourceType === 'Approval'
      && (polled.data?.resourceId === undefined || polled.data?.resourceId === approvalId),
    `resourceType=${polled.data?.resourceType ?? null} resourceId=${polled.data?.resourceId ?? null}`);

  const finalStatus = polled.data?.status ?? null;
  const planAfter = await r.call('planAfterOrdererRecovery', PROC, 'GET', `/api/v1/plans/${planId}`, r.actors.supervisor);
  const approvedAfter = planAfter.json?.data?.status === 'Approved';
  if (finalStatus === 'VALID') {
    r.check('Operation VALID 后 plan 才变 Approved', approvedAfter,
      `plan=${planAfter.json?.data?.status ?? null} operation=${finalStatus}`);
  } else {
    r.check('Operation 未定案时 plan 未变 Approved', !approvedAfter,
      `plan=${planAfter.json?.data?.status ?? null} operation=${finalStatus}`);
  }
  r.record('Operation 在 30s 内定案（VALID/INVALID）', polled.settled,
    `实际=${finalStatus} rows=${brief(polled.rows, 500)}`);

  if (!polled.settled) {
    r.finalCommit = { status: 'UNKNOWN', local: false, ...(polled.data?.txId ? { txId: polled.data.txId } : {}) };
    if (polled.data?.txId) r.txIds.approve = polled.data.txId;
    throw new Error(`审批结果未定案：${operationId} 在 30s 内仍为 ${finalStatus}，plan 仍 ${planAfter.json?.data?.status ?? null}`);
  }

  return {
    businessIds: { taskId: base.taskId, grantId: base.grantId, planId, approvalId, operationId },
    txIds: polled.data?.txId ? { approve: polled.data.txId } : {},
    commit: finalStatus === 'VALID'
      ? { status: 'VALID', local: false, txId: polled.data.txId }
      : { status: 'INVALID', local: false, txId: polled.data.txId, validationCode: polled.data?.validationCode },
    budgetUsed: 0, orderCount: 0, supplierBusinessCount: 0,
    services: SERVICES_REAL,
    reason: `停 ${ORDERER}（停机 ${down.downMs}ms）后 POST /approvals 得 ${during.approval.status}${during.approval.code ? `/${during.approval.code}` : ''}，plan 仍 PendingApproval 且无 permitId；恢复后原 ${operationId} 可查，最终 ${finalStatus}，plan=${planAfter.json?.data?.status ?? null}`,
    notes: '停机只停 orderer 容器，peer 与 dev 容器未动；恢复闸门要求容器 Up、等待 25s 收敛且采购/供应商 /health 200 才继续。',
  };
}

// CP-API-005：消费提交时 orderer 停机 → 202 COMMIT_TIMEOUT、查不到订单；恢复后原 requestId 重试不换号，
// 只允许 1 个 Execution/Order、预算只扣 1 次（3 轮）。
async function caseApi005(r) {
  const flow = await openAuthorisation(r, '');
  const requestId = `${r.prefix}_request`;
  r.ids.requestId = requestId;
  const body = consumeBody({ requestId, permitId: flow.permitId, snapshot: flow.snapshot });
  const expectedExecutionId = executionIdOf(r.actors.identities.agent, requestId);
  const expectedOrderId = orderIdOf(expectedExecutionId);

  const during = await withOutage(r, {
    label: 'orderer-down-before-consume', target: ORDERER,
    stop: () => stopContainer(ORDERER),
    start: () => startContainer(ORDERER),
    gate: ordererGate(),
  }, async () => {
    const began = Date.now();
    const consumeReply = await tryCall(r, 'consumeDuringOrdererOutage', PROC, 'POST',
      '/api/v1/executions', r.actors.agent, body);
    const consumeMs = Date.now() - began;
    const byRequest = await tryCall(r, 'byRequestDuringOrdererOutage', PROC, 'GET',
      `/api/v1/executions/by-request/${requestId}`, r.actors.agent);
    return {
      consume: {
        status: consumeReply.status, code: code(consumeReply), ms: consumeMs,
        transaction: consumeReply.json?.transaction ?? null,
        operationId: consumeReply.json?.recovery?.operationId ?? consumeReply.json?.operationId ?? null,
        recoveryRequestId: consumeReply.json?.recovery?.requestId ?? null,
        data: consumeReply.json?.data ?? null,
      },
      byRequest: {
        status: byRequest.status, code: code(byRequest),
        executionId: byRequest.json?.data?.execution?.executionId ?? null,
        orderId: byRequest.json?.data?.order?.orderId ?? null,
      },
    };
  });

  const down = ordererDownWindow(r, 'orderer-down-before-consume');
  r.check('orderer 单次停机 ≤20 秒', down.ok === true, `downMs=${down.downMs} limitMs=${ORDERER_DOWN_LIMIT_MS}`);
  r.check('停机期间 POST /executions 未返回 200', during.consume.status !== 200,
    `status=${during.consume.status} code=${during.consume.code} ms=${during.consume.ms}`);
  r.record('POST /executions 返回 202 COMMIT_TIMEOUT',
    during.consume.status === 202 && during.consume.code === 'COMMIT_TIMEOUT',
    `status=${during.consume.status} code=${during.consume.code} ms=${during.consume.ms}`);
  r.check('消费响应未声明 VALID、未返回执行/订单',
    during.consume.transaction?.validationCode !== 'VALID' && during.consume.data === null,
    `transaction=${brief(during.consume.transaction, 200)} data=${brief(during.consume.data, 200)}`);
  r.check('停机期间按 requestId 查不到订单',
    during.byRequest.orderId === null,
    `http=${during.byRequest.status} code=${during.byRequest.code} orderId=${during.byRequest.orderId}`);

  const operationId = during.consume.operationId;
  r.check('202 给出 recovery.operationId，且 requestId 与本次一致',
    typeof operationId === 'string' && operationId.length > 0
      && (during.consume.recoveryRequestId === null || during.consume.recoveryRequestId === requestId),
    `operationId=${operationId} recoveryRequestId=${during.consume.recoveryRequestId}`);
  r.ids.operationId = operationId;

  // 原 requestId 重试：503 是“确定未发送”，可等 orderer 就绪后重发；号与参数都不换。
  const retried = await retryWrite(r, 'consumeRetrySameRequest', (key) =>
    r.call(key, PROC, 'POST', '/api/v1/executions', r.actors.agent, body));
  const retry = retried.reply;
  const retryOperationId = retry.json?.operationId ?? retry.json?.recovery?.operationId ?? null;
  // A3 permits a settled replay to omit operationId. Verify the original
  // operation and originalTxId instead of requiring the pending envelope.
  r.check('重试未返回不同 Operation', retryOperationId === operationId
    || (retry.status === 200 && retry.json?.replayed === true && retryOperationId === null),
    `attempts=${brief(retried.rows, 300)} retry=${retry.status}${code(retry) ? `/${code(retry)}` : ''} operationId=${retryOperationId} 原=${operationId}`);

  let finalTxId = retry.json?.transaction?.txId ?? retry.json?.originalTxId ?? null;
  let finalOperationStatus = null;
  if (retry.status === 200) {
    r.check('重试 200 且 replayed=true', retry.json?.replayed === true, `replayed=${retry.json?.replayed ?? null}`);
    const original = await r.call('originalConsumeOperationAfterReplay', PROC, 'GET',
      `/api/v1/operations/${operationId}`, r.actors.agent);
    const op = original.json?.data;
    r.check('原消费 Operation VALID，交易号与待查及重放完全一致',
      original.status === 200 && op?.operationId === operationId && op?.status === 'VALID'
        && op?.txId === during.consume.transaction?.txId && op?.txId === finalTxId
        && op?.resourceType === 'Execution' && op?.resourceId === expectedExecutionId,
      `operation=${brief(op, 500)} replayTxId=${finalTxId}`);
    finalOperationStatus = op?.status ?? null;
    r.check('重试返回同一确定性 executionId/orderId',
      retry.json?.data?.execution?.executionId === expectedExecutionId
        && retry.json?.data?.order?.orderId === expectedOrderId
        && retry.json?.data?.execution?.requestId === requestId,
      `executionId=${retry.json?.data?.execution?.executionId ?? null} orderId=${retry.json?.data?.order?.orderId ?? null}`);
  } else if (retry.status === 202) {
    const polled = await pollOperation(r, retryOperationId ?? operationId, {
      token: r.actors.agent, keyPrefix: 'consumeOperationPoll_',
    });
    finalTxId = polled.data?.txId ?? finalTxId;
    finalOperationStatus = polled.data?.status ?? null;
    r.record('重试后 30s 内 Operation 定案（VALID/INVALID）', polled.settled,
      `实际=${finalOperationStatus} rows=${brief(polled.rows, 500)}`);
  } else if (retry.status === 409 && code(retry) === 'COMMIT_INVALID') {
    // 确定 INVALID：契约允许重读业务状态后同参数新建操作，但同一 requestId 仍只能有一个有效订单。
    const again = await retryWrite(r, 'consumeAfterInvalid', (key) =>
      r.call(key, PROC, 'POST', '/api/v1/executions', r.actors.agent, body));
    finalTxId = again.reply.json?.transaction?.txId ?? finalTxId;
    r.record('INVALID 后同参数重建操作得到 200/VALID',
      again.reply.status === 200 && again.reply.json?.transaction?.validationCode === 'VALID',
      `attempts=${brief(again.rows, 300)} status=${again.reply.status} code=${code(again.reply)}`);
  } else {
    r.record('重试只返回 200/202/409', false, `status=${retry.status} code=${code(retry)}`);
  }

  // 恢复任务补齐本地关联是异步的，读一次 by-request 再判定唯一性。
  await sleep(1500);
  const byRequestAfter = await r.call('byRequestAfterRecovery', PROC, 'GET',
    `/api/v1/executions/by-request/${requestId}`, r.actors.agent);
  const order = byRequestAfter.json?.data?.order ?? null;
  const execution = byRequestAfter.json?.data?.execution ?? null;
  const grantAfter = await r.call('grantAfterConsumeUnknown', PROC, 'GET', `/api/v1/grants/${flow.grantId}`, r.actors.supervisor);
  const budgetUsed = grantAfter.json?.data?.budgetUsed ?? null;
  const permitAfter = await r.call('permitAfterConsumeUnknown', PROC, 'GET', `/api/v1/permits/${flow.permitId}`, r.actors.supervisor);

  r.check('最多一个有效订单，且号由 requestId 确定性派生',
    !order || (order.orderId === expectedOrderId && execution?.executionId === expectedExecutionId
      && execution?.requestId === requestId),
    `http=${byRequestAfter.status} code=${code(byRequestAfter)} executionId=${execution?.executionId ?? null} orderId=${order?.orderId ?? null}`);
  r.check('预算未被重复扣减（budgetUsed 只可能 0 或 190000）',
    budgetUsed === 0 || budgetUsed === 190000, `budgetUsed=${budgetUsed}`);
  r.check('订单与预算一致（有订单 ⇔ budgetUsed=190000）',
    Boolean(order) === (budgetUsed === 190000), `order=${Boolean(order)} budgetUsed=${budgetUsed}`);
  r.check('凭证状态与订单一致（有订单 Consumed，否则 Active）',
    order ? permitAfter.json?.data?.status === 'Consumed' : permitAfter.json?.data?.status === 'Active',
    `order=${Boolean(order)} permit=${permitAfter.json?.data?.status ?? null}`);

  if (!order) {
    r.finalCommit = finalTxId
      ? { status: 'UNKNOWN', local: false, txId: finalTxId }
      : { status: 'UNKNOWN', local: false };
    if (finalTxId) r.txIds.consume = finalTxId;
    throw new Error(`恢复后仍无可查询订单：重试 ${retry.status}${code(retry) ? `/${code(retry)}` : ''}，Operation=${finalOperationStatus ?? retryOperationId}`);
  }

  return {
    businessIds: {
      taskId: flow.taskId, grantId: flow.grantId, planId: flow.planId, approvalId: flow.approvalId,
      permitId: flow.permitId, requestId, executionId: expectedExecutionId, orderId: expectedOrderId,
      operationId,
    },
    txIds: {
      approve: flow.approveTxId, issuePermit: flow.permitTxId,
      ...(finalTxId ? { consume: finalTxId } : {}),
    },
    commit: { status: 'VALID', local: false, txId: finalTxId },
    budgetUsed: 190000, orderCount: 1, supplierBusinessCount: 0,
    services: SERVICES_REAL,
    reason: `停 ${ORDERER}（停机 ${down.downMs}ms）后 POST /executions 得 ${during.consume.status}${during.consume.code ? `/${during.consume.code}` : ''}、by-request ${during.byRequest.status} 无订单；恢复后原 requestId 重试 ${retry.status}${code(retry) ? `/${code(retry)}` : ''} 且 operationId 不变，最终 orderId=${String(expectedOrderId).slice(0, 8)}…、budgetUsed=${budgetUsed}`,
    notes: '重试沿用原 requestId 与原参数，未新建操作；订单号/执行号与确定性派生一致，故不存在第二个有效订单。',
  };
}

const CASES = [
  { caseId: 'CP-API-001', group: 'api', run: caseApi001 },
  { caseId: 'CP-API-002', group: 'api', run: caseApi002 },
  { caseId: 'CP-API-003', group: 'api', run: caseApi003 },
  { caseId: 'CP-API-006', group: 'api', run: caseApi006 },
  { caseId: 'CP-AUTHZ-001', group: 'authz', run: caseAuthz001 },
  { caseId: 'CP-TAMPER-001', group: 'tamper', run: caseTamper001 },
  { caseId: 'CP-IDEM-001', group: 'idem', run: caseIdem001 },
  { caseId: 'CP-PERMIT-001', group: 'permit', run: casePermit001, rounds: 3 },
  { caseId: 'CP-API-004', group: 'api', run: caseApi004, rounds: 3 },
  { caseId: 'CP-API-005', group: 'api', run: caseApi005, rounds: 3 },
  { caseId: 'CP-HEALTH-001', group: 'health', run: caseHealth001 },
  { caseId: 'CP-EVID-001', group: 'evid', run: caseEvid001, rounds: 3 },
  { caseId: 'CP-EVID-002', group: 'evid', run: caseEvid002, rounds: 3 },
  { caseId: 'CP-EVID-003', group: 'evid', run: caseEvid003, rounds: 3 },
  { caseId: 'CP-REVOKE-001', group: 'revoke', run: caseRevoke001, rounds: 3 },
  { caseId: 'CP-REVOKE-002', group: 'revoke', run: caseRevoke002, rounds: 3 },
  { caseId: 'CP-CONC-001', group: 'conc', run: caseConc001, rounds: 3 },
  { caseId: 'CP-BUDG-001', group: 'budg', run: caseBudg001, rounds: 3 },
  { caseId: 'CP-RECOV-001', group: 'recov', run: caseRecov001, rounds: 3 },
  { caseId: 'CP-RECOV-002', group: 'recov', run: caseRecov002, rounds: 3 },
  { caseId: 'CP-OFFLINE-001', group: 'offline', run: caseOffline001, rounds: 3 },
  { caseId: 'CP-QUORUM-001', group: 'quorum', run: caseQuorum001, rounds: 3 },
];

const GROUPS = [...new Set(CASES.map((item) => item.group))];

function parseArgs(argv) {
  const args = { batch: 'prerun-30', groups: [], cases: [], fromRound: 1, rounds: null };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--batch') args.batch = argv[++index];
    else if (argv[index] === '--group') {
      args.groups = String(argv[++index] ?? '').split(',').map((item) => item.trim()).filter(Boolean);
    } else if (argv[index] === '--case') {
      args.cases = String(argv[++index] ?? '').split(',').map((item) => item.trim()).filter(Boolean);
    } else if (argv[index] === '--from-round') {
      args.fromRound = Number(argv[++index]);
      if (!Number.isSafeInteger(args.fromRound) || args.fromRound < 1 || args.fromRound > 50) {
        throw new Error(`--from-round 应为 1—50 的整数（收到 ${argv[index]}）`);
      }
    } else if (argv[index] === '--rounds') {
      args.rounds = Number(argv[++index]);
      if (!Number.isSafeInteger(args.rounds) || args.rounds < 1 || args.rounds > 50) {
        throw new Error(`--rounds 应为 1—50 的整数（收到 ${argv[index]}）`);
      }
    } else throw new Error(`未知参数: ${argv[index]}`);
  }
  // 正式批次必须有冻结清单；预跑只允许 prerun-XX。
  if (!/^(prerun|formal)-\d{2}$/.test(args.batch)) {
    throw new Error(`--batch 形如 prerun-30 或 formal-01（收到 ${args.batch}）`);
  }
  validateBatch(args.batch);
  args.freeze = assertFormalAllowed(args.batch);
  if (args.groups.length === 0) throw new Error(`缺少 --group，可选：${GROUPS.join(',')}`);
  for (const group of args.groups) {
    if (!GROUPS.includes(group)) throw new Error(`未知分组: ${group}；可选：${GROUPS.join(',')}`);
  }
  // 同一批里补跑单个用例时用 --case 收窄，避免把已跑过的轮次重复成 SKIP。
  for (const caseId of args.cases) {
    if (!CASES.some((item) => item.caseId === caseId)) {
      throw new Error(`未知用例: ${caseId}；可选：${CASES.map((item) => item.caseId).join(',')}`);
    }
  }
  return args;
}

function writeCommon(dir, r) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'request.json'), JSON.stringify(REDACT({
    caseId: r.caseId, prefix: r.prefix, ids: r.ids, requests: r.requests,
  }), null, 2));
  writeFileSync(join(dir, 'response.json'), JSON.stringify(REDACT(r.calls), null, 2));
  writeFileSync(join(dir, 'checks.json'), JSON.stringify(r.checks, null, 2));
  writeFileSync(join(dir, 'env.json'), JSON.stringify({
    node: process.version, batch: r.batch, mode: 'real',
    fabricVersion: FABRIC_VERSION, chaincode: CHAINCODE_VERSION,
    endpoints: { procurement: PROC, supplier: SUP, audit: AUD, agent: AGENT },
    source: 'artifacts/env/20261216/env-facts.json',
    // 停/起动作：时间戳、动作、停前/停机/恢复后 docker ps 与四服务 /health、恢复结果。
    operations: r.operations ?? [],
    formal: Boolean(ACTIVE_FREEZE),
    freeze: freezeFingerprint(ACTIVE_FREEZE),
  }, null, 2));
}

function buildRecord(r, outcome, args, finishedAt) {
  const e2eMs = Date.parse(finishedAt) - Date.parse(r.startedAt);
  const txIds = Object.fromEntries(Object.entries(outcome.txIds ?? r.txIds).filter(([, value]) => typeof value === 'string' && value.length > 0));
  return buildResult({
    caseId: r.caseId, runId: r.prefix, batchId: args.batch, mode: 'real', formal: Boolean(ACTIVE_FREEZE),
    environment: {
      fabricVersion: FABRIC_VERSION,
      chaincodeVersion: CHAINCODE_VERSION,
      nodeVersion: process.version,
      services: outcome.services,
    },
    identities: IDENTITIES,
    inputDigest: createHash('sha256').update(JSON.stringify({ caseId: r.caseId, prefix: r.prefix, requests: r.requests })).digest('hex'),
    businessIds: outcome.businessIds ?? {},
    commit: outcome.commit ?? { status: 'NOT_SUBMITTED' },
    txIds,
    budgetUsed: outcome.budgetUsed ?? 0,
    orderCount: outcome.orderCount ?? 0,
    supplierBusinessCount: outcome.supplierBusinessCount ?? 0,
    timing: { e2eMs },
    startedAt: r.startedAt, finishedAt,
    passed: outcome.undetermined !== true,
    // UNKNOWN 未追查不能算通过：用例显式声明未定案时标 undetermined=true。
    ...(outcome.undetermined === true ? { undetermined: true } : {}),
    reason: outcome.reason,
    notes: outcome.notes,
    evidenceDir: join('artifacts', args.batch, r.caseId, r.prefix),
  });
}

function failureRecord(r, args, error) {
  const txIds = Object.fromEntries(Object.entries(r.txIds).filter(([, value]) => typeof value === 'string' && value.length > 0));
  const http = Object.fromEntries(Object.entries(r.calls).map(([key, reply]) => [key, summarize(reply)]));
  const observedValid = Object.values(r.calls)
    .map((reply) => reply?.json?.transaction)
    .find((transaction) => transaction?.validationCode === 'VALID' && transaction?.txId);
  return {
    prefix: r.prefix, caseId: r.caseId, at: new Date().toISOString(),
    failedAssertion: error.message, detail: error.detail ?? null,
    identities: IDENTITIES,
    requestId: r.ids.requestId ?? null, ids: r.ids, txIds,
    operations: r.operations ?? [],
    finalState: {
      http,
      // 本轮结算为 UNKNOWN 时以 finalCommit 为准，避免把前置的建 Grant/审批 VALID 误报成本轮提交成功。
      commit: r.finalCommit ?? (observedValid ? { status: 'VALID', txId: observedValid.txId } : { status: 'NOT_SUBMITTED' }),
    },
    reproduce: `cd tests && node scripts/run-matrix.js --batch ${args.batch} --group ${CASES.find((item) => item.caseId === r.caseId).group}（前缀 ${r.prefix} 已占用，重跑须换新批次号 prerun-21、prerun-22…）`,
    next: '按上面 requestId/txId/operationId 查最终状态，不换号重发；确认未生效后再用新批次前缀重跑',
  };
}

function failureResultOrNull(r, args, error, finishedAt) {
  // 只记录已实际观察到的 VALID 交易，未观察到时如实记 NOT_SUBMITTED。
  const observedValid = Object.values(r.calls)
    .map((reply) => reply?.json?.transaction)
    .find((transaction) => transaction?.validationCode === 'VALID' && transaction?.txId);
  const fallback = {
    businessIds: Object.fromEntries(Object.entries(r.ids).filter(([, value]) => typeof value === 'string' && value.length > 0)),
    txIds: r.txIds,
    // 用例已确定“提交结果待查”时按 UNKNOWN 记录并标 undetermined，不降级成 NOT_SUBMITTED。
    commit: r.finalCommit ?? (observedValid
      ? { status: 'VALID', local: false, txId: observedValid.txId }
      : { status: 'NOT_SUBMITTED' }),
    undetermined: r.finalCommit?.status === 'UNKNOWN' ? true : undefined,
    services: SERVICES_REAL,
    reason: `失败：${error.message}${error.detail ? `（${error.detail}）` : ''}`,
    notes: '失败轮次保留产物；commit 只记录已实际观察到的交易，未观察到 VALID 且未定案时记 UNKNOWN 并标 undetermined。',
  };
  try {
    // 失败轮次也留 result.json（passed=false），结构校验不通过时只保留 failure.json。
    const record = buildRecord(r, fallback, args, finishedAt);
    return { ...record, passed: false };
  } catch {
    return null;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  ACTIVE_FREEZE = args.freeze ?? null;
  const actors = loadActors();
  const short = `${ACTIVE_FREEZE ? 'f' : 'p'}${Number(args.batch.split('-')[1])}`;
  const selected = CASES.filter((item) => args.groups.includes(item.group)
    && (args.cases.length === 0 || args.cases.includes(item.caseId)));
  const summary = [];
  let stopAll = false;
  console.log(`批次 ${args.batch}（formal=${Boolean(ACTIVE_FREEZE)}${ACTIVE_FREEZE ? `，冻结 ${ACTIVE_FREEZE.release}` : ''}）分组 ${args.groups.join(',')}，共 ${selected.length} 个用例\n`);

  for (const entry of selected) {
    // 每轮独立前缀：<批次简写>-<caseId小写>-NN；同一批次同一编号只允许跑一次。
    const total = args.rounds ?? entry.rounds ?? 1;
    const offset = args.fromRound - 1;
    const lastRound = offset + total;
    const caseSummary = { caseId: entry.caseId, status: 'PASS', prefix: null, details: [] };
    for (let index = 0; index < total; index += 1) {
      if (stopAll) break;
      const round = offset + index + 1;
      const prefix = `${short}-${entry.caseId.toLowerCase()}-${String(round).padStart(2, '0')}`;
      const dir = join(ARTIFACTS, args.batch, entry.caseId, prefix);
      const roundTag = lastRound > 1 ? `轮${round}/${lastRound}` : '';
      try {
        assertPrefix(prefix);
        assertPrefixUnused(prefix, ARTIFACTS);
      } catch (error) {
        console.log(`  SKIP  ${entry.caseId} ${roundTag}  ${error.message}`);
        caseSummary.status = caseSummary.status === 'FAIL' ? 'FAIL' : 'SKIP';
        caseSummary.details.push(`${roundTag} SKIP ${error.message}`);
        continue;
      }
      caseSummary.prefix ??= prefix;

      const r = createState({ prefix, caseId: entry.caseId, batch: args.batch, actors });
      try {
        const outcome = await entry.run(r);
        const finishedAt = new Date().toISOString();
        const record = buildRecord(r, outcome, args, finishedAt);
        writeCommon(dir, r);
        writeFileSync(join(dir,'commit.json'),JSON.stringify({commit:record.commit,txIds:record.txIds},null,2));
        writeFileSync(join(REPO_ROOT, resultRelPath(args.batch, entry.caseId, prefix)), JSON.stringify(record, null, 2));
        console.log(`  ${record.passed === true ? 'PASS' : 'FAIL'}  ${entry.caseId} ${roundTag}  ${prefix}  e2eMs=${record.timing.e2eMs}  ${outcome.commit.status}`);
        caseSummary.details.push(`${roundTag} ${record.passed === true ? 'PASS' : 'FAIL'} ${outcome.reason}`);
        if (record.passed !== true) caseSummary.status = 'FAIL';
      } catch (error) {
        const finishedAt = new Date().toISOString();
        writeCommon(dir, r);
        writeFileSync(join(dir, 'failure.json'), JSON.stringify(failureRecord(r, args, error), null, 2));
        const record = failureResultOrNull(r, args, error, finishedAt);
        writeFileSync(join(dir, 'commit.json'), JSON.stringify({commit: record?.commit ?? {status:'NOT_SUBMITTED'}, txIds:record?.txIds ?? {}}, null, 2));
        if (record) writeFileSync(join(REPO_ROOT, resultRelPath(args.batch, entry.caseId, prefix)), JSON.stringify(record, null, 2));
        console.log(`  FAIL  ${entry.caseId} ${roundTag}  ${prefix}  ${error.message}${error.detail ? ` | ${error.detail}` : ''}`);
        caseSummary.status = 'FAIL';
        caseSummary.details.push(`${roundTag} FAIL ${error.message}${error.detail ? ` | ${error.detail}` : ''}`);
        // 停/起后没恢复成功：立即停下，不再跑后续轮次与后续分组。
        if (error.fatal) {
          stopAll = true;
          console.log(`\n停/起恢复失败，立即终止本批：${error.message}`);
          console.log('先按该轮 env.json 的 operations 恢复环境（容器 Up / 服务 /health 200）再续跑。');
        }
      }
    }
    summary.push({
      caseId: entry.caseId, status: caseSummary.status, prefix: caseSummary.prefix,
      detail: caseSummary.details.join(' || '),
    });
    if (stopAll) break;
  }

  const passed = summary.filter((item) => item.status === 'PASS').length;
  const failed = summary.filter((item) => item.status === 'FAIL').length;
  const skipped = summary.filter((item) => item.status === 'SKIP').length;
  console.log(`\n合计 ${summary.length} 个用例：通过 ${passed}，失败 ${failed}，跳过 ${skipped}`);
  for (const item of summary) {
    console.log(`  ${item.status.padEnd(4)}  ${item.caseId}  artifacts/${args.batch}/${item.caseId}/${item.prefix ?? ''}`);
  }
  if (stopAll) console.log('\n注意：本批因停/起后恢复失败提前终止，后续分组未执行。');
  if (failed > 0 || skipped > 0) process.exit(1);
}

await main();
