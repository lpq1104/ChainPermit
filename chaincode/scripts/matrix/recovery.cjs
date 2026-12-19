const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const cp = require('../../dist/generated/chainpermit');
const { auditOrder } = require('./round.cjs');

async function unknown(r, input) {
  // Only change the local gateway's deadlines. The network and the actual transaction are untouched.
  await r.service.stop('procurement');
  await r.service.start('procurement', 500);
  const first = await r.consume(input);
  assert.equal(first.http, 202, 'expected pending commit, check Fabric BatchTimeout');
  const { operationId, requestId } = first.recovery;
  assert.equal(requestId, input.requestId);
  assert.ok(operationId);
  assert.match(first.transaction.txId, /^[a-f0-9]{64}$/);
  assert.equal(first.transaction.status, 'UNKNOWN');
  const again = await r.consume(input, 'reconcile');
  assert.equal(again.http, 202, 'expected the original operation to still be pending');
  assert.deepEqual(again.recovery, first.recovery);
  assert.deepEqual(again.transaction, first.transaction);
  for (let i = 0; i < 20; i++) {
    const op = await r.operation(operationId);
    assert.equal(op.txId, first.transaction.txId);
    assert.equal(op.requestId, requestId);
    if (op.status === 'VALID') {
      assert.equal(op.validationCode, 'VALID');
      r.events.push({ action: 'resolved', operationId, requestId,
        transaction: { status: op.status, txId: op.txId, validationCode: op.validationCode } });
      return op.txId;
    }
    assert.ok(['UNKNOWN', 'PENDING'].includes(op.status), op.status);
    await delay(250);
  }
  throw Error('Unresolved transaction ' + first.transaction.txId);
}

async function execute(r, caseId) {
  await r.prepare(1);
  const [input] = r.inputs;
  let txId;
  if (caseId === 'CP-API-005') txId = await unknown(r, input);
  else {
    assert.equal(caseId, 'CP-RECOV-001');
    const first = await r.consume(input);
    r.valid(first);
    txId = first.transaction.txId;
  }
  const { api, stop, start, attempts, receipts } = r.service;
  const orderId = cp.orderId(cp.executionId(r.service.agentIdentity, input.requestId));
  const path = 'orders/' + orderId;
  await stop('procurement');
  const offline = (await api('supplier', path)).data;
  assert.equal(offline.verification.sourceOrg, 'OrgS');
  const audit = await auditOrder(api, orderId, 'PendingSupplier');
  assert.deepEqual(offline.order, audit.order);
  assert.equal(offline.order.createTxId, txId);
  r.events.push({ action: 'procurement-offline', orderId, orgS: offline.order.createTxId, orgA: audit.order.createTxId });
  await start('procurement');
  const recovered = await r.lookup(input);
  assert.deepEqual(recovered.order, offline.order);
  const replay = await r.consume(input, 'replay');
  assert.equal(replay.originalTxId, txId);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.data.execution, recovered.execution);
  const rows = attempts(input.requestId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tx_id, txId);
  assert.equal(rows[0].operation_id, r.events.find(e => e.action === 'consume').operationId);
  assert.equal(rows[0].status, 'VALID');
  const confirmed = r.valid(r.record('confirm', await api('supplier', path + '/confirm', {})));
  assert.equal(confirmed.supplierConfirmation.confirmationId, cp.confirmationId(orderId));
  const duplicate = r.record('confirm-replay', await api('supplier', path + '/confirm', {}));
  assert.equal(duplicate.replayed, true);
  assert.deepEqual(duplicate.data, confirmed);
  assert.equal(duplicate.originalTxId, confirmed.lastTxId);
  assert.equal(receipts(orderId).length, 1);
  await r.verify(input, txId, 'Confirmed');
}
module.exports = { execute };
