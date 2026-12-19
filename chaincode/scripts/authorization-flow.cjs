// Writes a fresh, isolated test case on the local three-organization development network.
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { call } = require('./peer.cjs');
const cp = require('../dist/generated/chainpermit');
const { identities } = require('../../network/identities/identity-map.json');
const { planSnapshot, task } = require('../../shared/fixtures/procurement-v1.json');

const prefix = 'authflow_' + randomBytes(6).toString('hex');
const grantId = prefix + '_grant';
const g = { grantId };
const snapshot = { ...planSnapshot, grantId, taskId: prefix + '_task' };
const agentIdentity = identities.find(i => i.role === 'agent').canonicalIdentity;
const grant = { grantId, taskId: snapshot.taskId, agentIdentity, allowedSuppliers: [snapshot.supplierId],
  allowedActions: ['CREATE_ORDER'], policyVersion: 'v1', budgetLimit: task.budgetLimit };
const planHash = cp.planHash(snapshot);
const submit = (method, args, role = 'supervisor') => call(role, method, args, true);
const read = (method, args) => call('auditor', method, args);
const consume = 'ConsumePermitAndCreateOrder';
const register = 'RegisterEvidence';

async function reject(role, method, input, code) {
  // Evaluate without broadcasting a proposal that should fail.
  await assert.rejects(call(role, method, input), e => String(e.stderr).includes('CP_ERROR:' + code + ':'));
  console.log('REJECT', role, method, code);
}

async function issue(suffix, mint = true) {
  const key = { approvalId: prefix + '_' + suffix };
  const approval = { ...key, grantId, planSnapshot: snapshot, planHash };
  await submit('ApprovePlan', approval);
  if (mint) await submit('IssuePermit', key);
  const permit = { permitId: cp.permitId(key.approvalId) };
  const input = { ...permit, requestId: key.approvalId + '_req', planSnapshot: snapshot, planHash,
    supplierId: snapshot.supplierId, amount: snapshot.amount, action: 'CREATE_ORDER' };
  return { key, approval, permit, input };
}

async function evidence(orderId) {
  const key = { evidenceId: prefix + '_quote' };
  const quote = { ...key, orderId, kind: 'QUOTE_SNAPSHOT', sha256: cp.sha256Bytes(JSON.stringify(snapshot)) };
  const log = { evidenceId: prefix + '_log', orderId, kind: 'EXECUTION_LOG', sha256: cp.sha256Bytes(orderId) };
  for (const role of ['agent', 'auditor']) await reject(role, register, quote, 'FORBIDDEN');
  // Identical proposals may conflict at validation or arrive as read-only replays.
  const attempts = await Promise.allSettled([submit(register, quote), submit(register, quote)]);
  for (const result of attempts) {
    if (result.status === 'rejected' && !/MVCC_READ_CONFLICT/.test(result.reason.stderr)) throw result.reason;
  }
  const valid = attempts.filter(r => r.status === 'fulfilled').length;
  assert.ok(valid > 0);
  console.log('RACE RegisterEvidence VALID', valid, 'MVCC_READ_CONFLICT', attempts.length - valid);
  const first = await read('QueryEvidence', key);
  assert.equal(first.sha256, quote.sha256);
  assert.equal(first.registrantIdentity, identities.find(i => i.role === 'supervisor').canonicalIdentity);
  await submit(register, quote);
  await reject('supplier', register, quote, 'IDEMPOTENCY_CONFLICT');
  await reject('supervisor', register, { ...quote, sha256: log.sha256 }, 'IDEMPOTENCY_CONFLICT');
  await submit(register, log, 'supplier');
  const second = await read('QueryEvidence', { evidenceId: log.evidenceId });
  assert.equal(second.sha256, log.sha256);
  assert.equal(second.registrantIdentity, identities.find(i => i.role === 'supplier').canonicalIdentity);
  for (const role of ['supervisor', 'agent', 'supplier', 'auditor']) {
    assert.deepEqual(await call(role, 'QueryEvidence', key), first);
    assert.deepEqual((await call(role, 'ListEvidence', { orderId })).items, [second, first]);
  }
  console.log('PASS evidence: four readers, two writers, unchanged original', first.createTxId, second.createTxId);
}

async function main() {
  console.log('Run', prefix);
  await submit('CreateGrant', grant);
  const used = await issue('used'), revoked = await issue('revoked'), active = await issue('active');
  const pending = await issue('pending', false);
  for (const [method, input] of [['QueryGrant', g], ['QueryApproval', used.key], ['QueryPermit', used.permit]]) {
    await reject('supplier', method, input, 'FORBIDDEN');
  }

  await submit('RevokePermit', revoked.permit);
  const denied = await read('QueryPermit', revoked.permit);
  assert.equal(denied.status, 'Revoked');
  await submit('RevokePermit', revoked.permit);
  await submit('IssuePermit', revoked.key);
  assert.deepEqual(await read('QueryPermit', revoked.permit), denied);
  await reject('agent', consume, revoked.input, 'PERMIT_REVOKED');
  await reject('agent', 'QueryExecution', { requestId: revoked.input.requestId }, 'NOT_FOUND');
  assert.equal((await read('QueryGrant', g)).budgetUsed, 0);
  console.log('PASS revoke before consume', denied.lastTxId);

  await submit(consume, used.input, 'agent');
  const request = { requestId: used.input.requestId };
  const { execution, order } = await call('agent', 'QueryExecution', request);
  const permit = await read('QueryPermit', used.permit);
  const linked = await read('QueryApproval', used.key);
  assert.equal(permit.status, 'Consumed');
  assert.equal(permit.executionId, execution.executionId);
  assert.equal(permit.lastTxId, execution.consumeTxId);
  assert.equal(order.createTxId, execution.consumeTxId);
  assert.equal(linked.permitId, permit.permitId);
  assert.deepEqual(await call('supplier', 'QueryPermit', used.permit), permit);
  await reject('supplier', 'QueryPermit', active.permit, 'FORBIDDEN');
  await reject('supplier', 'QueryHistory', { type: 'Approval', id: active.key.approvalId }, 'FORBIDDEN');
  await reject('supervisor', 'RevokePermit', used.permit, 'INVALID_STATE');

  await submit('RevokeGrant', g);
  const finalGrant = await read('QueryGrant', g);
  assert.equal(finalGrant.status, 'Revoked');
  assert.equal(finalGrant.budgetUsed, snapshot.amount);
  await reject('supervisor', 'IssuePermit', pending.key, 'GRANT_REVOKED');
  await reject('supervisor', 'ApprovePlan', { ...used.approval, approvalId: prefix + '_new' }, 'GRANT_REVOKED');
  await reject('agent', consume, active.input, 'GRANT_REVOKED');
  await reject('agent', 'QueryExecution', { requestId: active.input.requestId }, 'NOT_FOUND');
  assert.equal((await read('QueryApproval', pending.key)).permitId, '');
  assert.equal((await read('QueryPermit', active.permit)).status, 'Active');

  await submit('RevokeGrant', g);
  await submit('CreateGrant', grant);
  await submit('ApprovePlan', used.approval);
  await submit('IssuePermit', used.key);
  await submit(consume, used.input, 'agent');
  assert.deepEqual(await read('QueryGrant', g), finalGrant);
  assert.deepEqual(await read('QueryApproval', used.key), linked);
  assert.deepEqual(await read('QueryPermit', used.permit), permit);
  assert.deepEqual(await call('agent', 'QueryExecution', request), { execution, order });
  for (const [type, id, txIds] of [
    ['Grant', grantId, [finalGrant.lastTxId, execution.consumeTxId, finalGrant.createTxId]],
    ['Approval', used.key.approvalId, [permit.createTxId, linked.createTxId]],
    ['Permit', permit.permitId, [execution.consumeTxId, permit.createTxId]],
    ['Permit', denied.permitId, [denied.lastTxId, denied.createTxId]],
    ['Execution', execution.executionId, [execution.consumeTxId]],
    ['Order', order.orderId, [execution.consumeTxId]],
  ]) {
    const { items } = await read('QueryHistory', { type, id });
    assert.deepEqual(items.map(h => h.txId), txIds);
    if (id !== denied.permitId) {
      assert.deepEqual((await call('supplier', 'QueryHistory', { type, id })).items, items);
    }
    console.log('HISTORY', type, id, ...txIds);
  }
  console.log('PASS consume before revoke', request.requestId, order.orderId, 'budgetUsed', finalGrant.budgetUsed);
  await evidence(order.orderId);
  console.log('PASS authorization flow', prefix);
}
main().catch(err => { console.error(err.stderr || err.stack); process.exitCode = 1; });
