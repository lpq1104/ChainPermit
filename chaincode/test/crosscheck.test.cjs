const assert = require('node:assert/strict');
const test = require('node:test');
const chaincode = require('../dist/generated/chainpermit');

for (const [batch, prefix, file] of [
  ['prerun-06', 'p6-loop-01', '20261216/values.json'],
  ['prerun-09', 'p9-loop-01', '20261217/p9-loop-01.json'],
]) test(prefix + ': six digests and IDs agree with member 09 and the archived audit response', async () => {
  const reference = require('../../artifacts/crosscheck/' + file);
  const dir = '../../artifacts/' + batch + '/CP-LOOP-001/' + prefix;
  const { ids } = require(dir + '/request.json');
  const response = require(dir + '/response.json');
  const independent = await import('../../tests/lib/hash.js');
  const snapshot = response.plan.json.data.planSnapshot;
  const { grant, approval, permit, execution, order } = response.audit.json.data;
  assert.deepEqual(snapshot, reference.snapshot);
  assert.deepEqual(snapshot, approval.planSnapshot);
  assert.equal(grant.agentIdentity, execution.callerIdentity);
  assert.equal(approval.approvalId, ids.approvalId);
  assert.equal(execution.requestId, ids.requestId);

  function derive(cp) {
    const planHash = cp.planHash(snapshot);
    const permitId = cp.permitId(ids.approvalId);
    const payloadHash = cp.payloadHash({ permitId, planHash, supplierId: snapshot.supplierId,
      amount: snapshot.amount, action: 'CREATE_ORDER' });
    const executionId = cp.executionId(grant.agentIdentity, ids.requestId);
    const orderId = cp.orderId(executionId);
    return { planHash, permitId, payloadHash, executionId, orderId, confirmationId: cp.confirmationId(orderId) };
  }

  const ledger = { planHash: approval.planHash, permitId: permit.permitId, payloadHash: execution.payloadHash,
    executionId: execution.executionId, orderId: order.orderId, confirmationId: order.supplierConfirmation.confirmationId };
  assert.deepEqual(derive(chaincode), ledger);
  assert.deepEqual(derive(independent), ledger);
  assert.deepEqual(reference.comparisons.map(row => row.field).sort(), Object.keys(ledger).sort());
  for (const { field, mine, onchain } of reference.comparisons) {
    assert.equal(mine, ledger[field], field);
    assert.equal(onchain, ledger[field], field);
  }
});
