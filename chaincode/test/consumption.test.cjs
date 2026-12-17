const test = require('node:test');
const assert = require('node:assert/strict');
const { Ledger, cp, who, grant, approval, query, fixture } = require('./ledger.cjs');
const { transactions } = require('../dist');
const use = 'ConsumePermitAndCreateOrder';
const input = { ...query, requestId: fixture.ids.requestId, planSnapshot: approval.planSnapshot,
  planHash: approval.planHash, supplierId: approval.planSnapshot.supplierId, amount: approval.planSnapshot.amount,
  action: 'CREATE_ORDER' };
const byRequest = { requestId: input.requestId };
const byGrant = { grantId: grant.grantId };
const eid = cp.executionId(grant.agentIdentity, input.requestId);
const oid = cp.orderId(eid);
const confirm = { orderId: oid, confirmationId: cp.confirmationId(oid) };
const consume = (l, changes = {}) => l.call(use, { ...input, ...changes }, 'agent');
const grantState = l => l.call('QueryGrant', byGrant);
async function ready() {
  const l = new Ledger();
  await l.issued();
  return l;
}

test('consumption writes exactly five linked keys, scoped to the actual agent', async () => {
  const l = await ready();
  const { ctx, writes, commit } = l.prepare('agent');
  const result = await transactions[use](ctx, input);
  const { execution, order, permit, grant: updated } = result;
  const index = l.k.request(grant.agentIdentity, input.requestId);
  assert.deepEqual(new Set(writes.keys()), new Set([l.k.grant(grant.grantId), l.k.permit(query.permitId),
    l.k.order(oid), l.k.execution(eid), index]));
  assert.deepEqual(JSON.parse(writes.get(index)), { payloadHash: cp.payloadHash(input), executionId: eid });
  assert.equal(execution.callerIdentity, grant.agentIdentity);
  assert.equal(execution.executionId, eid);
  assert.equal(order.orderId, oid);
  assert.equal(order.status, 'PendingSupplier');
  assert.equal(order.supplierConfirmation, null);
  assert.equal(permit.status, 'Consumed');
  assert.equal(permit.executionId, eid);
  assert.equal(updated.budgetUsed, input.amount);
  for (const tx of [execution.consumeTxId, execution.createTxId, order.createTxId, permit.lastTxId,
    updated.lastTxId]) assert.equal(tx, ctx.tx);
  assert.ok(commit());
  assert.deepEqual(await l.call('QueryExecution', byRequest, 'agent'), { execution, order });
});

test('rejects substituted fields, incomplete or stale snapshots, wrong bindings and unsafe amounts', async () => {
  const l = await ready();
  for (const change of [{ amount: 0 }, { amount: 2 ** 53 }, { action: 'OTHER' }, { requestId: 'bad/key' },
    { callerIdentity: grant.agentIdentity }, { planHash: 'bad' }, { planSnapshot: {} }, { planSnapshot: null },
    { planSnapshot: { ...input.planSnapshot, quantity: Number.MAX_SAFE_INTEGER } }]) {
    await assert.rejects(consume(l, change), /INVALID_ARGUMENT/);
  }
  for (const change of [{ amount: input.amount - 1 }, { supplierId: 'other' }, { planHash: '0'.repeat(64) }]) {
    await assert.rejects(consume(l, change), /PLAN_MISMATCH/);
  }
  for (const diff of [{ deliveryDays: 1 }, { warrantyMonths: 12 }, { taskId: 'other' }, { grantId: 'other' },
    { supplierId: 'other' }, { quoteVersion: 'v2' }, { productId: 'other' }, { quantity: 1, unitPrice: input.amount }]) {
    const planSnapshot = { ...input.planSnapshot, ...diff };
    await assert.rejects(consume(l, { planSnapshot, planHash: cp.planHash(planSnapshot) }), /PLAN_MISMATCH/);
  }
  assert.equal((await grantState(l)).budgetUsed, 0);
  assert.equal(l.state.size, 3);
});

test('consumption, recovery and confirmation enforce certificate roles and IDs', async () => {
  const l = await ready();
  for (const role of ['supervisor', 'supplier', 'auditor']) {
    await assert.rejects(l.call(use, input, role), /FORBIDDEN/);
    await assert.rejects(l.call('QueryExecution', byRequest, role), /FORBIDDEN/);
  }
  const agent = l.prepare('agent').ctx;
  agent.caller = { ...agent.caller, canonicalIdentity: 'different' };
  await assert.rejects(transactions[use](agent, input), /IDENTITY_MISMATCH/);
  await consume(l);
  await assert.rejects(transactions.QueryExecution(agent, byRequest), /NOT_FOUND/);
  for (const role of ['supervisor', 'agent', 'auditor']) {
    await assert.rejects(l.call('ConfirmOrder', confirm, role), /FORBIDDEN/);
  }
  const supplier = l.prepare('supplier').ctx;
  supplier.caller = { ...supplier.caller, supplierId: 'unrelated' };
  await assert.rejects(transactions.ConfirmOrder(supplier, confirm), /FORBIDDEN/);
  await assert.rejects(transactions.QueryOrder(supplier, { orderId: oid }), /FORBIDDEN/);
  await assert.rejects(transactions.QueryExecutionById(supplier, { executionId: eid }), /FORBIDDEN/);
  for (const [type, id] of [['Order', oid], ['Execution', eid]]) {
    assert.deepEqual((await transactions.ListRecords(supplier, { type, limit: 1 })).items, []);
    await assert.rejects(transactions.QueryHistory(supplier, { type, id }), /FORBIDDEN/);
  }
});

test('replay after revocation and supplier confirmation returns current objects and writes nothing', async () => {
  const l = await ready();
  const first = await consume(l);
  const revoked = await l.call('RevokeGrant', byGrant);
  const confirmed = await l.call('ConfirmOrder', confirm, 'supplier');
  const { ctx, writes } = l.prepare('agent');
  const reversed = Object.fromEntries(Object.entries(input.planSnapshot).reverse());
  const replay = await transactions[use](ctx, { ...input, planSnapshot: reversed });
  assert.deepEqual(replay, { ...first, grant: revoked, order: confirmed });
  assert.equal(writes.size, 0);
  assert.equal(revoked.budgetUsed, input.amount);
  await assert.rejects(consume(l, { requestId: 'second' }), /PERMIT_CONSUMED/);
  await assert.rejects(l.call('RevokePermit', query), /INVALID_STATE/);
});

test('changed payload conflicts, forged snapshot cannot bypass replay validation', async () => {
  const l = await ready();
  const before = await consume(l);
  const planSnapshot = { ...input.planSnapshot, quoteId: 'quote_D' };
  for (const change of [{ amount: 1 }, { supplierId: 'other' }, { permitId: 'other' },
    { planSnapshot, planHash: cp.planHash(planSnapshot) }]) {
    await assert.rejects(consume(l, change), /IDEMPOTENCY_CONFLICT/);
  }
  await assert.rejects(consume(l, { planSnapshot }), /PLAN_MISMATCH/);
  assert.deepEqual(await consume(l), before);
  assert.equal(l.state.size, 6);
});

test('ten concurrent requests per permit have one winner, same-ID losers recover it', async () => {
  for (const duplicate of [true, false]) {
    const l = await ready();
    const proposals = Array.from({ length: 10 }, () => l.prepare('agent'));
    const results = await Promise.all(proposals.map((p, i) => transactions[use](p.ctx,
      { ...input, requestId: duplicate ? input.requestId : 'request_' + i })));
    assert.equal(proposals.filter(p => p.commit()).length, 1);
    if (duplicate) assert.deepEqual(await consume(l), results[0]);
    else await assert.rejects(consume(l, { requestId: 'request_1' }), /PERMIT_CONSUMED/);
    assert.equal((await grantState(l)).budgetUsed, input.amount);
    assert.equal((await l.call('ListRecords', { type: 'Order', limit: 10 })).items.length, 1);
  }
});

test('three independent permits conflict on the shared budget; retry rechecks remaining funds', async () => {
  const l = await ready();
  const requests = [input];
  for (const approvalId of ['second', 'third']) {
    await l.call('ApprovePlan', { ...approval, approvalId });
    const p = await l.call('IssuePermit', { approvalId });
    requests.push({ ...input, permitId: p.permitId, requestId: approvalId });
  }
  const proposals = requests.map(() => l.prepare('agent'));
  await Promise.all(proposals.map((p, i) => transactions[use](p.ctx, requests[i])));
  assert.equal(proposals.filter(p => p.commit()).length, 1);
  for (const request of requests.slice(1)) {
    await assert.rejects(consume(l, request), /BUDGET_EXCEEDED/);
    assert.equal((await l.call('QueryPermit', { permitId: request.permitId })).status, 'Active');
  }
  assert.equal((await grantState(l)).budgetUsed, input.amount);
});

test('a pending request can appear absent, then recover the original commit after a conflicting retry', async () => {
  const l = await ready();
  const original = l.prepare('agent');
  const retry = l.prepare('agent');
  const { execution, order } = await transactions[use](original.ctx, input);
  await assert.rejects(l.call('QueryExecution', byRequest, 'agent'), /NOT_FOUND/);
  await transactions[use](retry.ctx, input);
  assert.ok(original.commit());
  assert.equal(retry.commit(), false);
  assert.deepEqual(await l.call('QueryExecution', byRequest, 'agent'), { execution, order });
  assert.equal((await consume(l)).execution.consumeTxId, original.ctx.tx);
  assert.equal((await grantState(l)).budgetUsed, input.amount);
  for (const [type, id] of [['Execution', eid], ['Order', oid]]) {
    const history = await l.call('QueryHistory', { type, id });
    assert.deepEqual(history.items.map(entry => entry.txId), [original.ctx.tx]);
  }
});

test('different permits racing for one request ID cannot replace the winner on retry', async () => {
  const l = await ready();
  const approvalId = 'alternate';
  await l.call('ApprovePlan', { ...approval, approvalId });
  const alternate = await l.call('IssuePermit', { approvalId });
  const changed = { ...input, permitId: alternate.permitId };
  const a = l.prepare('agent'), b = l.prepare('agent');
  await transactions[use](a.ctx, input);
  const { execution, order } = await transactions[use](b.ctx, changed);
  assert.ok(b.commit());
  assert.equal(a.commit(), false);
  await assert.rejects(consume(l), /IDEMPOTENCY_CONFLICT/);
  assert.deepEqual(await l.call('QueryExecution', byRequest, 'agent'), { execution, order });
  assert.equal((await l.call('QueryPermit', query)).status, 'Active');
  assert.equal((await grantState(l)).budgetUsed, input.amount);
});

test('after MVCC invalidation the original ID can use the remaining budget exactly once', async () => {
  const l = new Ledger();
  await l.call('CreateGrant', { ...grant, budgetLimit: 2 * input.amount });
  const requests = [];
  for (const approvalId of ['first', 'second', 'third']) {
    await l.call('ApprovePlan', { ...approval, approvalId });
    const { permitId } = await l.call('IssuePermit', { approvalId });
    requests.push({ ...input, permitId, requestId: approvalId });
  }
  const proposals = requests.map(() => l.prepare('agent'));
  await Promise.all(proposals.map((p, i) => transactions[use](p.ctx, requests[i])));
  assert.deepEqual(proposals.map(p => p.commit()), [true, false, false]);
  for (const { requestId, permitId } of requests.slice(1)) {
    await assert.rejects(l.call('QueryExecution', { requestId }, 'agent'), /NOT_FOUND/);
    assert.equal((await l.call('QueryPermit', { permitId })).status, 'Active');
  }
  const recovered = await consume(l, requests[1]);
  assert.equal(recovered.execution.requestId, requests[1].requestId);
  assert.deepEqual(await consume(l, requests[1]), recovered);
  await assert.rejects(consume(l, requests[2]), /BUDGET_EXCEEDED/);
  assert.equal((await grantState(l)).budgetUsed, 2 * input.amount);
  for (const type of ['Execution', 'Order']) {
    assert.equal((await l.call('ListRecords', { type, limit: 10 })).items.length, 2);
  }
});

test('safe budget subtraction accepts exact limit and rejects overflow', async () => {
  for (const excess of [0, 1]) {
    const l = await ready();
    const budgetLimit = Number.MAX_SAFE_INTEGER;
    l.seed(l.k.grant(grant.grantId), { ...await grantState(l), budgetLimit, budgetUsed: budgetLimit - input.amount + excess });
    if (excess) await assert.rejects(consume(l), /BUDGET_EXCEEDED/);
    else assert.equal((await consume(l)).grant.budgetUsed, budgetLimit);
  }
});

test('revocation wins against an uncommitted consume proposal, both permit and grant', async () => {
  for (const revokeGrant of [true, false]) {
    const l = await ready();
    const p = l.prepare('agent');
    await transactions[use](p.ctx, input);
    if (revokeGrant) await l.call('RevokeGrant', byGrant);
    else await l.call('RevokePermit', query);
    assert.equal(p.commit(), false);
    await assert.rejects(consume(l), revokeGrant ? /GRANT_REVOKED/ : /PERMIT_REVOKED/);
    assert.equal((await grantState(l)).budgetUsed, 0);
    await assert.rejects(l.call('QueryExecution', byRequest, 'agent'), /NOT_FOUND/);
  }
});

test('final write failure leaves the committed snapshot untouched, missing index cannot overwrite results', async () => {
  const l = await ready();
  const { ctx } = l.prepare('agent');
  const index = l.k.request(grant.agentIdentity, input.requestId);
  const write = ctx.stub.putState;
  ctx.stub.putState = async (key, value) => {
    if (key === index) throw Error('mock ledger unavailable');
    return write(key, value);
  };
  await assert.rejects(transactions[use](ctx, input), /ledger unavailable/);
  assert.equal(l.state.size, 3);
  assert.equal((await grantState(l)).budgetUsed, 0);
  l.seed(l.k.order(oid), { orderId: oid });
  await assert.rejects(consume(l), /INVALID_STATE/);
  assert.equal((await l.call('QueryPermit', query)).status, 'Active');
});

test('fixed confirmation ID, concurrent confirmations, history, paging and cross-role queries', async () => {
  const l = await ready();
  const result = await consume(l);
  const wrong = { ...confirm, confirmationId: 'wrong' };
  await assert.rejects(l.call('ConfirmOrder', wrong, 'supplier'), /INVALID_ARGUMENT/);
  const a = l.prepare('supplier'), b = l.prepare('supplier');
  const order = await transactions.ConfirmOrder(a.ctx, confirm);
  await transactions.ConfirmOrder(b.ctx, confirm);
  assert.ok(a.commit());
  assert.equal(b.commit(), false);
  assert.equal(order.supplierConfirmation.supplierIdentity, who('supplier').canonicalIdentity);
  assert.equal(order.supplierConfirmation.confirmTxId, order.lastTxId);
  assert.deepEqual(await l.call('ConfirmOrder', confirm, 'supplier'), order);
  await assert.rejects(l.call('ConfirmOrder', wrong, 'supplier'), /IDEMPOTENCY_CONFLICT/);
  for (const role of ['auditor', 'agent', 'supervisor', 'supplier']) {
    assert.deepEqual(await l.call('QueryOrder', { orderId: oid }, role), order);
    assert.deepEqual(await l.call('QueryExecutionById', { executionId: eid }, role), { execution: result.execution, order });
    const h = await l.call('QueryHistory', { type: 'Order', id: oid }, role);
    assert.deepEqual(h.items.map(i => i.value.status), ['Confirmed', 'PendingSupplier']);
    assert.equal((await l.call('QueryHistory', { type: 'Execution', id: eid }, role)).items.length, 1);
    assert.deepEqual((await l.call('ListRecords', { type: 'Execution', limit: 5 }, role)).items, [result.execution]);
  }
});

test('broken links and mismatched recovery index are rejected', async () => {
  const l = await ready();
  const { execution } = await consume(l);
  l.seed(l.k.request(grant.agentIdentity, input.requestId), { executionId: 'other', payloadHash: execution.payloadHash });
  await assert.rejects(consume(l), /INVALID_STATE/);
  l.seed(l.k.execution(eid), { ...execution, callerIdentity: 'other' });
  await assert.rejects(l.call('QueryExecutionById', { executionId: eid }, 'supplier'), /INVALID_STATE/);
  await assert.rejects(l.call('ConfirmOrder', confirm, 'supplier'), /INVALID_STATE/);
});
