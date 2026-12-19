const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { verify } = require('../scripts/matrix/verify.cjs');
const { invalid } = require('../scripts/matrix/race.cjs');
const { variants } = require('../scripts/matrix/security.cjs');
const { consumption, cp } = require('./ledger.cjs');

test('matrix retries only committed MVCC invalidations, never pending or other failures', () => {
  const reason = 'PERMIT_CONSUMED';
  const reply = { http: 409, operationId: 'op1', error: { code: 'COMMIT_INVALID' },
    transaction: { status: 'INVALID', txId: 'bad1', validationCode: 'MVCC_READ_CONFLICT' } };
  assert.equal(invalid(reply, reason), true);
  assert.equal(invalid({ http: 409, error: { code: reason } }, reason), false);
  for (const change of [{ status: 'UNKNOWN' }, { validationCode: 'ENDORSEMENT_POLICY_FAILURE' }, { txId: '' }]) {
    assert.throws(() => invalid({ ...reply, transaction: { ...reply.transaction, ...change } }, reason));
  }
  assert.throws(() => invalid({ ...reply, http: 202 }, reason));
});

test('tamper cases remain well-formed and recalculate the altered snapshot digest', () => {
  const changed = variants(consumption);
  assert.equal(new Set(changed.map(i => i.planHash)).size, 5);
  for (const input of changed) {
    assert.notEqual(input.planHash, consumption.planHash);
    assert.equal(input.planHash, cp.planHash(input.planSnapshot));
    assert.equal(input.amount, input.planSnapshot.unitPrice * input.planSnapshot.quantity);
    assert.equal(input.supplierId, input.planSnapshot.supplierId);
  }
});

test('independent reconciliation rejects extra orders, incorrect debits and unresolved operations', () => {
  const grantId = consumption.planSnapshot.grantId;
  const valid = { operationId: 'op1', requestId: 'req', transaction: { status: 'VALID', txId: 'tx' } };
  const pending = { ...valid, transaction: { status: 'UNKNOWN', txId: 'tx' } };
  const order = { orderId: 'o', executionId: 'e', permitId: 'p', status: 'Confirmed', amount: 190000,
    planSnapshot: { grantId }, createTxId: 'tx' };
  const ledger = {
    Grant: [{ grantId, budgetLimit: 200000, budgetUsed: 190000 }], Order: [order],
    Execution: [{ grantId, executionId: 'e', requestId: 'req', orderId: 'o', consumeTxId: 'tx' }],
    Permit: [{ grantId, permitId: 'p', executionId: 'e', status: 'Consumed', lastTxId: 'tx' }],
  };
  const inputs = [consumption];
  const result = { caseId: 'CP-API-005', businessIds: { grantId }, mode: 'real', formal: false, passed: true,
    inputDigest: createHash('sha256').update(JSON.stringify(inputs)).digest('hex'),
    budgetUsed: 190000, orderCount: 1, supplierBusinessCount: 1 };
  const data = { result, request: { budgetLimit: 200000, inputs }, response: {
    orders: [{ ...order, requestId: 'req', txId: 'tx', receipts: 1 }],
    events: [pending, pending, { ...valid, action: 'resolved' }],
  } };
  assert.doesNotThrow(() => verify(data, ledger));
  assert.throws(() => verify(data, { ...ledger, Order: [order, order] }));
  assert.throws(() => verify(data, { ...ledger, Grant: [{ ...ledger.Grant[0], budgetUsed: 0 }] }));
  assert.throws(() => verify(data, { ...ledger, Permit: [] }));
  data.response.events.pop();
  assert.throws(() => verify(data, ledger));
});
