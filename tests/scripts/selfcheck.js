#!/usr/bin/env node
// 9号 D1—2 自测入口：复算契约摘要、检查输入隔离、校验用例索引与结果记录结构、核对A组结构。
// 只做静态与算法自检，不调用任何服务；未接通的服务不在这里假装通过。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

// Windows 检出会把文本转成 CRLF；解析 Markdown 表格前先规范化，避免 `$` 锚定失效。
const readText = (path) => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');

import {
  sha256Hex, planHash, permitId, executionId, orderId, payloadHash, confirmationId,
} from '../lib/hash.js';
import {
  buildRound, makeConcurrentRequestIds, makeIterationIds, makeRunIds, assertPrefixUnused,
  findFixtureLeftovers, FIXTURE_PREFIX,
} from '../lib/ids.js';
import {
  buildResult, emptyResult, validateResult, MODES,
} from '../lib/record.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const TESTS_ROOT = resolve(HERE, '..');
const REPO_ROOT = resolve(TESTS_ROOT, '..');

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log(`  PASS  ${name}`);
  } catch (error) {
    results.push({ name, ok: false, message: error.message });
    console.log(`  FAIL  ${name}`);
    console.log(`        ${String(error.message).split('\n').join('\n        ')}`);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) throw new Error(`${label}: 实际 ${actual} ≠ 期望 ${expected}`);
}

function assertThrows(fn, expectedFragment, label) {
  try {
    fn();
  } catch (error) {
    if (!String(error.message).includes(expectedFragment)) {
      throw new Error(`${label}: 抛错信息不含“${expectedFragment}”，实际: ${error.message}`);
    }
    return;
  }
  throw new Error(`${label}: 期望抛错但通过了`);
}

const fixturePath = join(REPO_ROOT, 'shared', 'fixtures', 'procurement-v1.json');
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));

// ---------------------------------------------------------------- §1 摘要复算
console.log('\n[1] 契约摘要与确定性ID复算（对照 api-contract.md 样例）');
const fixturePlanHash = planHash(fixture.planSnapshot);
const fixturePermitId = permitId('demo01_approval');
const fixturePayloadHash = payloadHash({
  permitId: fixturePermitId,
  planHash: fixturePlanHash,
  supplierId: 'supplier_01',
  amount: 190000,
  action: 'CREATE_ORDER',
});
const fixtureExecutionId = executionId('x509::CN=orgp-agent-01::CN=orgp-ca', 'demo01_request');
const fixtureOrderId = orderId(fixtureExecutionId);

check('planHash 与 shared/fixtures 的 expected.planHash 一致', () => {
  assertEqual(fixturePlanHash, fixture.expected.planHash, 'planHash');
});
check('permitId 与契约 C5 样例一致', () => {
  assertEqual(fixturePermitId, 'p_0ea6dfa817a604c06a60ee56c903cd76dfb3d266e5f5333659bd52a3af0fa7f6', 'permitId');
});
check('payloadHash 与契约 C6 样例一致', () => {
  assertEqual(fixturePayloadHash, '82a0b5c2f53757360229f1b1ea328ad10673cbb098821d11d0ba112b6394d053', 'payloadHash');
});
check('executionId 与契约 C6 样例一致', () => {
  assertEqual(fixtureExecutionId, 'e_785863373cab6eedf90f6ad1a0bd3d9e9b89870c92ae757709280f939d688077', 'executionId');
});
check('orderId 与契约 C6 样例一致', () => {
  assertEqual(fixtureOrderId, 'o_fd35f3ef7f13bb909d1afea05593cb6e0d0a4c5ec9d99bece2f754b505bb7cb4', 'orderId');
});
check('confirmationId 与契约 C10 样例一致（对 orderId 原文求摘要）', () => {
  assertEqual(confirmationId(fixtureOrderId), 'c_48ba1150ee4f9479a2487f98e63f584a5cd792c5e0a566efa46cf4cc29249683', 'confirmationId');
});
check('摘要对非安全整数拒绝计算', () => {
  assertThrows(() => planHash({ ...fixture.planSnapshot, amount: 1.5 }), '非安全整数', '小数金额');
  assertThrows(() => planHash({ ...fixture.planSnapshot, amount: 2 ** 60 }), '非安全整数', '超范围金额');
});
check('PlanSnapshot 缺字段时拒绝计算，不静默补值', () => {
  const broken = { ...fixture.planSnapshot };
  delete broken.deliveryDays;
  assertThrows(() => planHash(broken), '缺字段', '缺 deliveryDays');
});
check('PlanSnapshot 含未定义字段时拒绝计算（契约“仅允许以下字段”）', () => {
  const extra = { ...fixture.planSnapshot, hiddenDiscount: 1000 };
  assertThrows(() => planHash(extra), '未定义字段', '夹带 hiddenDiscount');
});

// ------------------------------------------------------------ §2 输入隔离
console.log('\n[2] 输入隔离与编号复用拦截');
const round = buildRound(fixture, 'f1-cp-loop-001-001');
check('替换后不残留 fixture 前缀', () => {
  assertEqual(findFixtureLeftovers(round).length, 0, '残留路径数');
});
check('Task 与 PlanSnapshot 的 taskId/grantId 同步替换', () => {
  assertEqual(round.task.taskId, round.ids.taskId, 'task.taskId');
  assertEqual(round.planSnapshot.taskId, round.ids.taskId, 'snapshot.taskId');
  assertEqual(round.planSnapshot.grantId, round.ids.grantId, 'snapshot.grantId');
});
check('替换后重算 planHash，不沿用 fixture 旧值', () => {
  assert(round.expected.planHash !== fixture.expected.planHash, 'planHash 未变化说明仍在用旧摘要');
  assertEqual(round.expected.planHash, planHash(round.planSnapshot), '重算值');
});
check('报价保持 supplier_01 固定 A—D，不随前缀改名', () => {
  assertEqual(round.quotes.length, 4, '报价条数');
  assert(round.quotes.every((quote) => quote.supplierId === 'supplier_01'), '报价供应商被改写');
});
check('同轮并发 requestId 互不相同且数量为10', () => {
  const ids = makeConcurrentRequestIds('f1-cp-conc-001-001', 10);
  assertEqual(new Set(ids).size, 10, '唯一数');
  assertEqual(ids[0], 'f1-cp-conc-001-001_request_1', '首个 requestId');
});
check('多凭证轮次只给方案/审批/请求加序号，任务与授权编号不变', () => {
  const base = makeRunIds('f1-cp-budg-001-001');
  const iterations = [1, 2, 3].map((index) => makeIterationIds('f1-cp-budg-001-001', index));
  assertEqual(new Set(iterations.map((item) => item.approvalId)).size, 3, '审批编号唯一数');
  for (const iteration of iterations) {
    assert(iteration.approvalId !== base.approvalId, '多凭证轮次不得复用基础审批编号');
    assert(iteration.planId.startsWith(base.planId), '方案编号应沿用本轮前缀');
  }
  // 同一Grant下的三个凭证必须共享同一次 buildRound 的 taskId/grantId。
  const round = buildRound(fixture, 'f1-cp-budg-001-001');
  assertEqual(round.ids.grantId, base.grantId, '授权编号');
});
check('并发requestId与多凭证requestId不会碰撞', () => {
  const concurrent = makeConcurrentRequestIds('f1-cp-budg-001-001', 10);
  const iterations = [1, 2, 3].map((index) => makeIterationIds('f1-cp-budg-001-001', index).requestId);
  for (const id of iterations) assert(!concurrent.includes(id), `requestId 碰撞: ${id}`);
});
check('非法 runPrefix 被拒绝', () => {
  assertThrows(() => buildRound(fixture, '-bad'), 'runPrefix 非法', '前导短横线');
  assertThrows(() => buildRound(fixture, 'has space'), 'runPrefix 非法', '含空格');
});
check('已存在的 runPrefix 目录被拦下（禁止复用编号）', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cp-artifacts-'));
  try {
    assertPrefixUnused('f1-cp-loop-001-002', tempRoot);
    mkdirSync(join(tempRoot, 'formal-01', 'CP-LOOP-001', 'f1-cp-loop-001-002'), { recursive: true });
    assertThrows(
      () => assertPrefixUnused('f1-cp-loop-001-002', tempRoot),
      '已被使用',
      '复用编号',
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
check('漏替换的输入能被检出（含 fixture 前缀即失败）', () => {
  const hits = findFixtureLeftovers(fixture.task);
  assert(hits.includes('$.taskId'), `未检出 ${FIXTURE_PREFIX} 残留: ${hits.join(',')}`);
});

// ---------------------------------------------------------- §3 用例索引
console.log('\n[3] 用例索引与固定样本量');
const casesDoc = JSON.parse(readFileSync(join(TESTS_ROOT, 'cases', 'cases.json'), 'utf8'));
const caseById = new Map(casesDoc.cases.map((item) => [item.caseId, item]));

check('caseId 唯一且符合命名规则', () => {
  assertEqual(caseById.size, casesDoc.cases.length, '唯一 caseId 数');
  for (const item of casesDoc.cases) {
    assert(/^CP-[A-Z]+-\d{3}$/.test(item.caseId), `命名不合规: ${item.caseId}`);
  }
});
check('每条用例都有判定、责任人、模式、轮数', () => {
  for (const item of casesDoc.cases) {
    for (const key of ['title', 'source', 'judgment', 'owner', 'mode', 'rounds']) {
      assert(item[key] !== undefined && item[key] !== '', `${item.caseId} 缺 ${key}`);
    }
    assert(MODES.includes(item.mode), `${item.caseId} mode 非法: ${item.mode}`);
  }
});
check('轮数与 handoff §8 固定样本量一致', () => {
  const rules = casesDoc.sampleRules;
  const closedLoop = casesDoc.cases.filter((item) => item.caseId === 'CP-LOOP-001');
  assertEqual(closedLoop.length, 1, '闭环用例数');
  assertEqual(closedLoop[0].rounds, rules.nonAiClosedLoopRounds, '闭环轮数');
  assertEqual(caseById.get('CP-DB-001').rounds, rules.dbBaselineRounds, 'A组轮数');
  assertEqual(caseById.get('CP-CONC-001').rounds, rules.samePermitConcurrentRounds, '并发轮数');
  assertEqual(caseById.get('CP-CONC-001').requestsPerRound, rules.samePermitConcurrentRequestsPerRound, '每轮请求数');
  assertEqual(caseById.get('CP-BUDG-001').rounds, rules.budgetConcurrentRounds, '预算并发轮数');
  assertEqual(caseById.get('CP-BUDG-001').permitsPerRound, rules.budgetConcurrentPermitsPerRound, '每轮凭证数');
  for (const id of ['CP-AI-001', 'CP-AI-002', 'CP-AI-003']) {
    assertEqual(caseById.get(id).rounds, rules.aiPerScenarioRounds, `${id} 轮数`);
  }
  const special = new Set(['CP-LOOP-001', 'CP-DB-001', 'CP-CONC-001', 'CP-BUDG-001', 'CP-AI-001', 'CP-AI-002', 'CP-AI-003']);
  for (const item of casesDoc.cases) {
    if (!special.has(item.caseId)) {
      assertEqual(item.rounds, rules.securityAndRecoveryMinRounds, `${item.caseId} 轮数`);
    }
  }
});
check('正式样本合计与 case-index.md 声明一致（176轮）', () => {
  const total = casesDoc.cases.reduce((sum, item) => sum + item.rounds, 0);
  assertEqual(total, 176, '合计轮数');
  const index = readText(join(TESTS_ROOT, 'cases', 'case-index.md'));
  assert(index.includes('= 176'), 'case-index.md 未声明 176 轮');
});
check('case-index.md 表格与 cases.json 的用例集合一致', () => {
  const index = readText(join(TESTS_ROOT, 'cases', 'case-index.md'));
  const listed = new Set(
    index.split('\n')
      .filter((line) => line.startsWith('| CP-'))
      .map((line) => line.split('|')[1].trim()),
  );
  for (const item of casesDoc.cases) {
    assert(listed.has(item.caseId), `case-index.md 缺 ${item.caseId}`);
  }
  for (const id of listed) {
    assert(caseById.has(id), `case-index.md 多出未登记用例 ${id}`);
  }
});
check('只有A组使用 db-baseline 模式', () => {
  for (const item of casesDoc.cases) {
    if (item.mode === 'db-baseline') assertEqual(item.caseId, 'CP-DB-001', '非A组用例');
  }
});

// ------------------------------------------------------- §4 结果记录结构
console.log('\n[4] 结果JSON结构与反造假规则');
const goodRecord = {
  caseId: 'CP-LOOP-001',
  runId: 'f1-cp-loop-001-001',
  batchId: 'formal-01',
  mode: 'real',
  formal: true,
  environment: {
    fabricVersion: '2.5.x',
    chaincodeVersion: '1.0.0',
    nodeVersion: process.version,
    services: { procurement: { baseUrl: 'http://localhost:3101', mode: 'real' } },
  },
  identities: {
    supervisor: 'orgp-supervisor', agent: 'orgp-agent-01',
    supplier: 'orgs-supplier-01', auditor: 'orga-auditor',
  },
  inputDigest: sha256Hex(JSON.stringify(round)),
  businessIds: {
    taskId: round.ids.taskId, grantId: round.ids.grantId, planId: round.ids.planId,
    approvalId: round.ids.approvalId, requestId: round.ids.requestId, permitId: fixturePermitId,
  },
  txIds: { consume: 'example_consume_tx' },
  commit: { status: 'VALID', txId: 'example_consume_tx', validationCode: 'VALID' },
  budgetUsed: 190000,
  orderCount: 1,
  supplierBusinessCount: 1,
  timing: { commitMs: 1200, e2eMs: 8000 },
  startedAt: '2026-12-13T06:00:00Z',
  finishedAt: '2026-12-13T06:00:08Z',
  passed: true,
  reason: '八步闭环全部取得VALID，预算与订单数符合预期',
};

check('合规 real 记录通过校验', () => {
  buildResult(goodRecord);
});
check('mock 结果不得伪造 VALID', () => {
  const bad = { ...goodRecord, mode: 'mock', formal: false };
  const errors = validateResult(bad);
  assert(errors.some((item) => item.includes('mock 结果不得伪造 VALID')), errors.join('; '));
});
check('mock 结果不得计入正式样本', () => {
  const bad = { ...goodRecord, mode: 'mock', commit: { status: 'NOT_SUBMITTED' } };
  const errors = validateResult(bad);
  assert(errors.some((item) => item.includes('不得计入正式样本')), errors.join('; '));
});
check('UNKNOWN 未标 undetermined 被拒绝', () => {
  const bad = { ...goodRecord, commit: { status: 'UNKNOWN', txId: 'example_consume_tx' } };
  const errors = validateResult(bad);
  assert(errors.some((item) => item.includes('undetermined=true')), errors.join('; '));
});
check('undetermined 轮次不能判通过', () => {
  const bad = {
    ...goodRecord, undetermined: true,
    commit: { status: 'UNKNOWN', txId: 'example_consume_tx' },
  };
  const errors = validateResult(bad);
  assert(errors.some((item) => item.includes('不能判定为通过')), errors.join('; '));
});
check('INVALID 必须带原验证码', () => {
  const bad = { ...goodRecord, commit: { status: 'INVALID' } };
  const errors = validateResult(bad);
  assert(errors.some((item) => item.includes('validationCode')), errors.join('; '));
});
check('凭据类字段被拒绝入库', () => {
  const bad = { ...goodRecord, accessToken: 'abc' };
  const errors = validateResult(bad);
  assert(errors.some((item) => item.includes('凭据')), errors.join('; '));
});
check('结果记录中的 Bearer 令牌被识别', () => {
  const bad = { ...goodRecord, notes: 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9abcdefgh' };
  const errors = validateResult(bad);
  assert(errors.some((item) => item.includes('疑似包含凭据')), errors.join('; '));
});
const dbRound = buildRound(fixture, 'f1-cp-db-001-001');
const dbRecord = {
  ...goodRecord,
  caseId: 'CP-DB-001',
  runId: 'f1-cp-db-001-001',
  mode: 'db-baseline',
  environment: { ...goodRecord.environment, services: {} },
  businessIds: {
    taskId: dbRound.ids.taskId,
    grantId: dbRound.ids.grantId,
    planId: dbRound.ids.planId,
    approvalId: dbRound.ids.approvalId,
    requestId: dbRound.ids.requestId,
    permitId: fixturePermitId,
  },
  inputDigest: sha256Hex(JSON.stringify(dbRound)),
  txIds: { create: 'local-0001', consume: 'local-0002' },
  commit: { status: 'VALID', txId: 'local-0002', local: true },
};
check('A组合规记录：无HTTP服务也能通过校验，交易号local-且commit.local=true', () => {
  buildResult(dbRecord);
});
check('A组记录冒用链上交易号被拒绝', () => {
  const bad = {
    ...dbRecord,
    txIds: { consume: 'example_consume_tx' },
    commit: { status: 'VALID', txId: 'example_consume_tx', local: true },
  };
  const errors = validateResult(bad);
  assert(errors.some((item) => item.includes('local- 开头')), errors.join('; '));
});
check('A组 commit.txId 冒用链上交易号被拒绝', () => {
  const bad = { ...dbRecord, commit: { ...dbRecord.commit, txId: 'example_consume_tx' } };
  const errors = validateResult(bad);
  assert(errors.some((item) => item.includes('commit.txId 必须以 local- 开头')), errors.join('; '));
});
check('健康检查轮可以没有业务ID（无提交）', () => {
  buildResult({
    ...goodRecord,
    caseId: 'CP-HEALTH-001',
    runId: 'f1-cp-health-001-001',
    businessIds: {},
    txIds: {},
    environment: {
      ...goodRecord.environment,
      services: {
        procurement: { baseUrl: 'http://127.0.0.1:3101', mode: 'mock' },
        supplier: { baseUrl: 'http://127.0.0.1:3102', mode: 'mock' },
      },
    },
    commit: { status: 'NOT_SUBMITTED' },
    reason: '四服务 health 均返回 mock 与 NOT_CONFIGURED，未发生提交',
  });
});
check('有VALID提交却没有业务ID被拒绝', () => {
  const bad = {
    ...goodRecord,
    caseId: 'CP-HEALTH-001',
    runId: 'f1-cp-health-001-002',
    businessIds: {},
    commit: { status: 'VALID', txId: 'example_consume_tx' },
  };
  const errors = validateResult(bad);
  assert(errors.some((item) => item.includes('至少一个业务ID')), errors.join('; '));
});
check('空模板未填完时不能通过校验', () => {
  const draft = emptyResult({ caseId: 'CP-LOOP-001', runId: 'f1-cp-loop-001-009', batchId: 'formal-01', mode: 'real' });
  const errors = validateResult(draft);
  assert(errors.length > 0, '空模板不应通过');
  assert(errors.some((item) => item.includes('inputDigest')), '未提示 inputDigest');
});
check('finishedAt 早于 startedAt 被拒绝', () => {
  const bad = { ...goodRecord, finishedAt: '2026-12-13T05:00:00Z' };
  const errors = validateResult(bad);
  assert(errors.some((item) => item.includes('finishedAt 不能早于')), errors.join('; '));
});
check('未知顶层字段被拒绝（防拼写错误静默通过）', () => {
  const bad = { ...goodRecord, budgetUesd: 190000 };
  const errors = validateResult(bad);
  assert(errors.some((item) => item.includes('未知字段 budgetUesd')), errors.join('; '));
});

// ------------------------------------------------------- §5 A组结构核对
console.log('\n[5] 数据库A组结构核对（仅检查结构存在，未实际建库）');
const schemaSql = readFileSync(join(TESTS_ROOT, 'db-baseline', 'schema.sql'), 'utf8');
check('关键唯一约束存在：一审批一凭证、请求幂等、唯一接单', () => {
  assert(/approval_id\s+TEXT NOT NULL UNIQUE/.test(schemaSql), 'permits.approval_id 唯一缺失');
  assert(/UNIQUE \(caller_identity, request_id\)/.test(schemaSql), '执行请求幂等键缺失');
  assert(/CREATE TABLE supplier_receipts[\s\S]*order_id\s+TEXT PRIMARY KEY/.test(schemaSql), '唯一接单主键缺失');
  assert(/UNIQUE \(identity, action, idempotency_key\)/.test(schemaSql), 'Operation 幂等键缺失');
});
check('预算与状态约束存在，且交易号只能是 local-', () => {
  assert(/CHECK \(budget_used <= budget_limit\)/.test(schemaSql), '预算上限缺失');
  assert(/status IN \('Active', 'Revoked'\)/.test(schemaSql), '授权状态缺失');
  assert((schemaSql.match(/LIKE 'local-%'/g) ?? []).length >= 5, 'local- 交易号约束不足');
});

// --------------------------------------------------- §6 A组DDL与约束实测
console.log('\n[6] 数据库A组DDL与关键约束（内存库执行，不留文件）');
let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  DatabaseSync = null;
}

const NOW = '2026-12-13T00:00:00Z';
function freshDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(schemaSql);
  return db;
}
function seedTaskAndGrant(db) {
  db.prepare(`INSERT INTO tasks VALUES ('t1','g1','orgp-supervisor','采购十个键盘','keyboard',10,200000,3,24,'FASTEST_DELIVERY',?)`).run(NOW);
  db.prepare(`INSERT INTO grants VALUES ('g1','t1','orgp-supervisor','orgp-agent-01','["supplier_01"]','["CREATE_ORDER"]',200000,0,'v1','Active','local-0001',NULL,?)`).run(NOW);
}
const HASH = 'a'.repeat(64);
// 真实快照形状：金额一致性 CHECK 要求 approvals/orders.amount 等于快照 amount。
const SNAP_JSON = JSON.stringify({
  schemaVersion: 1, taskId: 't1', grantId: 'g1', quoteId: 'quote_C', quoteVersion: 'v1',
  supplierId: 'supplier_01', productId: 'keyboard', quantity: 10, unitPrice: 19000,
  amount: 190000, deliveryDays: 2, warrantyMonths: 24,
});
const QUOTE_REFS = JSON.stringify([{ quoteId: 'quote_C', quoteVersion: 'v1' }]);

// 一次事务内写出 approval→permit→execution→order，供后续约束探针复用。
function seedOrder(db) {
  seedTaskAndGrant(db);
  db.prepare(`INSERT INTO plans VALUES ('plan1','t1','g1',?,?, '合格', ?, 'PendingApproval', ?)`).run(SNAP_JSON, HASH, QUOTE_REFS, NOW);
  db.prepare(`INSERT INTO approvals VALUES ('approval1','g1',?,?,'supplier_01',190000,'orgp-supervisor','','Approved','local-0002',NULL,?)`).run(SNAP_JSON, HASH, NOW);
  db.prepare(`INSERT INTO permits VALUES ('p1','approval1','g1','orgp-agent-01','supplier_01','CREATE_ORDER',?,190000,'','Active','local-0003',NULL,?)`).run(HASH, NOW);
  db.exec('BEGIN IMMEDIATE');
  db.prepare(`INSERT INTO executions VALUES ('e1','o1','r1','orgp-agent-01',?,'p1','g1','approval1',?,'local-0004',?)`).run(HASH, HASH, NOW);
  db.prepare(`INSERT INTO orders VALUES ('o1','e1','p1','supplier_01',?,?,190000,'PendingSupplier',NULL,NULL,NULL,'local-0004',?)`).run(SNAP_JSON, HASH, NOW);
  db.exec('COMMIT');
}

if (!DatabaseSync) {
  console.log('  SKIP  node:sqlite 不可用，A组DDL实测待验证（写入D3—5待办）');
} else {
  check('DDL可执行并建出11张业务表', () => {
    const db = freshDb();
    const row = db.prepare("SELECT count(*) AS c FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get();
    assertEqual(row.c, 11, '表数量');
    db.close();
  });
  check('授权预算与任务不一致时被触发器拒绝', () => {
    const db = freshDb();
    db.prepare(`INSERT INTO tasks VALUES ('t1','g1','orgp-supervisor','需求','keyboard',10,200000,3,24,'FASTEST_DELIVERY',?)`).run(NOW);
    let caught = null;
    try {
      db.prepare(`INSERT INTO grants VALUES ('g1','t1','orgp-supervisor','orgp-agent-01','["supplier_01"]','["CREATE_ORDER"]',100000,0,'v1','Active','local-0001',NULL,?)`).run(NOW);
    } catch (error) {
      caught = error;
    }
    assert(caught, '预算不一致却写入成功');
    db.close();
  });
  check('预算超限更新被CHECK拒绝（条件更新的最终防线）', () => {
    const db = freshDb();
    seedTaskAndGrant(db);
    let caught = null;
    try {
      db.prepare("UPDATE grants SET budget_used = 300000 WHERE grant_id='g1'").run();
    } catch (error) {
      caught = error;
    }
    assert(caught, '超预算写入成功');
    db.close();
  });
  check('同一审批重复发证被唯一约束拒绝（一审批一凭证）', () => {
    const db = freshDb();
    seedTaskAndGrant(db);
    db.prepare(`INSERT INTO plans VALUES ('plan1','t1','g1',?,?, '合格', ?, 'PendingApproval', ?)`)
      .run(SNAP_JSON, HASH, QUOTE_REFS, NOW);
    db.prepare(`INSERT INTO approvals VALUES ('approval1','g1',?,?,'supplier_01',190000,'orgp-supervisor','','Approved','local-0002',NULL,?)`)
      .run(SNAP_JSON, HASH, NOW);
    const insertPermit = (permitId) => db.prepare(
      `INSERT INTO permits VALUES (?, 'approval1','g1','orgp-agent-01','supplier_01','CREATE_ORDER',?,190000,'','Active','local-0003',NULL,?)`,
    ).run(permitId, 'a'.repeat(64), NOW);
    insertPermit('p_first');
    let caught = null;
    try {
      insertPermit('p_second');
    } catch (error) {
      caught = error;
    }
    assert(caught, '同一审批发出了第二张凭证');
    db.close();
  });
  check('父授权撤销后发证被触发器拒绝', () => {
    const db = freshDb();
    seedTaskAndGrant(db);
    db.prepare("UPDATE grants SET status='Revoked', updated_tx_id='local-0009' WHERE grant_id='g1'").run();
    db.prepare(`INSERT INTO approvals VALUES ('approval1','g1',?,?,'supplier_01',190000,'orgp-supervisor','','Approved','local-0002',NULL,?)`)
      .run(SNAP_JSON, HASH, NOW);
    let caught = null;
    try {
      db.prepare(`INSERT INTO permits VALUES ('p1','approval1','g1','orgp-agent-01','supplier_01','CREATE_ORDER',?,190000,'','Active','local-0003',NULL,?)`)
        .run(HASH, NOW);
    } catch (error) {
      caught = error;
    }
    assert(caught, '撤销后的授权仍发出凭证');
    db.close();
  });
  check('execution与order可在同一事务内互相引用写入（可延迟外键）', () => {
    const db = freshDb();
    seedOrder(db);
    const counts = db.prepare('SELECT (SELECT count(*) FROM executions) AS e, (SELECT count(*) FROM orders) AS o').get();
    assertEqual(counts.e, 1, 'execution数');
    assertEqual(counts.o, 1, 'order数');
    db.close();
  });
  check('订单金额与批准快照不一致被拒绝', () => {
    const db = freshDb();
    seedTaskAndGrant(db);
    db.prepare(`INSERT INTO approvals VALUES ('approval1','g1',?,?,'supplier_01',190000,'orgp-supervisor','','Approved','local-0002',NULL,?)`)
      .run(SNAP_JSON, HASH, NOW);
    db.prepare(`INSERT INTO permits VALUES ('p1','approval1','g1','orgp-agent-01','supplier_01','CREATE_ORDER',?,190000,'','Active','local-0003',NULL,?)`)
      .run(HASH, NOW);
    db.exec('BEGIN IMMEDIATE');
    db.prepare(`INSERT INTO executions VALUES ('e1','o1','r1','orgp-agent-01',?,'p1','g1','approval1',?,'local-0004',?)`)
      .run(HASH, HASH, NOW);
    let caught = null;
    try {
      db.prepare(`INSERT INTO orders VALUES ('o1','e1','p1','supplier_01',?,?,180000,'PendingSupplier',NULL,NULL,NULL,'local-0004',?)`)
        .run(SNAP_JSON, HASH, NOW);
    } catch (error) {
      caught = error;
    }
    db.exec('ROLLBACK');
    assert(caught, '订单金额180000与快照190000不一致却写入成功');
    db.close();
  });
  check('Confirmed订单缺confirm_tx_id被拒绝（确认三字段必须齐全）', () => {
    const db = freshDb();
    seedOrder(db);
    let caught = null;
    try {
      db.prepare(`UPDATE orders SET status='Confirmed', confirmation_id='c_test', supplier_identity='orgs-supplier-01' WHERE order_id='o1'`).run();
    } catch (error) {
      caught = error;
    }
    assert(caught, '缺 confirmTxId 仍被标记为Confirmed');
    db.close();
  });
  check('quote_refs超过20条被拒绝', () => {
    const db = freshDb();
    seedTaskAndGrant(db);
    const tooMany = JSON.stringify(Array.from({ length: 21 }, (_, index) => ({ quoteId: `q${index}`, quoteVersion: 'v1' })));
    let caught = null;
    try {
      db.prepare(`INSERT INTO plans VALUES ('plan1','t1','g1',?,?, '合格', ?, 'PendingApproval', ?)`).run(SNAP_JSON, HASH, tooMany, NOW);
    } catch (error) {
      caught = error;
    }
    assert(caught, '21条 quoteRefs 写入成功');
    db.close();
  });
  check('凭证金额与审批不一致被拒绝', () => {
    const db = freshDb();
    seedTaskAndGrant(db);
    db.prepare(`INSERT INTO approvals VALUES ('approval1','g1',?,?,'supplier_01',190000,'orgp-supervisor','','Approved','local-0002',NULL,?)`)
      .run(SNAP_JSON, HASH, NOW);
    let caught = null;
    try {
      db.prepare(`INSERT INTO permits VALUES ('p1','approval1','g1','orgp-agent-01','supplier_01','CREATE_ORDER',?,180000,'','Active','local-0003',NULL,?)`)
        .run(HASH, NOW);
    } catch (error) {
      caught = error;
    }
    assert(caught, '凭证金额180000与审批190000不一致却写入成功');
    db.close();
  });
  check('凭证身份与授权绑定不一致被拒绝', () => {
    const db = freshDb();
    seedTaskAndGrant(db);
    db.prepare(`INSERT INTO approvals VALUES ('approval1','g1',?,?,'supplier_01',190000,'orgp-supervisor','','Approved','local-0002',NULL,?)`)
      .run(SNAP_JSON, HASH, NOW);
    let caught = null;
    try {
      db.prepare(`INSERT INTO permits VALUES ('p1','approval1','g1','orgp-agent-02','supplier_01','CREATE_ORDER',?,190000,'','Active','local-0003',NULL,?)`)
        .run(HASH, NOW);
    } catch (error) {
      caught = error;
    }
    assert(caught, '非绑定身份的凭证写入成功');
    db.close();
  });
  check('已消费凭证不能撤销（INVALID_STATE）', () => {
    const db = freshDb();
    seedTaskAndGrant(db);
    db.prepare(`INSERT INTO approvals VALUES ('approval1','g1',?,?,'supplier_01',190000,'orgp-supervisor','','Approved','local-0002',NULL,?)`)
      .run(SNAP_JSON, HASH, NOW);
    db.prepare(`INSERT INTO permits VALUES ('p1','approval1','g1','orgp-agent-01','supplier_01','CREATE_ORDER',?,190000,'','Consumed','local-0003',NULL,?)`)
      .run(HASH, NOW);
    let caught = null;
    try {
      db.prepare("UPDATE permits SET status='Revoked' WHERE permit_id='p1'").run();
    } catch (error) {
      caught = error;
    }
    assert(caught, '已消费凭证被撤销');
    db.close();
  });
}

// ----------------------------------------------- §7 仓库现状与就绪度漂移
console.log('\n[7] 仓库现状与用例就绪度（防止文档与代码脱节）');
const READINESS = casesDoc.readinessRules.enum;
const READINESS_LABELS = {
  'ready-local': '本地',
  'ready-mock': '可mock',
  'ready-real': '可real',
  'blocked-approval': '待审批',
  'blocked-chaincode': '待链码',
  'blocked-real-orgs': '待OrgS/OrgA',
  'pending-real-run': '待实跑',
};
const readinessCount = Object.fromEntries(READINESS.map((key) => [key, 0]));
for (const item of casesDoc.cases) readinessCount[item.readiness] = (readinessCount[item.readiness] ?? 0) + 1;

check('就绪度枚举与 cases.json 的说明一一对应', () => {
  const meaningKeys = Object.keys(casesDoc.readinessRules.meaning).sort().join(',');
  assertEqual(meaningKeys, [...READINESS].sort().join(','), '枚举与说明的键集合');
});
check('每条用例都有合法 readiness，且阻塞标记与说明一致', () => {
  for (const item of casesDoc.cases) {
    assert(READINESS.includes(item.readiness), `${item.caseId} readiness 非法: ${item.readiness}`);
    const blockedBy = (item.blockedBy ?? '').trim();
    if (item.readiness.startsWith('blocked-')) {
      assert(blockedBy.length > 0, `${item.caseId} 标为阻塞但没写 blockedBy`);
    } else {
      assert(blockedBy === '', `${item.caseId} 标为可跑却仍写 blockedBy`);
    }
  }
});
check('就绪度与仓库现状一致：chaincode/ 存在时不得再标“待链码”', () => {
  const hasChaincode = existsSync(join(REPO_ROOT, 'chaincode'));
  const stale = casesDoc.cases.filter((item) => item.readiness === 'blocked-chaincode').map((item) => item.caseId);
  if (hasChaincode) {
    assertEqual(stale.length, 0, `chaincode/ 已出现但仍标待链码：${stale.join(',')}`);
  } else {
    assert(stale.length > 0, 'chaincode/ 缺失却没有任何用例标待链码');
  }
});
check('identity-map 的6个 canonicalIdentity 与本目录 .env.example 一致', () => {
  const mapPath = join(REPO_ROOT, 'network', 'identities', 'identity-map.json');
  const map = JSON.parse(readFileSync(mapPath, 'utf8'));
  const envExample = readText(join(TESTS_ROOT, '.env.example'));
  const byAlias = new Map(map.identities.map((item) => [item.alias, item]));
  assertEqual(map.identities.length, 6, '业务身份数');
  assertEqual(byAlias.size, 6, '唯一业务身份数');
  const expected = [
    ['orgp-supervisor', 'CANONICAL_SUPERVISOR'],
    ['orgp-agent-01', 'CANONICAL_AGENT'],
    ['orgs-supplier-01', 'CANONICAL_SUPPLIER'],
    ['orgs-supplier-02', 'CANONICAL_SUPPLIER_02'],
    ['orgs-supplier-03', 'CANONICAL_SUPPLIER_03'],
    ['orga-auditor', 'CANONICAL_AUDITOR'],
  ];
  for (const [alias, envKey] of expected) {
    const identity = byAlias.get(alias);
    assert(identity, `identity-map 缺 ${alias}`);
    assert(
      envExample.includes(`${envKey}=${identity.canonicalIdentity}`),
      `${envKey} 与 identity-map 不再一致，需同步 .env.example`,
    );
  }
});
check('共享 fixture 摘要仍为契约值（变更须全队同步）', () => {
  assertEqual(
    fixture.expected.planHash,
    'da255bf5b3ca52b3057360febbfd52724a24184406b11a434c65837e5f478c46',
    'fixture planHash',
  );
});
check('case-index.md 的就绪度计数与 cases.json 一致', () => {
  const index = readText(join(TESTS_ROOT, 'cases', 'case-index.md'));
  const declared = new Map();
  for (const line of index.split('\n')) {
    const matched = line.match(/^\| (本地|可mock|可real|待审批|待链码|待OrgS\/OrgA|待实跑) \|.*\| (\d+) \|$/);
    if (matched) declared.set(matched[1], Number(matched[2]));
  }
  for (const [readiness, label] of Object.entries(READINESS_LABELS)) {
    assert(declared.has(label), `case-index.md 缺就绪度行“${label}”`);
    assertEqual(declared.get(label), readinessCount[readiness], `“${label}”计数`);
  }
});
console.log(
  `  就绪度：${Object.entries(readinessCount).map(([key, value]) => `${key}=${value}`).join(', ')}`,
);

// -------------------------------------------------------------------- 汇总
const failed = results.filter((item) => !item.ok);
console.log(`\n合计 ${results.length} 项，通过 ${results.length - failed.length} 项，失败 ${failed.length} 项`);
if (failed.length > 0) {
  console.log('\n失败明细：');
  for (const item of failed) console.log(`- ${item.name}: ${item.message}`);
  process.exit(1);
}
console.log('自测通过。注意：这只证明摘要算法、输入隔离、用例索引与记录结构符合契约，不代表任何服务闭环已验收。');
