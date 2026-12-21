#!/usr/bin/env node
// CP-LOOP-001 真实闭环执行器（D5 八步）：每轮新 runPrefix 换号，逐步断言，失败输出身份/requestId/txId/最终状态。
// 三服务 real + chainpermit；prerun-* 为预跑，formal-* 必须通过冻结检查。
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { planHash } from '../lib/hash.js';
import { assertPrefixUnused } from '../lib/ids.js';
import { assertFormalAllowed, freezeFingerprint } from '../lib/freeze.js';
import { buildResult, resultRelPath } from '../lib/record.js';
import { validateBatch } from '../lib/formal.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const TESTS_ROOT = resolve(HERE, '..');
const REPO_ROOT = resolve(TESTS_ROOT, '..');
const ARTIFACTS = join(REPO_ROOT, 'artifacts');
const SERVICES = join(REPO_ROOT, 'services');
const PROC = 'http://127.0.0.1:3101';
const SUP = 'http://127.0.0.1:3102';
const AUD = 'http://127.0.0.1:3103';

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

function loadActors() {
  const proc = parseEnv('procurement');
  const sessions = JSON.parse(proc.get('AUTH_SESSIONS_JSON'));
  const supervisor = sessions.find((s) => s.role === 'supervisor');
  const agent = sessions.find((s) => s.role === 'agent');
  const supplier = parseEnv('supplier');
  const audit = parseEnv('audit');
  if (!supervisor || !agent) throw new Error('采购 .env 缺少 supervisor/agent 会话');
  return {
    supervisor: supervisor.token, agent: agent.token,
    supplier: supplier.get('SUPPLIER_TOKEN'), auditor: audit.get('AUDITOR_TOKEN'),
    identities: {
      supervisor: supervisor.canonicalIdentity, agent: agent.canonicalIdentity,
      supplier: supplier.get('ORGS_CANONICAL_IDENTITY'), auditor: 'orga-auditor',
    },
  };
}

async function api(base, method, path, token, body) {
  const response = await fetch(base + path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json; try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text.slice(0, 400) }; }
  return { status: response.status, json };
}

function fail(message, detail) {
  const error = new Error(message);
  error.detail = detail;
  throw error;
}

const QUOTE_C = {
  quoteId: 'quote_C', quoteVersion: 'v1', supplierId: 'supplier_01', productId: 'keyboard',
  quantity: 10, unitPrice: 19000, amount: 190000, deliveryDays: 2, warrantyMonths: 24,
};

// 供失败路径使用：记录本轮已产生的编号、回包与断言，断言失败也能输出 txId 与最终状态。
let current = null;

async function runOne(prefix, actors) {
  const checks = [];
  const calls = {};
  const startedAt = new Date().toISOString();
  const record = (name, ok, detail) => {
    checks.push({ name, ok, detail });
    if (!ok) fail(`断言失败：${name}`, detail);
  };
  const ids = {
    taskId: `${prefix}_task`, grantId: `${prefix}_grant`, planId: `${prefix}_plan`,
    approvalId: `${prefix}_approval`, requestId: `${prefix}_request`,
  };
  current = { ids, calls, checks };

  // 1. 服务健康（real）
  for (const [name, base] of [['procurement', PROC], ['supplier', SUP], ['audit', AUD]]) {
    const reply = await api(base, 'GET', '/health', null, undefined);
    calls[`health_${name}`] = reply;
    record(`${name} /health 200`, reply.status === 200, `status=${reply.status} deps=${JSON.stringify(reply.json?.data?.dependencies)}`);
    record(`${name} real 模式`, reply.json?.data?.mode === 'real', `mode=${reply.json?.data?.mode}`);
  }

  // 2. Task + Grant
  const task = {
    taskId: ids.taskId, grantId: ids.grantId,
    requirementText: '采购10把键盘，预算200000分，2天内到货，保修至少24个月',
    productId: 'keyboard', quantity: 10, budgetLimit: 200000,
    maxDeliveryDays: 3, minWarrantyMonths: 24, preference: 'FASTEST_DELIVERY',
  };
  const taskReply = await api(PROC, 'POST', '/api/v1/tasks', actors.supervisor, task);
  calls.task = taskReply;
  record('创建 Task 200', taskReply.status === 200, `status=${taskReply.status}`);

  const grantBody = {
    grantId: ids.grantId, taskId: ids.taskId, agentIdentity: actors.identities.agent,
    allowedSuppliers: ['supplier_01'], allowedActions: ['CREATE_ORDER'],
    budgetLimit: 200000, policyVersion: 'v1',
  };
  const grantReply = await api(PROC, 'POST', '/api/v1/grants', actors.supervisor, grantBody);
  calls.grant = grantReply;
  record('创建 Grant 200/VALID', grantReply.status === 200 && grantReply.json?.transaction?.validationCode === 'VALID', `status=${grantReply.status} tx=${JSON.stringify(grantReply.json?.transaction)}`);
  record('Grant budgetUsed=0', grantReply.json?.data?.budgetUsed === 0, `budgetUsed=${grantReply.json?.data?.budgetUsed}`);

  // 3. 方案 C + 审批
  const snapshot = {
    schemaVersion: 1, taskId: ids.taskId, grantId: ids.grantId, ...QUOTE_C,
  };
  const planBody = {
    planId: ids.planId, planSnapshot: snapshot, planHash: planHash(snapshot),
    rationale: 'C 满足全部硬约束，到货最快', quoteRefs: [{ quoteId: 'quote_C', quoteVersion: 'v1' }],
  };
  const planReply = await api(PROC, 'POST', '/api/v1/plans', actors.agent, planBody);
  calls.plan = planReply;
  record('提交方案 200', planReply.status === 200, `status=${planReply.status} code=${planReply.json?.error?.code}`);

  const approvalReply = await api(PROC, 'POST', '/api/v1/approvals', actors.supervisor, {
    approvalId: ids.approvalId, planId: ids.planId,
  });
  calls.approval = approvalReply;
  record('审批 200/VALID', approvalReply.status === 200 && approvalReply.json?.transaction?.validationCode === 'VALID', `status=${approvalReply.status} tx=${JSON.stringify(approvalReply.json?.transaction)}`);
  record('审批快照与方案一致', approvalReply.json?.data?.planHash === planBody.planHash, `approvalHash=${approvalReply.json?.data?.planHash}`);

  // 4. 发证两次
  const issue1 = await api(PROC, 'POST', `/api/v1/approvals/${ids.approvalId}/permit`, actors.supervisor, {});
  const issue2 = await api(PROC, 'POST', `/api/v1/approvals/${ids.approvalId}/permit`, actors.supervisor, {});
  calls.issue1 = issue1; calls.issue2 = issue2;
  const permitId = issue1.json?.data?.permitId;
  ids.permitId = permitId;
  record('发证1 200/VALID', issue1.status === 200 && issue1.json?.transaction?.validationCode === 'VALID', `status=${issue1.status}`);
  record('发证2 返回同 permitId', issue2.status === 200 && issue2.json?.data?.permitId === permitId, `permit1=${permitId} permit2=${issue2.json?.data?.permitId}`);
  record('凭证仍 Active', issue2.json?.data?.status === 'Active', `status=${issue2.json?.data?.status}`);

  // 5. agent 消费
  const consumeAt = Date.now();
  const consume = await api(PROC, 'POST', '/api/v1/executions', actors.agent, {
    requestId: ids.requestId, permitId, planSnapshot: snapshot, planHash: planBody.planHash,
    supplierId: 'supplier_01', amount: 190000, action: 'CREATE_ORDER',
  });
  const commitMs = Date.now() - consumeAt;
  calls.consume = consume;
  const transaction = consume.json?.transaction ?? {};
  const data = consume.json?.data ?? {};
  ids.executionId = data.execution?.executionId;
  ids.orderId = data.order?.orderId;
  record('消费 200', consume.status === 200, `status=${consume.status} code=${consume.json?.error?.code}`);
  record('消费交易 VALID', transaction.validationCode === 'VALID', `transaction=${JSON.stringify(transaction)}`);
  record('Grant budgetUsed=190000', data.grant?.budgetUsed === 190000, `budgetUsed=${data.grant?.budgetUsed}`);
  record('订单 PendingSupplier', data.order?.status === 'PendingSupplier', `orderStatus=${data.order?.status}`);
  record('凭证 Consumed', data.permit?.status === 'Consumed', `permitStatus=${data.permit?.status}`);

  // 6. 原 requestId 重试
  const replay = await api(PROC, 'POST', '/api/v1/executions', actors.agent, {
    requestId: ids.requestId, permitId, planSnapshot: snapshot, planHash: planBody.planHash,
    supplierId: 'supplier_01', amount: 190000, action: 'CREATE_ORDER',
  });
  calls.replay = replay;
  record('重试返回同 executionId', replay.json?.data?.execution?.executionId === ids.executionId, `replay=${replay.json?.data?.execution?.executionId}`);
  record('重试返回同 orderId', replay.json?.data?.order?.orderId === ids.orderId, `replayOrder=${replay.json?.data?.order?.orderId}`);
  const grantAfter = await api(PROC, 'GET', `/api/v1/grants/${ids.grantId}`, actors.supervisor, undefined);
  calls.grantAfter = grantAfter;
  record('重试不增加预算', grantAfter.json?.data?.budgetUsed === 190000, `budgetUsed=${grantAfter.json?.data?.budgetUsed}`);

  // 7. 供应商确认
  const confirm = await api(SUP, 'POST', `/api/v1/orders/${ids.orderId}/confirm`, actors.supplier, {});
  calls.confirm = confirm;
  const order = confirm.json?.data ?? {};
  ids.confirmationId = order.supplierConfirmation?.confirmationId;
  record('确认 200/VALID', confirm.status === 200 && confirm.json?.transaction?.validationCode === 'VALID', `status=${confirm.status} tx=${JSON.stringify(confirm.json?.transaction)}`);
  record('订单 Confirmed', order.status === 'Confirmed', `orderStatus=${order.status}`);
  record('确认含 supplierIdentity/confirmTxId', Boolean(order.supplierConfirmation?.supplierIdentity) && Boolean(order.supplierConfirmation?.confirmTxId), `confirmation=${JSON.stringify(order.supplierConfirmation)}`);

  // 8. 审计从 OrgA 追溯
  const auditReply = await api(AUD, 'GET', `/api/v1/audit/orders/${ids.orderId}`, actors.auditor, undefined);
  calls.audit = auditReply;
  const auditData = auditReply.json?.data ?? {};
  const kinds = (auditData.history ?? []).map((item) => item.kind ?? item.type);
  record('审计 200', auditReply.status === 200, `status=${auditReply.status}`);
  record('审计来源为 OrgA', auditData.source?.org === 'OrgA', `source=${JSON.stringify(auditData.source)}`);
  record('五类历史齐全', ['Grant', 'Approval', 'Permit', 'Execution', 'Order'].every((kind) => kinds.includes(kind)), `kinds=${kinds.join(',')}`);
  record('missing 为空', Array.isArray(auditData.missing) && auditData.missing.length === 0, `missing=${JSON.stringify(auditData.missing)}`);

  const finishedAt = new Date().toISOString();
  return {
    checks, calls, ids, commitMs,
    timing: { commitMs, e2eMs: Date.parse(finishedAt) - Date.parse(startedAt) },
    startedAt, finishedAt,
    txIds: {
      createGrant: grantReply.json?.transaction?.txId,
      approve: approvalReply.json?.transaction?.txId,
      issuePermit: issue1.json?.transaction?.txId,
      consume: transaction.txId,
      confirm: confirm.json?.transaction?.txId,
    },
  };
}

const REDACT = (value) => JSON.parse(JSON.stringify(value, (key, item) => {
  if (/token|authorization/i.test(key)) return '<redacted>';
  if (typeof item === 'string' && /^Bearer\s/i.test(item)) return '<redacted>';
  return item;
}));

function parseArgs(argv) {
  const args = { batch: 'prerun-06', rounds: 1 };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--batch') args.batch = argv[++index];
    else if (argv[index] === '--rounds') args.rounds = Number(argv[++index]);
    else throw new Error(`未知参数: ${argv[index]}`);
  }
  if (!/^(prerun|formal)-\d{2}$/.test(args.batch)) throw new Error('--batch 形如 prerun-06 或 formal-01');
  validateBatch(args.batch);
  args.freeze = assertFormalAllowed(args.batch);
  if (!Number.isInteger(args.rounds) || args.rounds < 1) throw new Error('--rounds 必须是正整数');
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const actors = loadActors();
  const formal = Boolean(args.freeze);
  const short = `${formal ? 'f' : 'p'}${Number(args.batch.split('-')[1])}`;
  let passed = 0;
  for (let round = 1; round <= args.rounds; round += 1) {
    const prefix = `${short}-loop-${String(round).padStart(2, '0')}`;
    const dir = join(ARTIFACTS, args.batch, 'CP-LOOP-001', prefix);
    try {
      assertPrefixUnused(prefix, ARTIFACTS);
      const outcome = await runOne(prefix, actors);
      const result = buildResult({
        caseId: 'CP-LOOP-001', runId: prefix, batchId: args.batch, mode: 'real', formal,
        environment: {
          fabricVersion: '2.5.14（peer/orderer/tools），CA 1.5.22，nodeenv 2.5',
          chaincodeVersion: 'chainpermit 1.1 / sequence 1',
          nodeVersion: process.version,
          services: {
            procurement: { mode: 'real', baseUrl: PROC },
            supplier: { mode: 'real', baseUrl: SUP },
            audit: { mode: 'real', baseUrl: AUD },
          },
        },
        identities: { supervisor: 'orgp-supervisor', agent: 'orgp-agent-01', supplier: 'orgs-supplier-01', auditor: 'orga-auditor' },
        inputDigest: createHash('sha256').update(JSON.stringify({ prefix, ids: outcome.ids, snapshot: QUOTE_C })).digest('hex'),
        businessIds: outcome.ids,
        commit: { status: 'VALID', local: false, txId: outcome.txIds.consume },
        txIds: outcome.txIds,
        budgetUsed: 190000, orderCount: 1, supplierBusinessCount: 1,
        timing: outcome.timing,
        startedAt: outcome.startedAt, finishedAt: outcome.finishedAt,
        passed: true,
        reason: `八步闭环通过：发证同permitId、消费VALID、重试同executionId且预算不增、确认VALID、审计五类齐全（${outcome.checks.length}项断言）`,
        notes: formal ? `正式样本（${args.freeze.release}，源码 ${args.freeze.sourceCommit.slice(0, 7)}）；失败轮次保留，不补跑替换。` : '预跑（formal=false），耗时按本机单轮采集，不作性能结论。',
      });
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'request.json'), JSON.stringify(REDACT({ prefix, ids: outcome.ids }), null, 2));
      writeFileSync(join(dir, 'response.json'), JSON.stringify(REDACT(outcome.calls), null, 2));
      writeFileSync(join(dir, 'checks.json'), JSON.stringify(outcome.checks, null, 2));
      writeFileSync(join(dir, 'commit.json'), JSON.stringify({commit:result.commit,txIds:result.txIds},null,2));
      writeFileSync(join(dir, 'env.json'), JSON.stringify({
        node: process.version, batch: args.batch, mode: 'real', formal,
        chaincode: 'chainpermit 1.1/seq1', endpoints: { procurement: PROC, supplier: SUP, audit: AUD },
        freeze: freezeFingerprint(args.freeze),
      }, null, 2));
      writeFileSync(join(REPO_ROOT, resultRelPath(args.batch, 'CP-LOOP-001', prefix)), JSON.stringify(result, null, 2));
      console.log(`  PASS  ${prefix}  e2eMs=${result.timing.e2eMs}  commitMs=${result.timing.commitMs}  consumeTx=${outcome.txIds.consume}`);
      passed += 1;
    } catch (error) {
      const seen = current?.ids ?? {};
      const seenCalls = current?.calls ?? {};
      const txIdOf = (key) => seenCalls[key]?.json?.transaction?.txId ?? null;
      const dataOf = (key) => seenCalls[key]?.json?.data ?? {};
      const txIds = {
        createGrant: txIdOf('grant'),
        approve: txIdOf('approval'),
        issuePermit: txIdOf('issue1'),
        consume: txIdOf('consume'),
        confirm: txIdOf('confirm'),
      };
      // 最终状态按“已拿到的最新回包”取，缺失留 null，不推测成成功。
      const finalState = {
        grant: {
          status: dataOf('grant').status ?? null,
          budgetUsed: dataOf('grantAfter').budgetUsed ?? dataOf('consume').grant?.budgetUsed ?? dataOf('grant').budgetUsed ?? null,
        },
        permit: { status: dataOf('consume').permit?.status ?? dataOf('issue2').status ?? dataOf('issue1').status ?? null },
        execution: { executionId: dataOf('consume').execution?.executionId ?? null },
        order: { orderId: dataOf('consume').order?.orderId ?? null, status: dataOf('confirm').status ?? dataOf('consume').order?.status ?? null },
        commit: seenCalls.consume?.json?.transaction
          ? { status: seenCalls.consume.json.transaction.status, txId: seenCalls.consume.json.transaction.txId ?? null }
          : null,
        http: Object.fromEntries(Object.entries(seenCalls).map(([key, reply]) => [key, { status: reply?.status, code: reply?.json?.error?.code ?? null }])),
      };
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'failure.json'), JSON.stringify({
        prefix, caseId: 'CP-LOOP-001', at: new Date().toISOString(),
        failedAssertion: error.message, detail: error.detail,
        identities: { supervisor: 'orgp-supervisor', agent: 'orgp-agent-01', supplier: 'orgs-supplier-01' },
        requestId: seen.requestId ?? `${prefix}_request`, ids: seen,
        txIds, finalState,
        reproduce: `node scripts/run-loop.js --batch ${args.batch}（前缀 ${prefix} 已存在，重跑需新批次）`,
        next: '按上面 txId/requestId 查最终状态，不换号重发；确认未生效后再用新批次前缀重跑',
      }, null, 2));
      writeFileSync(join(dir, 'checks.json'), JSON.stringify(current?.checks ?? [], null, 2));
      writeFileSync(join(dir, 'response.json'), JSON.stringify(REDACT(current?.calls ?? {}), null, 2));
      console.log(`  FAIL  ${prefix}  ${error.message}${error.detail ? ` | ${error.detail}` : ''}`);
    }
  }
  console.log(`\n合计 ${args.rounds} 轮：通过 ${passed}，失败 ${args.rounds - passed}`);
  console.log(`结果目录：artifacts/${args.batch}/CP-LOOP-001/<prefix>/`);
  if (passed !== args.rounds) process.exit(1);
}

await main();
