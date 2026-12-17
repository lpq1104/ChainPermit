#!/usr/bin/env node
// 摘要交叉校验：用9号独立实现对同一快照与链上落地值逐项比对六个确定性值。
// 用法：node scripts/crosscheck-loop.js [--batch prerun-06] [--prefix p6-loop-01] [--out 自定义路径]
// 默认输出 artifacts/crosscheck/<当天>/<prefix>.json，按轮次分文件，避免新轮次覆盖旧证据。
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  planHash, permitId, executionId, orderId, payloadHash, confirmationId,
} from '../lib/hash.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const TESTS_ROOT = resolve(HERE, '..');
const REPO_ROOT = resolve(TESTS_ROOT, '..');
const PROC = 'http://127.0.0.1:3101';

function parseArgs(argv) {
  const args = { batch: 'prerun-06', prefix: 'p6-loop-01', out: null };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--batch') args.batch = argv[++index];
    else if (argv[index] === '--prefix') args.prefix = argv[++index];
    else if (argv[index] === '--out') args.out = argv[++index];
    else throw new Error(`未知参数: ${argv[index]}`);
  }
  if (!args.out) {
    const today = new Date().toISOString().slice(0, 10).replaceAll('-', '');
    args.out = `artifacts/crosscheck/${today}/${args.prefix}.json`;
  }
  return args;
}

function tokens() {
  const map = new Map();
  for (const line of readFileSync(join(REPO_ROOT, 'services', 'procurement', '.env'), 'utf8').replace(/\r\n/g, '\n').split('\n')) {
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const index = line.indexOf('=');
    map.set(line.slice(0, index), line.slice(index + 1).trim());
  }
  const sessions = JSON.parse(map.get('AUTH_SESSIONS_JSON').replace(/^'|'$/g, ''));
  const supervisor = sessions.find((item) => item.role === 'supervisor');
  const agent = sessions.find((item) => item.role === 'agent');
  return { supervisor, agent };
}

async function get(path, token) {
  const response = await fetch(PROC + path, { headers: { authorization: `Bearer ${token}` } });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : {} };
}

const args = parseArgs(process.argv.slice(2));
const runDir = join(REPO_ROOT, 'artifacts', args.batch, 'CP-LOOP-001', args.prefix);
const request = JSON.parse(readFileSync(join(runDir, 'request.json'), 'utf8'));
const responses = JSON.parse(readFileSync(join(runDir, 'response.json'), 'utf8'));
const ids = request.ids;
const snapshot = responses.plan?.json?.data?.planSnapshot;
if (!snapshot) throw new Error('响应里没有 planSnapshot，无法复算');

const { supervisor, agent } = tokens();
const approval = await get(`/api/v1/approvals/${ids.approvalId}`, supervisor.token);
const permit = await get(`/api/v1/permits/${ids.permitId}`, supervisor.token);
const execution = await get(`/api/v1/executions/${ids.executionId}`, supervisor.token);
const order = await get(`/api/v1/orders/${ids.orderId}`, supervisor.token);

const approvalData = approval.json?.data ?? {};
const executionData = execution.json?.data?.execution ?? {};
const orderData = order.json?.data ?? {};

const mine = {
  planHash: planHash(snapshot),
  permitId: permitId(ids.approvalId),
  payloadHash: payloadHash({
    permitId: ids.permitId, planHash: planHash(snapshot),
    supplierId: snapshot.supplierId, amount: snapshot.amount, action: 'CREATE_ORDER',
  }),
  executionId: executionId(agent.canonicalIdentity, ids.requestId),
  orderId: orderId(executionId(agent.canonicalIdentity, ids.requestId)),
  confirmationId: confirmationId(ids.orderId),
};
const onchain = {
  planHash: approvalData.planHash ?? permit.json?.data?.planHash,
  permitId: permit.json?.data?.permitId,
  payloadHash: executionData.payloadHash,
  executionId: executionData.executionId,
  orderId: orderData.orderId,
  confirmationId: orderData.supplierConfirmation?.confirmationId,
};

const comparisons = Object.keys(mine).map((key) => ({
  field: key, mine: mine[key], onchain: onchain[key], same: mine[key] === onchain[key],
}));
const result = {
  checkedAt: new Date().toISOString(),
  batch: args.batch, prefix: args.prefix, caseId: 'CP-LOOP-001',
  snapshot,
  source: {
    myImplementation: 'tests/lib/hash.js（9号独立实现，非链码代码）',
    onchain: [
      `GET /api/v1/approvals/${ids.approvalId}`,
      `GET /api/v1/permits/${ids.permitId}`,
      `GET /api/v1/executions/${ids.executionId}`,
      `GET /api/v1/orders/${ids.orderId}`,
    ],
    httpStatus: { approval: approval.status, permit: permit.status, execution: execution.status, order: order.status },
  },
  comparisons,
  passed: comparisons.every((item) => item.same),
  pendingExternal: '仍需3/4号用链码实现复算同一快照，确认实现级一致（本文件只证明我的实现与链上落地值一致）',
};

const outPath = join(REPO_ROOT, args.out);
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(result, null, 2));
console.log(`${result.passed ? 'PASS' : 'FAIL'}  ${args.prefix}  六项对比`);
for (const item of comparisons) {
  console.log(`  ${item.same ? '✓' : '✗'} ${item.field}: mine=${String(item.mine).slice(0, 24)}… onchain=${String(item.onchain ?? '').slice(0, 24)}…`);
}
console.log(`已写入 ${args.out}`);
if (!result.passed) process.exit(1);
