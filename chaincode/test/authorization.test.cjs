const test = require('node:test');
const assert = require('node:assert/strict');
const { Ledger, who, client, cp, grant, approval, issue, query, consumption, fixture } = require('./ledger.cjs');
const { authenticate } = require('../dist/context');
const { ChainPermit, transactions } = require('../dist');
const grantKey = { grantId: grant.grantId };
const invalid = /CP_ERROR:INVALID_ARGUMENT:/;
const denied = /CP_ERROR:FORBIDDEN:/;
const conflict = /CP_ERROR:IDEMPOTENCY_CONFLICT:/;
const approvalFor = s => ({ ...approval, planSnapshot: s, planHash: cp.planHash(s) });

test('shared fixture and fresh IDs match the independent member 9 implementation', async () => {
  const ref = await import('../../tests/lib/hash.js');
  assert.equal(cp.planHash(fixture.planSnapshot), fixture.expected.planHash);
  for (const prefix of ['demo01', 'new_run']) {
    const snapshot = { ...fixture.planSnapshot, taskId: prefix + '_task', grantId: prefix + '_grant' };
    const planHash = cp.planHash(snapshot);
    assert.equal(planHash, ref.planHash(snapshot));
    if (prefix !== 'demo01') assert.notEqual(planHash, fixture.expected.planHash);
    const permitId = cp.permitId(prefix + '_approval');
    assert.equal(permitId, ref.permitId(prefix + '_approval'));
    const requestId = prefix + '_request';
    const e = cp.executionId(grant.agentIdentity, requestId);
    assert.equal(e, ref.executionId(grant.agentIdentity, requestId));
    const o = cp.orderId(e);
    assert.equal(o, ref.orderId(e));
    assert.equal(cp.confirmationId(o), ref.confirmationId(o));
    const payload = { permitId, planHash, supplierId: snapshot.supplierId, amount: snapshot.amount, action: 'CREATE_ORDER' };
    assert.equal(cp.payloadHash(payload), ref.payloadHash(payload));
    assert.equal(cp.sha256Bytes(Buffer.from([0, 255])), ref.sha256Bytes(Buffer.from([0, 255])));
  }
  const l = new Ledger();
  assert.equal(l.k.request(grant.agentIdentity, 'req'), l.createCompositeKey('request', [grant.agentIdentity, 'req']));
});

test('certificate identity, MSP, role and mapped supplier must agree', () => {
  for (const edit of [{ mspId: 'OrgPMSP' }, { supplierId: 'other' }, { role: 'agent' }, { canonicalIdentity: 'alias' }]) {
    assert.throws(() => authenticate(client({ ...who('supplier'), ...edit })), /IDENTITY_MISMATCH/);
  }
});

test('shim accepts only a named transaction and exactly one JSON argument', async () => {
  const cc = new ChainPermit();
  for (const [fcn, params] of [['__proto__', ['{}']], ['toString', ['{}']], ['IssuePermit', []],
    ['CreateGrant', ['{']], ['ApprovePlan', ['{}', '{}']]]) {
    const response = await cc.Invoke({ getFunctionAndParameters: () => ({ fcn, params }) });
    assert.equal(response.status, 500);
    assert.match(response.message.toString(), invalid);
  }
});

test('invalid grant inputs, identity aliases and duplicate permissions rejected', async () => {
  const l = new Ledger();
  for (const edit of [{ budgetUsed: 2 }, { grantId: 'a/b' }, { taskId: 'x'.repeat(97) }, { policyVersion: 1 },
    { allowedActions: [] }, { allowedSuppliers: [] }, { allowedSuppliers: ['supplier_01', 'supplier_01'] },
    { allowedSuppliers: ['unknown'] }, { budgetLimit: Number.MAX_SAFE_INTEGER + 1 }]) {
    await assert.rejects(l.call('CreateGrant', { ...grant, ...edit }), invalid);
  }
  await assert.rejects(l.call('CreateGrant', { ...grant, agentIdentity: 'orgp-agent-01' }), /IDENTITY_MISMATCH/);
  assert.equal(l.state.size, 0);
});

test('only the owning supervisor writes, including replay', async () => {
  const l = new Ledger();
  await l.issued();
  for (const role of ['supplier', 'agent', 'auditor']) {
    for (const [name, args] of Object.entries({ CreateGrant: grant, ApprovePlan: approval, IssuePermit: issue,
      RevokeGrant: grantKey, RevokePermit: query })) await assert.rejects(l.call(name, args, role), denied);
  }
  const key = l.k.grant(grant.grantId);
  l.seed(key, { ...JSON.parse(l.state.get(key)), principalId: 'another' });
  await assert.rejects(l.call('IssuePermit', issue), denied);
  await assert.rejects(l.call('QueryPermit', query), denied);
  await assert.rejects(l.call('QueryHistory', { type: 'Grant', id: grant.grantId }), denied);
  assert.equal((await l.call('ListRecords', { type: 'Approval', limit: 10 })).items.length, 0);
});

test('snapshot rejects unsafe arithmetic, extra fields and mismatched task, supplier, hash or budget', async () => {
  const l = new Ledger();
  await l.call('CreateGrant', grant);
  const s = approval.planSnapshot;
  for (const edit of [{ quantity: Number.MAX_SAFE_INTEGER }, { amount: 1 }, { description: '' },
    { quoteVersion: 'a'.repeat(65) }, { warrantyMonths: -1 }, { deliveryDays: 1.5 }, { quantity: null }]) {
    await assert.rejects(l.call('ApprovePlan', { ...approval, planSnapshot: { ...s, ...edit } }), invalid);
  }
  for (const edit of [{ grantId: 'other' }, { taskId: 'other' }, { supplierId: 'other' }]) {
    await assert.rejects(l.call('ApprovePlan', approvalFor({ ...s, ...edit })), /PLAN_MISMATCH/);
  }
  await assert.rejects(l.call('ApprovePlan', { ...approval, planSnapshot: { ...s, deliveryDays: 3 } }), /PLAN_MISMATCH/);
  await assert.rejects(l.call('ApprovePlan', approvalFor({ ...s, unitPrice: 22000, amount: 220000 })), /BUDGET_EXCEEDED/);
  assert.equal(l.state.size, 1);
});

test('concurrent proposals read both keys, only one simulated commit wins', async () => {
  const l = new Ledger();
  await l.call('CreateGrant', grant);
  await l.call('ApprovePlan', approval);
  const proposals = Array.from({ length: 10 }, () => l.prepare());
  const permits = await Promise.all(proposals.map(p => transactions.IssuePermit(p.ctx, issue)));
  assert.ok(permits.every(p => p.permitId === query.permitId));
  assert.equal(proposals.filter(p => p.commit()).length, 1);
  assert.deepEqual(await l.call('IssuePermit', issue), permits[0]);
  assert.equal((await l.call('QueryApproval', issue)).permitId, query.permitId);
  assert.equal(l.history.get(l.k.permit(query.permitId)).length, 1);
});

test('failed second write leaves no committed approval link; retry succeeds', async () => {
  const l = new Ledger();
  await l.call('CreateGrant', grant);
  await l.call('ApprovePlan', approval);
  const { ctx } = l.prepare();
  const write = ctx.stub.putState;
  ctx.stub.putState = async (k, v) => {
    if (k === l.k.permit(query.permitId)) throw Error('mock I/O failure');
    await write(k, v);
  };
  await assert.rejects(transactions.IssuePermit(ctx, issue), /mock .* failure/);
  assert.equal((await l.call('QueryApproval', issue)).permitId, '');
  await assert.rejects(l.call('QueryPermit', query), /NOT_FOUND/);
  assert.equal((await l.call('IssuePermit', issue)).permitId, query.permitId);
});

test('revocation blocks new approval and issuance including a stale proposal', async () => {
  const l = new Ledger();
  await l.call('CreateGrant', grant);
  await l.call('ApprovePlan', approval);
  const pending = l.prepare();
  await transactions.IssuePermit(pending.ctx, issue);
  const revoked = await l.call('RevokeGrant', grantKey);
  assert.equal(pending.commit(), false);
  assert.deepEqual(await l.call('RevokeGrant', grantKey), revoked);
  assert.deepEqual(await l.call('CreateGrant', grant), revoked);
  await assert.rejects(l.call('ApprovePlan', { ...approval, approvalId: 'new' }), /GRANT_REVOKED/);
  await assert.rejects(l.call('IssuePermit', issue), /GRANT_REVOKED/);
});

test('immutable input replay never resets links or revoked status', async () => {
  const l = new Ledger();
  await l.issued();
  const revoked = await l.call('RevokePermit', query);
  assert.deepEqual(await l.call('RevokePermit', query), revoked);
  await l.call('RevokeGrant', grantKey);
  assert.deepEqual(await l.call('IssuePermit', issue), revoked);
  assert.equal((await l.call('ApprovePlan', approval)).permitId, query.permitId);
  await assert.rejects(l.call('CreateGrant', { ...grant, budgetLimit: 42 }), conflict);
  await assert.rejects(l.call('ApprovePlan', approvalFor({ ...approval.planSnapshot, warrantyMonths: 25 })), conflict);
  await assert.rejects(l.call('IssuePermit', { ...issue, permitId: 'p_other' }), invalid);
});

test('after consumption and grant revocation, every original request replays without another write', async () => {
  const l = new Ledger();
  const { orderId } = await l.consumed();
  const { execution, order } = await l.call('QueryExecution', { requestId: consumption.requestId }, 'agent');
  const permit = await l.call('QueryPermit', query);
  const linked = await l.call('QueryApproval', issue);
  assert.equal(permit.status, 'Consumed');
  assert.equal(permit.executionId, execution.executionId);
  assert.equal(order.orderId, orderId);
  assert.equal(permit.lastTxId, execution.consumeTxId);
  await assert.rejects(l.call('RevokePermit', query), /INVALID_STATE/);
  const revoked = await l.call('RevokeGrant', grantKey);
  assert.equal(revoked.status, 'Revoked');
  assert.equal(revoked.budgetUsed, consumption.amount);
  for (const [method, input, expected, role] of [
    ['CreateGrant', grant, revoked], ['ApprovePlan', approval, linked], ['IssuePermit', issue, permit],
    ['RevokeGrant', grantKey, revoked],
    ['ConsumePermitAndCreateOrder', consumption, { execution, order, permit, grant: revoked }, 'agent'],
  ]) {
    const { ctx, writes } = l.prepare(role);
    assert.deepEqual(await transactions[method](ctx, input), expected);
    assert.equal(writes.size, 0, method);
  }
  const history = await l.call('QueryHistory', { type: 'Grant', id: grant.grantId }, 'auditor');
  assert.deepEqual(history.items.map(h => h.txId), [revoked.lastTxId, execution.consumeTxId, revoked.createTxId]);
});

test('consumption invalidates both stale revocations; a fresh grant revocation keeps the debit', async () => {
  const l = new Ledger();
  await l.issued();
  const g = l.prepare(), p = l.prepare();
  await transactions.RevokeGrant(g.ctx, grantKey);
  await transactions.RevokePermit(p.ctx, query);
  const first = await l.call('ConsumePermitAndCreateOrder', consumption, 'agent');
  assert.equal(g.commit(), false);
  assert.equal(p.commit(), false);
  assert.deepEqual(await l.call('QueryGrant', grantKey), first.grant);
  await assert.rejects(l.call('RevokePermit', query), /INVALID_STATE/);
  assert.equal((await l.call('RevokeGrant', grantKey)).budgetUsed, consumption.amount);
  assert.deepEqual(await l.call('IssuePermit', issue), first.permit);
  assert.deepEqual(await l.call('QueryOrder', { orderId: first.order.orderId }, 'auditor'), first.order);
});

test('revoking a grant preserves existing permits but blocks unissued approvals and new consumption', async () => {
  const l = new Ledger();
  const permit = await l.issued();
  const other = { approvalId: 'not_issued' };
  await l.call('ApprovePlan', { ...approval, ...other });
  const revoked = await l.call('RevokeGrant', grantKey);
  assert.deepEqual(await l.call('IssuePermit', issue), permit);
  await assert.rejects(l.call('IssuePermit', other), /GRANT_REVOKED/);
  assert.equal((await l.call('QueryApproval', other)).permitId, '');
  await assert.rejects(l.call('ConsumePermitAndCreateOrder', consumption, 'agent'), /GRANT_REVOKED/);
  await assert.rejects(l.call('QueryExecution', { requestId: consumption.requestId }, 'agent'), /NOT_FOUND/);
  assert.deepEqual(await l.call('QueryGrant', grantKey), revoked);
  assert.equal(revoked.budgetUsed, 0);
  for (const type of ['Order', 'Execution']) {
    assert.deepEqual((await l.call('ListRecords', { type, limit: 1 }, 'auditor')).items, []);
  }
});

test('pagination, cursor scope, history order, deletion marker and invalid filters', async () => {
  const l = new Ledger();
  await l.issued();
  await l.call('CreateGrant', { ...grant, grantId: 'z2' });
  const page = { type: 'Grant', limit: 1 };
  const { items, bookmark } = await l.call('ListRecords', page, 'auditor');
  assert.equal(items[0].grantId, grant.grantId);
  assert.ok(bookmark);
  const next = await l.call('ListRecords', { ...page, bookmark }, 'agent');
  assert.equal(next.items[0].grantId, 'z2');
  assert.equal(next.bookmark, '');
  for (const edit of [{ type: 'toString' }, { limit: 0 }, { limit: 101 }, { bookmark: '' }, { bookmark: null },
    { bookmark: 'invalid' }, { type: 'Approval', bookmark }]) {
    await assert.rejects(l.call('ListRecords', { ...page, ...edit }), invalid);
  }
  l.history.get(l.k.approval(issue.approvalId)).push({ isDelete: true, txId: 'old' });
  const h = await l.call('QueryHistory', { type: 'Approval', id: issue.approvalId }, 'auditor');
  assert.deepEqual(h.items.map(i => i.value?.permitId ?? null), [query.permitId, '', null]);
});

test('supplier access is derived from an actual order, not the grant allowlist', async () => {
  const l = new Ledger();
  await l.issued();
  await assert.rejects(l.call('QueryGrant', grantKey, 'supplier'), denied);
  await assert.rejects(l.call('QueryPermit', query, 'supplier'), denied);
  assert.deepEqual((await l.call('ListRecords', { type: 'Approval', limit: 5 }, 'supplier')).items, []);
  await l.consumed();
  for (const [name, input] of [['QueryGrant', grantKey], ['QueryApproval', issue], ['QueryPermit', query]]) {
    await l.call(name, input, 'supplier');
  }
  const unrelated = { approvalId: 'unrelated' };
  const other = new Ledger();
  await other.issued();
  await other.call('ApprovePlan', { ...approval, ...unrelated });
  await other.consumed();
  await assert.rejects(other.call('QueryApproval', unrelated, 'supplier'), denied);
});

test('evidence ownership, unique ID, ordered association and invalid parent references', async () => {
  const l = new Ledger();
  const order = await l.consumed();
  const key = { evidenceId: 'ev1' };
  const input = { ...key, ...order, kind: 'EXECUTION_LOG', sha256: cp.sha256Bytes('abc') };
  for (const role of ['agent', 'auditor']) await assert.rejects(l.call('RegisterEvidence', input, role), denied);
  const first = await l.call('RegisterEvidence', input);
  assert.deepEqual(await l.call('RegisterEvidence', input), first);
  await assert.rejects(l.call('RegisterEvidence', { ...input, sha256: 'f'.repeat(64) }), conflict);
  await assert.rejects(l.call('RegisterEvidence', input, 'supplier'), conflict);
  await assert.rejects(l.call('RegisterEvidence', { ...input, kind: 'other' }), invalid);
  await assert.rejects(l.call('RegisterEvidence', { ...input, orderId: 'unknown' }), /NOT_FOUND/);
  const second = await l.call('RegisterEvidence', { ...input, evidenceId: 'ev2' }, 'supplier');
  for (const role of ['supervisor', 'agent', 'supplier', 'auditor']) {
    assert.deepEqual(await l.call('QueryEvidence', key, role), first);
    assert.deepEqual(await l.call('ListEvidence', order, role), { items: [first, second] });
  }
  const k = l.k.order(order.orderId);
  l.seed(k, { ...JSON.parse(l.state.get(k)), supplierId: 'other' });
  await assert.rejects(l.call('QueryEvidence', key, 'supplier'), /INVALID_STATE/);
});
