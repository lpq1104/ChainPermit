const assert = require('node:assert/strict');

function invalid(reply, expected) {
  assert.equal(reply.http, 409);
  if (reply.error.code === expected) return false; // Endorsed after the winner was visible.
  assert.equal(reply.error.code, 'COMMIT_INVALID');
  assert.equal(reply.transaction.status, 'INVALID');
  assert.equal(reply.transaction.validationCode, 'MVCC_READ_CONFLICT');
  assert.ok(reply.operationId && reply.transaction.txId);
  return true;
}

async function race(r, samePermit) {
  await r.prepare(samePermit ? 1 : 3);
  if (samePermit) {
    for (let i = 1; i < 10; i++) r.inputs.push({ ...r.inputs[0], requestId: r.runId + '_req_' + i });
  }
  const results = await Promise.all(r.inputs.map(input => r.consume(input)));
  const winners = new Map();
  const reason = samePermit ? 'PERMIT_CONSUMED' : 'BUDGET_EXCEEDED';
  for (const [i, result] of results.entries()) {
    if (result.http === 200) {
      r.valid(result);
      winners.set(i, result.transaction.txId);
    } else if (invalid(result, reason)) {
      const op = await r.operation(result.operationId);
      assert.equal(op.status, 'INVALID');
      assert.equal(op.txId, result.transaction.txId);
    }
  }
  assert.equal(winners.size, 1, 'expected one initial commit');
  assert.equal((await r.grant()).budgetUsed, r.amount);
  for (const [i, result] of results.entries()) {
    if (winners.has(i)) continue;
    const input = r.inputs[i];
    await r.absent(input);
    const permit = (await r.supervisor('permits/' + input.permitId)).data;
    assert.equal(permit.status, samePermit ? 'Consumed' : 'Active');
    // Re-submit only a known INVALID transaction, with the same business input.
    if (result.transaction?.status !== 'INVALID') continue;
    const before = await r.grant();
    const retry = await r.consume(input, 'retry');
    if (!samePermit && before.budgetLimit - before.budgetUsed >= r.amount) {
      r.valid(retry);
      assert.notEqual(retry.operationId, result.operationId);
      assert.notEqual(retry.transaction.txId, result.transaction.txId);
      assert.equal((await r.operation(result.operationId)).status, 'INVALID');
      winners.set(i, retry.transaction.txId);
    } else {
      assert.equal(retry.http, 409);
      assert.equal(retry.error.code, reason);
      await r.absent(input);
    }
  }
  assert.equal(winners.size, Math.floor(r.budgetLimit / r.amount));
  for (const [i, txId] of winners) await r.verify(r.inputs[i], txId);
}

module.exports = { race, invalid };
