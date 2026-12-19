const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');

async function execute({ service, ids, issuePath, events, txIds }) {
  const { api, stop, start } = service;
  const { planId, approvalId, permitId } = ids;
  const plan = async () => (await api('agent', 'plans/' + planId)).data;
  await stop('procurement');
  await start('procurement', 500);
  for (const [action, path, body] of [['approval', 'approvals', { planId, approvalId }], ['issue', issuePath, {}]]) {
    const pending = await api('supervisor', path, body, 202);
    assert.equal(pending.transaction.status, 'UNKNOWN');
    assert.equal(pending.error.code, 'COMMIT_TIMEOUT');
    const { operationId } = pending.recovery;
    const { txId } = pending.transaction;
    assert.ok(operationId);
    assert.match(txId, /^[a-f0-9]{64}$/);
    const early = await plan();
    assert.equal(early.operationId, operationId);
    assert.equal(early.status, action === 'approval' ? 'PendingApproval' : 'Approved');
    assert.equal(early.approvalId, action === 'approval' ? undefined : approvalId);
    assert.equal(early.permitId, undefined);
    events.push({ action, operationId, http: pending.http, transaction: pending.transaction, early });

    await stop('procurement');
    await start('procurement', action === 'approval' ? 500 : 15000);
    let op;
    for (let i = 0; i < 15; i++) {
      op = (await api('supervisor', 'operations/' + operationId)).data;
      assert.equal(op.txId, txId);
      assert.equal(op.operationId, operationId);
      if (op.status === 'VALID') break;
      assert.ok(['UNKNOWN', 'PENDING'].includes(op.status));
      await delay(250);
    }
    assert.equal(op.status, 'VALID');
    assert.equal(op.validationCode, 'VALID');
    const final = await plan();
    assert.equal(final.status, 'Approved');
    assert.equal(final.operationId, undefined);
    assert.equal(final.approvalId, approvalId);
    assert.equal(final.permitId, action === 'approval' ? undefined : permitId);
    const replay = await api('supervisor', path, body);
    assert.equal(replay.replayed, true);
    assert.equal(replay.originalTxId, txId);
    assert.equal(replay.data.createTxId, txId);
    txIds[action] = txId;
    events.push({ action: action + '-resolved', operationId, originalTxId: replay.originalTxId, final,
      transaction: { status: op.status, txId, validationCode: op.validationCode } });
  }
}
module.exports = { execute };
