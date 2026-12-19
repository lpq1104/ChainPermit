const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { Ledger, grant, approval, issue, query, consumption, cp } = require('./ledger.cjs');
const { verify } = require('../scripts/matrix/verify-authorization.cjs');

async function sample() {
  const l = new Ledger();
  const p = await l.issued();
  const { execution, order, grant: g, permit } = await l.call('ConsumePermitAndCreateOrder', consumption, 'agent');
  const linked = await l.call('QueryApproval', issue);
  const file = { evidenceId: 'log', kind: 'EXECUTION_LOG', contentBase64: 'AAE=' };
  const stored = await l.call('RegisterEvidence', { orderId: order.orderId, evidenceId: file.evidenceId,
    kind: file.kind, sha256: cp.sha256Bytes(Buffer.from(file.contentBase64, 'base64')) });
  const request = { grant, input: consumption, ...issue, file };
  // Synthetic verifier input only. Nothing is submitted or written to the result archive.
  const result = {
    mode: 'real', formal: false, passed: true, caseId: 'CP-AUTHZ-001', orderCount: 1, supplierBusinessCount: 0,
    businessIds: { grantId: g.grantId, ...issue, ...query, orderId: order.orderId, executionId: execution.executionId },
    inputDigest: createHash('sha256').update(JSON.stringify(request)).digest('hex'),
    commit: { status: 'VALID', txId: p.createTxId }, budgetUsed: g.budgetUsed,
    txIds: { grant: g.createTxId, approval: linked.createTxId, issue: p.createTxId,
      consume: execution.consumeTxId, evidence: stored.createTxId },
  };
  const ledger = { Grant: [g], Approval: [linked], Permit: [permit], Execution: [execution], Order: [order] };
  return { result, request, ledger, stored, check: () => verify(result, request, [], ledger, [stored]) };
}

test('verification requires one approval, one permit and one debit for the consumed order', async () => {
  const { ledger, check } = await sample();
  check();
  for (const rows of Object.values(ledger)) {
    rows.push(rows[0]);
    assert.throws(check, assert.AssertionError);
    rows.pop();
  }
  ledger.Grant[0].budgetUsed = 0;
  assert.throws(check, assert.AssertionError);
});

test('verification catches divergent approval links, restored permits and evidence substitution', async () => {
  for (const change of [
    s => { s.ledger.Approval[0].permitId = ''; },
    s => { s.ledger.Permit[0].status = 'Active'; },
    s => { s.stored.sha256 = cp.sha256Bytes('other'); },
    s => { s.request.file.contentBase64 = 'AAI='; },
    s => { s.result.commit.txId = 'another'; },
    s => { s.result.undetermined = true; },
  ]) {
    const s = await sample();
    change(s);
    assert.throws(s.check, assert.AssertionError);
  }
});

test('an approval racing a revocation cannot become issuable after the grant is revoked', async () => {
  const l = new Ledger();
  await l.call('CreateGrant', grant);
  const pending = l.prepare();
  await require('../dist').transactions.ApprovePlan(pending.ctx, approval);
  await l.call('RevokeGrant', { grantId: grant.grantId });
  assert.equal(pending.commit(), false);
  await assert.rejects(l.call('QueryApproval', issue), /NOT_FOUND/);
  await assert.rejects(l.call('ApprovePlan', approval), /GRANT_REVOKED/);
  await assert.rejects(l.call('IssuePermit', issue), /NOT_FOUND/);
  await assert.rejects(l.call('QueryPermit', query), /NOT_FOUND/);
});
