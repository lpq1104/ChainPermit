// Writes fresh test records to the local three-organization development network.
const { randomBytes } = require('node:crypto');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { call } = require('./peer.cjs');
const cp = require('../dist/generated/chainpermit');
const { identities } = require('../../network/identities/identity-map.json');
const { planSnapshot, task } = require('../../shared/fixtures/procurement-v1.json');

const run = 'consume_' + randomBytes(6).toString('hex');
const person = role => identities.find(i => i.role === role).canonicalIdentity;
const sign = (name, input) => call('supervisor', name, input, true);
const use = (input, wait) => call('agent', 'ConsumePermitAndCreateOrder', input, true, wait);
const lookup = input => call('agent', 'QueryExecution', { requestId: input.requestId });
const grant = s => call('auditor', 'QueryGrant', { grantId: s.grantId });
const history = (type, id) => call('auditor', 'QueryHistory', { type, id });
async function reject(promise, code) {
  await assert.rejects(promise, err => String(err.stderr).includes('CP_ERROR:' + code + ':'));
  console.log('Expected rejection', code);
}
async function prepare(suffix, count = 1) {
  const base = run + '_' + suffix;
  const s = { ...planSnapshot, grantId: base + '_grant', taskId: base + '_task' };
  await sign('CreateGrant', { grantId: s.grantId, taskId: s.taskId, agentIdentity: person('agent'),
    allowedSuppliers: [s.supplierId], allowedActions: ['CREATE_ORDER'], budgetLimit: task.budgetLimit, policyVersion: 'v1' });
  const inputs = [];
  for (let i = 0; i < count; i++) {
    const approvalId = base + '_approval_' + i;
    const planHash = cp.planHash(s);
    await sign('ApprovePlan', { approvalId, grantId: s.grantId, planSnapshot: s, planHash });
    await sign('IssuePermit', { approvalId });
    inputs.push({ requestId: base + '_request_' + i, permitId: cp.permitId(approvalId),
      planSnapshot: s, planHash, supplierId: s.supplierId, amount: s.amount, action: 'CREATE_ORDER' });
  }
  return inputs;
}

async function verifySupplier(oid, expected) {
  if (process.argv.includes('--supplier')) {
    const { verifyOrder } = await import('../../services/supplier/dist/src/contracts.js');
    const peer = { identity: person('supplier'), evaluate: (name, input) => call('supplier', name, input) };
    assert.deepEqual(await verifyOrder(peer, oid), expected);
    console.log('Supplier verifyOrder passed', expected.status);
  } else {
    assert.deepEqual(await call('supplier', 'QueryOrder', { orderId: oid }), expected);
  }
}

async function normal() {
  const [input] = await prepare('once');
  const { requestId, permitId, planSnapshot: s } = input;
  await reject(call('supervisor', 'ConsumePermitAndCreateOrder', input), 'FORBIDDEN');
  const changed = { ...s, warrantyMonths: s.warrantyMonths + 1 };
  await reject(call('agent', 'ConsumePermitAndCreateOrder', { ...input,
    planSnapshot: changed, planHash: cp.planHash(changed) }), 'PLAN_MISMATCH');

  try {
    await use(input, process.argv.includes('--observe-timeout') ? '1s' : '45s');
  } catch (err) {
    if (!/timed out waiting for txid/i.test(err.stderr)) throw err;
    console.log('UNKNOWN. Recover by original requestId without submitting again.', requestId);
    await delay(3500);
  }
  const { execution, order } = await lookup(input);
  const eid = cp.executionId(person('agent'), requestId);
  const orderId = cp.orderId(eid);
  assert.equal(execution.executionId, eid);
  assert.equal(order.orderId, orderId);
  assert.equal(order.status, 'PendingSupplier');
  assert.equal(execution.consumeTxId, order.createTxId);
  assert.equal(execution.payloadHash, cp.payloadHash(input));
  assert.equal((await history('Order', orderId)).items[0].txId, execution.consumeTxId);
  await verifySupplier(orderId, order);
  await sign('RevokeGrant', { grantId: s.grantId });
  await use(input);
  assert.deepEqual(await lookup(input), { execution, order });
  await reject(call('agent', 'ConsumePermitAndCreateOrder', { ...input, amount: input.amount + 1 }),
    'IDEMPOTENCY_CONFLICT');
  await reject(call('agent', 'ConsumePermitAndCreateOrder', { ...input, requestId: requestId + '_other' }),
    'PERMIT_CONSUMED');
  assert.equal((await grant(s)).budgetUsed, s.amount);
  assert.equal((await call('auditor', 'QueryPermit', { permitId })).status, 'Consumed');

  const confirm = { orderId, confirmationId: cp.confirmationId(orderId) };
  await reject(call('agent', 'ConfirmOrder', confirm), 'FORBIDDEN');
  await call('supplier', 'ConfirmOrder', confirm, true);
  await call('supplier', 'ConfirmOrder', confirm, true);
  await reject(call('supplier', 'ConfirmOrder', { orderId, confirmationId: 'other' }), 'IDEMPOTENCY_CONFLICT');
  const final = await lookup(input);
  assert.equal(final.order.status, 'Confirmed');
  assert.equal(final.order.supplierConfirmation.confirmationId, confirm.confirmationId);
  assert.deepEqual(await call('auditor', 'QueryExecutionById', { executionId: eid }), final);
  await verifySupplier(orderId, final.order);
  assert.equal((await history('Order', orderId)).items.length, 2);
  assert.equal((await history('Execution', eid)).items.length, 1);

  const evidence = { evidenceId: run + '_evidence', orderId, kind: 'EXECUTION_LOG', sha256: cp.sha256Bytes(requestId) };
  await call('supplier', 'RegisterEvidence', evidence, true);
  const list = await call('auditor', 'ListEvidence', { orderId });
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].sha256, evidence.sha256);
  console.log('PASS recovery, replay, confirmation, evidence', orderId);
}

async function race(kind, inputs) {
  const results = await Promise.allSettled(inputs.map(input => use(input)));
  const winners = inputs.filter((_, i) => results[i].status === 'fulfilled');
  for (const [i, r] of results.entries()) {
    if (r.status === 'fulfilled') continue;
    const reason = String(r.reason.stderr);
    if (!/MVCC_READ_CONFLICT|CP_ERROR:(PERMIT_CONSUMED|BUDGET_EXCEEDED):/.test(reason)) throw r.reason;
    console.log('No commit for', inputs[i].requestId, reason.includes('MVCC') ? 'MVCC_READ_CONFLICT' : 'rejected');
    await reject(lookup(inputs[i]), 'NOT_FOUND');
  }
  assert.equal(winners.length, 1);
  const [winner] = winners;
  const { execution, order } = await lookup(winner);
  const s = winner.planSnapshot;
  assert.equal(execution.requestId, winner.requestId);
  assert.equal(order.amount, s.amount);
  assert.equal((await grant(s)).budgetUsed, s.amount);
  const loser = inputs.find(x => x !== winner);
  await reject(call('agent', 'ConsumePermitAndCreateOrder', loser),
    kind === 'budget' ? 'BUDGET_EXCEEDED' : 'PERMIT_CONSUMED');
  for (const type of ['Execution', 'Order']) {
    const found = [];
    let bookmark;
    do {
      const page = await call('auditor', 'ListRecords', { type, limit: 100, bookmark });
      found.push(...page.items.filter(row => (row.planSnapshot ?? row).grantId === s.grantId));
      bookmark = page.bookmark;
    } while (bookmark);
    assert.equal(found.length, 1);
    assert.equal(found[0].orderId, order.orderId);
  }
  console.log('PASS', kind, inputs.length, 'proposals, one order', order.orderId, 'budgetUsed', s.amount);
}

async function duplicateRace() {
  const [input] = await prepare('duplicate');
  const results = await Promise.allSettled(Array.from({ length: 10 }, () => use(input)));
  const invalid = results.filter(r => r.status === 'rejected');
  for (const { reason } of invalid) {
    if (!/MVCC_READ_CONFLICT/.test(reason.stderr)) throw reason;
  }
  // A proposal endorsed after the first commit may be a VALID, read-only replay.
  assert.ok(invalid.length < results.length);
  const original = await lookup(input);
  const { execution, order } = original;
  assert.equal(execution.payloadHash, cp.payloadHash(input));
  assert.equal(execution.consumeTxId, order.createTxId);
  assert.equal(execution.executionId, cp.executionId(person('agent'), input.requestId));
  assert.equal(order.orderId, cp.orderId(execution.executionId));
  await use(input);
  assert.deepEqual(await lookup(input), original);
  assert.equal((await grant(input.planSnapshot)).budgetUsed, input.amount);
  for (const [type, id] of [['Execution', execution.executionId], ['Order', order.orderId]]) {
    const { items } = await history(type, id);
    assert.deepEqual(items.map(item => item.txId), [execution.consumeTxId]);
  }
  console.log('PASS duplicate', results.length, 'proposals, MVCC', invalid.length,
    'one execution and order', order.orderId, 'budgetUsed', input.amount, 'txId', execution.consumeTxId);
}

async function main() {
  console.log('Run', run);
  await normal();
  await duplicateRace();
  const [one] = await prepare('same');
  await race('same', Array.from({ length: 10 }, (_, i) => ({ ...one, requestId: one.requestId + '_' + i })));
  await race('budget', await prepare('budget', 3));
  const [blocked] = await prepare('revoked');
  await sign('RevokePermit', { permitId: blocked.permitId });
  await reject(call('agent', 'ConsumePermitAndCreateOrder', blocked), 'PERMIT_REVOKED');
  await reject(lookup(blocked), 'NOT_FOUND');
  assert.equal((await grant(blocked.planSnapshot)).budgetUsed, 0);
  console.log('PASS revoked permit has no execution or budget');
  console.log('Consumption smoke passed', run);
}
main().catch(err => { console.error(err.stderr || err.stack); process.exitCode = 1; });
