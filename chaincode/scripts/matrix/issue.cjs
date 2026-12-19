const assert = require('node:assert/strict');
const { call } = require('../peer.cjs');

async function execute({ ids, consume, valid, supervisor, issuePath, txIds, events }, n) {
  const { approvalId, permitId } = ids;
  const issue = () => call('supervisor', 'IssuePermit', { approvalId }, true);
  const read = () => call('auditor', 'QueryPermit', { permitId });
  const attempts = await Promise.allSettled([issue(), issue(), issue()]);
  for (const attempt of attempts) {
    if (attempt.status === 'fulfilled') {
      events.push({ action: 'race', transaction: { status: 'VALID', txId: attempt.value, validationCode: 'VALID' } });
    } else {
      const log = attempt.reason.stderr || '';
      const conflict = /txid \[([a-f0-9]{64})\] committed with status \(MVCC_READ_CONFLICT\)/i.exec(log);
      if (!conflict) throw attempt.reason;
      events.push({ action: 'race', transaction: { status: 'INVALID', txId: conflict[1], validationCode: 'MVCC_READ_CONFLICT' } });
    }
  }
  const issued = await read();
  assert.equal(issued.status, 'Active');
  assert.equal(issued.permitId, permitId);
  assert.equal(issued.approvalId, approvalId);
  assert.ok(attempts.some(a => a.status === 'fulfilled' && a.value === issued.createTxId));
  txIds.issue = issued.createTxId;
  const replay = valid('httpIssue', await supervisor(issuePath, {}));
  assert.deepEqual(replay, issued);
  if (n === 2) valid('revoke', await supervisor('permits/' + permitId + '/revoke', {}));
  else await consume();
  const terminal = await read();
  assert.equal(terminal.status, n === 2 ? 'Revoked' : 'Consumed');
  assert.equal(terminal.createTxId, issued.createTxId);
  const retry = await issue();
  events.push({ action: 'retry', transaction: { status: 'VALID', txId: retry, validationCode: 'VALID' } });
  assert.deepEqual(await read(), terminal);
  const cached = await supervisor(issuePath, {});
  assert.equal(cached.replayed, true);
  assert.equal(cached.originalTxId, txIds.httpIssue);
  assert.deepEqual(cached.data, terminal);
  for (const [type, id, expected] of [
    ['Approval', approvalId, [txIds.issue, txIds.approval]],
    ['Permit', permitId, [txIds.revoke || txIds.consume, txIds.issue]],
  ]) {
    const { items } = await call('auditor', 'QueryHistory', { type, id });
    assert.deepEqual(items.map(h => h.txId), expected);
    assert.equal(items[0].value.permitId, permitId);
    events.push({ action: 'history', type, id, status: items[0].value.status, txIds: expected });
  }
}
module.exports = { execute };
