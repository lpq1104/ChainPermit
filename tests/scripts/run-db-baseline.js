#!/usr/bin/env node
// A组（数据库基线）闭环执行器：每轮 T1—T7 全流程 + 负向探针，产出 artifacts 与 result.json。
// 用法：node scripts/run-db-baseline.js --rounds 3 --batch prerun-01
// 独立SQLite；prerun-*不计正式样本，formal-*必须通过冻结检查。
import { mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DbBaseline } from '../db-baseline/engine.js';
import { buildRound, assertPrefixUnused } from '../lib/ids.js';
import { sha256Hex } from '../lib/hash.js';
import { assertFormalAllowed, freezeFingerprint } from '../lib/freeze.js';
import { buildResult, resultRelPath } from '../lib/record.js';
import { validateBatch } from '../lib/formal.js';

// 正式批次的冻结指纹；预跑为 null。
let ACTIVE_FREEZE = null;

const HERE = dirname(fileURLToPath(import.meta.url));
const TESTS_ROOT = resolve(HERE, '..');
const REPO_ROOT = resolve(TESTS_ROOT, '..');
const ARTIFACTS_ROOT = join(REPO_ROOT, 'artifacts');
const SCHEMA_PATH = join(TESTS_ROOT, 'db-baseline', 'schema.sql');
const DB_DIR = join(TESTS_ROOT, 'db-baseline', 'data');

const CANONICAL = {
  supervisor: process.env.CANONICAL_SUPERVISOR
    ?? 'x509::/O=OrgP/OU=client/CN=orgp-supervisor::/C=US/ST=North Carolina/O=Hyperledger/OU=Fabric/CN=ca.orgp.example.com',
  agent: process.env.CANONICAL_AGENT
    ?? 'x509::/O=OrgP/OU=client/CN=orgp-agent-01::/C=US/ST=North Carolina/O=Hyperledger/OU=Fabric/CN=ca.orgp.example.com',
  supplier: process.env.CANONICAL_SUPPLIER
    ?? 'x509::/O=OrgS/OU=client/CN=orgs-supplier-01::/C=US/ST=North Carolina/O=Hyperledger/OU=Fabric/CN=ca.orgs.example.com',
  auditor: process.env.CANONICAL_AUDITOR
    ?? 'x509::/O=OrgA/OU=client/CN=orga-auditor::/C=US/ST=North Carolina/O=Hyperledger/OU=Fabric/CN=ca.orga.example.com',
};
const ALIAS = { supervisor: 'orgp-supervisor', agent: 'orgp-agent-01', supplier: 'orgs-supplier-01', auditor: 'orga-auditor' };

function parseArgs(argv) {
  const args = { rounds: 1, batch: 'prerun-01', caseId: 'CP-DB-001', keepDb: false };
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (key === '--rounds') args.rounds = Number(argv[++index]);
    else if (key === '--batch') args.batch = argv[++index];
    else if (key === '--case') args.caseId = argv[++index];
    else if (key === '--keep-db') args.keepDb = true;
    else if (key === '--help') {
      console.log('用法: node scripts/run-db-baseline.js [--rounds N] [--batch prerun-01] [--case CP-DB-001] [--keep-db]');
      process.exit(0);
    } else throw new Error(`未知参数: ${key}`);
  }
  if (!Number.isSafeInteger(args.rounds) || args.rounds < 1 || args.rounds > 100) {
    throw new Error('--rounds 必须是1—100的整数');
  }
  if (!/^(prerun|formal)-\d{2}$/.test(args.batch)) throw new Error('--batch 形如 prerun-01 或 formal-01');
  validateBatch(args.batch);
  args.freeze = assertFormalAllowed(args.batch);
  if (args.caseId !== 'CP-DB-001') throw new Error('当前执行器只覆盖 CP-DB-001');
  return args;
}

function batchShort(batch) {
  const matched = batch.match(/^(prerun|formal)-(\d+)$/);
  return `${matched[1] === 'prerun' ? 'p' : 'f'}${Number(matched[2])}`;
}

function timed(fn) {
  const start = process.hrtime.bigint();
  const value = fn();
  const ms = Number(process.hrtime.bigint() - start) / 1e6;
  return { value, ms };
}

function expectError(label, fn, code) {
  try {
    fn();
  } catch (error) {
    if (error.code !== code) {
      return { label, expected: code, actual: error.code ?? error.message, ok: false };
    }
    return { label, expected: code, actual: error.code, ok: true };
  }
  return { label, expected: code, actual: 'NO_ERROR', ok: false };
}

function runRound({ fixture, prefix, batch, caseId, keepDb }) {
  const round = buildRound(fixture, prefix);
  const { ids, task, planSnapshot } = round;
  const quoteRefs = [{ quoteId: planSnapshot.quoteId, quoteVersion: planSnapshot.quoteVersion }];
  const approvalId = ids.approvalId;
  const evidenceId = `${prefix}_evidence`;
  // 持久库：直接落在 artifacts 下，跑完保留，便于复查与从原始库复算。
  const dir = join(ARTIFACTS_ROOT, batch, caseId, prefix);
  const dbPath = join(dir, 'db.sqlite');

  assertPrefixUnused(prefix, ARTIFACTS_ROOT);
  mkdirSync(dir, { recursive: true });
  rmSync(dbPath, { force: true });
  const engine = new DbBaseline({
    dbPath, schemaPath: SCHEMA_PATH, identities: CANONICAL, supplierId: 'supplier_01',
  });

  const startedAt = new Date().toISOString();
  const txIds = {};
  const steps = [];
  const probes = [];
  let commitMs = 0;

  const step = (name, fn) => {
    const { value, ms } = timed(fn);
    commitMs += ms;
    steps.push({ name, ms: Number(ms.toFixed(3)), ok: true });
    return value;
  };

  try {
    const created = step('T1.createTask', () => engine.createTask({
      taskId: task.taskId, grantId: task.grantId, requirementText: task.requirementText,
      productId: task.productId, quantity: task.quantity, budgetLimit: task.budgetLimit,
      maxDeliveryDays: task.maxDeliveryDays, minWarrantyMonths: task.minWarrantyMonths,
      preference: task.preference,
    }, CANONICAL.supervisor));
    if (created.txId) txIds.createTask = created.txId;

    const granted = step('T1.createGrant', () => engine.createGrant({
      grantId: task.grantId, taskId: task.taskId, agentIdentity: CANONICAL.agent,
      allowedSuppliers: ['supplier_01'], allowedActions: ['CREATE_ORDER'],
      budgetLimit: task.budgetLimit, policyVersion: 'v1',
    }, CANONICAL.supervisor));
    if (granted.txId) txIds.createGrant = granted.txId;

    const planned = step('T2.submitPlan', () => engine.submitPlan({
      planId: ids.planId, planSnapshot, planHash: round.expected.planHash,
      rationale: '固定方案C：满足全部硬约束，报价中到货最快', quoteRefs,
    }, CANONICAL.agent));
    if (planned.txId) txIds.submitPlan = planned.txId;

    const approved = step('T3.approvePlan', () => engine.approvePlan({ approvalId, planId: ids.planId }, CANONICAL.supervisor));
    if (approved.txId) txIds.approvePlan = approved.txId;

    const issued = step('T4.issuePermit', () => engine.issuePermit(approvalId, CANONICAL.supervisor));
    if (issued.txId) txIds.issuePermit = issued.txId;
    const issuedAgain = step('T4.issuePermit.retry', () => engine.issuePermit(approvalId, CANONICAL.supervisor));

    const consumeInput = {
      requestId: ids.requestId, permitId: issued.permit.permitId, planSnapshot,
      planHash: round.expected.planHash, supplierId: planSnapshot.supplierId,
      amount: planSnapshot.amount, action: 'CREATE_ORDER',
    };
    const consumed = step('T5.consume', () => engine.consume(consumeInput, CANONICAL.agent));
    if (consumed.txId) txIds.consume = consumed.txId;

    const replayed = step('T5.consume.retry', () => engine.consume(consumeInput, CANONICAL.agent));

    const confirmed = step('T6.confirmOrder', () => engine.confirmOrder(consumed.order.orderId, CANONICAL.supplier));
    if (confirmed.txId) txIds.confirmOrder = confirmed.txId;
    const confirmedAgain = step('T6.confirmOrder.retry', () => engine.confirmOrder(consumed.order.orderId, CANONICAL.supplier));

    const evidence = step('T7.registerEvidence', () => engine.registerEvidence({
      evidenceId, orderId: consumed.order.orderId, kind: 'EXECUTION_LOG',
      contentBase64: Buffer.from(JSON.stringify({ executionId: consumed.execution.executionId, status: 'VALID' })).toString('base64'),
    }, CANONICAL.supervisor));
    if (evidence.txId) txIds.registerEvidence = evidence.txId;

    // 负向探针：全部预期失败，用于六类证据中的“冲突输入/无权调用/重试”。
    probes.push(expectError('同requestId改金额', () => engine.consume({ ...consumeInput, amount: consumeInput.amount + 1 }, CANONICAL.agent), 'IDEMPOTENCY_CONFLICT'));
    probes.push(expectError('同凭证换requestId再消费', () => engine.consume({ ...consumeInput, requestId: `${ids.requestId}_x` }, CANONICAL.agent), 'PERMIT_CONSUMED'));
    probes.push(expectError('同grantId改预算', () => engine.createGrant({
      grantId: task.grantId, taskId: task.taskId, agentIdentity: CANONICAL.agent,
      allowedSuppliers: ['supplier_01'], allowedActions: ['CREATE_ORDER'], budgetLimit: 999, policyVersion: 'v1',
    }, CANONICAL.supervisor), 'IDEMPOTENCY_CONFLICT'));
    probes.push(expectError('agent调用发证', () => engine.issuePermit(approvalId, CANONICAL.agent), 'FORBIDDEN'));
    probes.push(expectError('同方案换approvalId', () => engine.approvePlan({ approvalId: `${approvalId}_x`, planId: ids.planId }, CANONICAL.supervisor), 'IDEMPOTENCY_CONFLICT'));
    probes.push(expectError('非供应商身份确认订单', () => engine.confirmOrder(consumed.order.orderId, CANONICAL.agent), 'FORBIDDEN'));
    // 错误输入：数量为0违反任务/方案校验。
    probes.push(expectError('数量为0提交任务', () => engine.createTask({
      taskId: `${prefix}_bad_task`, grantId: `${prefix}_bad_grant`, requirementText: '非法输入',
      productId: 'keyboard', quantity: 0, budgetLimit: 200000,
      maxDeliveryDays: 3, minWarrantyMonths: 24, preference: 'FASTEST_DELIVERY',
    }, CANONICAL.supervisor), 'INVALID_ARGUMENT'));
    // 冲突输入：金额与快照不一致的方案。
    probes.push(expectError('方案金额与快照不符', () => engine.submitPlan({
      planId: `${prefix}_bad_plan`, planSnapshot: { ...planSnapshot, amount: 140000 },
      planHash: round.expected.planHash, rationale: '篡改金额', quoteRefs,
    }, CANONICAL.agent), 'PLAN_MISMATCH'));
    // 依赖故障：schema 缺失时引擎必须拒绝启动，而不是静默降级。
    let dependencyFailure = 'NO_ERROR';
    try {
      // eslint-disable-next-line no-new
      new DbBaseline({ dbPath: join(dir, 'should-not-exist.sqlite'), schemaPath: join(TESTS_ROOT, 'db-baseline', 'missing.sql'), identities: CANONICAL, supplierId: 'supplier_01' });
    } catch (error) {
      dependencyFailure = error.code ?? error.message;
    }
    probes.push({ label: 'schema缺失时拒绝启动', expected: 'ERROR', actual: dependencyFailure, ok: dependencyFailure !== 'NO_ERROR' });

    const counts = engine.counts();
    const grantAfter = engine.getGrant(task.grantId);
    const orderAfter = engine.getOrder(consumed.order.orderId);
    const permitAfter = engine.getPermit(issued.permit.permitId);
    const finishedAt = new Date().toISOString();

    const assertions = [
      ['permitId 两次发证一致', issued.permit.permitId === issuedAgain.permit.permitId],
      ['重放返回同 executionId', replayed.execution.executionId === consumed.execution.executionId],
      ['重放返回同 orderId', replayed.order.orderId === consumed.order.orderId],
      ['重放不增加预算', grantAfter.budgetUsed === 190000],
      ['凭证状态 Consumed', permitAfter.status === 'Consumed'],
      ['订单 Confirmed', orderAfter.status === 'Confirmed'],
      ['订单数=1', counts.orders === 1],
      ['执行数=1', counts.executions === 1],
      ['供应商接单=1', counts.receipts === 1],
      ['二次确认返回同一结果', confirmedAgain.replayed === true && confirmedAgain.order.status === 'Confirmed'],
      ['证据登记成功', evidence.evidence.sha256.length === 64],
      ...probes.map((probe) => [`负向探针 ${probe.label}`, probe.ok]),
    ];
    const failedAssertions = assertions.filter(([, ok]) => !ok).map(([name]) => name);
    const failedTx = steps.filter((item) => !item.ok).map((item) => item.name);

    const result = buildResult({
      caseId,
      runId: prefix,
      batchId: batch,
      mode: 'db-baseline',
      formal: Boolean(ACTIVE_FREEZE),
      environment: {
        fabricVersion: 'N/A（A组不连Fabric）',
        chaincodeVersion: 'N/A（本地SQLite等价物）',
        nodeVersion: process.version,
        services: {},
      },
      identities: { ...ALIAS },
      inputDigest: sha256Hex(JSON.stringify(round)),
      businessIds: {
        taskId: ids.taskId, grantId: ids.grantId, planId: ids.planId,
        approvalId, requestId: ids.requestId, permitId: issued.permit.permitId,
        executionId: consumed.execution.executionId, orderId: consumed.order.orderId, evidenceId,
      },
      txIds,
      commit: { status: 'VALID', txId: txIds.consume, local: true },
      budgetUsed: grantAfter.budgetUsed,
      orderCount: counts.orders,
      supplierBusinessCount: counts.receipts,
      timing: { commitMs: Number(commitMs.toFixed(3)), e2eMs: Date.parse(finishedAt) - Date.parse(startedAt) },
      startedAt,
      finishedAt,
      passed: failedAssertions.length === 0 && failedTx.length === 0 && probes.every((probe) => probe.ok),
      reason: failedAssertions.length === 0
        ? `T1—T7闭环通过：budgetUsed=${grantAfter.budgetUsed}，订单${counts.orders}，接单${counts.receipts}，重放同executionId，6项负向探针均按预期拒绝`
        : `断言失败：${failedAssertions.join('，')}`,
      notes: `${ACTIVE_FREEZE ? `正式样本（${ACTIVE_FREEZE.release}，源码 ${ACTIVE_FREEZE.sourceCommit.slice(0, 7)}）` : '预跑（formal=false），不计正式样本'}；A组不连Fabric；持久库=${join('artifacts', batch, caseId, prefix, 'db.sqlite')}；六类证据见 evidence.json。探针：${probes.map((probe) => `${probe.label}=${probe.actual}`).join('；')}`,
      notApplicable: ['三组织独立账本', '共同背书', '排序服务', '链上提交延迟'],
    });

    writeFileSync(join(dir, 'request.json'), JSON.stringify({ task, planSnapshot, quoteRefs, ids }, null, 2));
    writeFileSync(join(dir, 'response.json'), JSON.stringify({
      issued, consumed, replayed, confirmed, confirmedAgain, evidence, grantAfter, permitAfter, orderAfter,
    }, null, 2));
    writeFileSync(join(dir, 'commit.json'), JSON.stringify({ txIds, steps, probes, counts }, null, 2));
    writeFileSync(join(dir, 'env.json'), JSON.stringify({
      node: process.version, platform: process.platform, dbPath, schema: 'tests/db-baseline/schema.sql', mode: 'db-baseline',
      formal: Boolean(ACTIVE_FREEZE), freeze: freezeFingerprint(ACTIVE_FREEZE),
    }, null, 2));
    const resultPath = join(REPO_ROOT, resultRelPath(batch, caseId, prefix));
    writeFileSync(resultPath, JSON.stringify(result, null, 2));
    // 六类证据：正常、错误输入、无权调用、同输入重试、冲突输入、依赖故障。
    const pick = (labels) => probes.filter((probe) => labels.some((label) => probe.label.includes(label)));
    writeFileSync(join(dir, 'evidence.json'), JSON.stringify({
      '正常': steps.filter((item) => item.ok).map((item) => `${item.name} ok`),
      '错误输入': pick(['数量为0']),
      '无权调用': pick(['agent调用发证', '非供应商']),
      '同输入重试': ['T4.issuePermit.retry', 'T5.consume.retry', 'T6.confirmOrder.retry']
        .map((name) => ({ step: name, ok: steps.some((item) => item.name === name && item.ok) })),
      '冲突输入': pick(['改金额', '改预算', '换approvalId', '金额与快照不符']),
      '依赖故障': pick(['schema缺失']),
    }, null, 2));

    const verdict = result.passed ? 'PASS' : 'FAIL';
    console.log(`  ${verdict}  ${prefix}  budgetUsed=${result.budgetUsed}  orders=${result.orderCount}  receipts=${result.supplierBusinessCount}  commitMs=${result.timing.commitMs}  e2eMs=${result.timing.e2eMs}`);
    if (!result.passed) {
      console.log(`        失败断言: ${failedAssertions.join('，') || '无'}`);
      for (const probe of probes.filter((item) => !item.ok)) {
        console.log(`        探针 ${probe.label}: 期望 ${probe.expected}，实际 ${probe.actual}`);
      }
    }
    return result.passed;
  } finally {
    engine.close();
    // 持久库保留在 artifacts/<批次>/<caseId>/<prefix>/db.sqlite，不删除；前缀唯一性阻止复用。
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  ACTIVE_FREEZE = args.freeze ?? null;
  const fixture = JSON.parse(readFileSync(join(REPO_ROOT, 'shared', 'fixtures', 'procurement-v1.json'), 'utf8'));
  mkdirSync(DB_DIR, { recursive: true });
  const short = batchShort(args.batch);
  console.log(`A组 ${args.caseId} 批次 ${args.batch} 共 ${args.rounds} 轮（formal=${Boolean(ACTIVE_FREEZE)}${ACTIVE_FREEZE ? `，冻结 ${ACTIVE_FREEZE.release}` : '，不计正式样本'}）`);
  let passed = 0;
  for (let index = 1; index <= args.rounds; index += 1) {
    const prefix = `${short}-cp-db-001-${String(index).padStart(3, '0')}`;
    try {
      if (runRound({ fixture, prefix, batch: args.batch, caseId: args.caseId, keepDb: args.keepDb })) passed += 1;
    } catch (error) {
      console.log(`  FAIL  ${prefix}  ${error.code ? `[${error.code}] ` : ''}${error.message}`);
    }
  }
  const failed = args.rounds - passed;
  console.log(`\n合计 ${args.rounds} 轮：通过 ${passed}，失败 ${failed}`);
  console.log(`结果目录：artifacts/${args.batch}/${args.caseId}/<runPrefix>/`);
  if (failed > 0) process.exit(1);
}

main();
