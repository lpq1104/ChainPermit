const test = require('node:test');
const assert = require('node:assert/strict');
const { transactions } = require('../dist');
const { Ledger, cp, grant, approval, issue, query, consumption } = require('./ledger.cjs');

const key = { evidenceId: 'evidence_1' };
const evidence = order => ({ ...key, ...order, kind: 'AGENT_TRACE', sha256: cp.sha256Bytes(Buffer.from([0, 255])) });
const denied = /CP_ERROR:FORBIDDEN:/;
const conflict = /CP_ERROR:IDEMPOTENCY_CONFLICT:/;

test('unrelated callers cannot read evidence, enumerate its order or replay the registration', async () => {
  const l = new Ledger();
  const order = await l.consumed();
  const input = evidence(order);
  const first = await l.call('RegisterEvidence', input);
  for (const role of ['supervisor', 'agent', 'supplier']) {
    const { ctx, writes } = l.prepare(role);
    // Model a different authenticated principal of the same role, not a caller-supplied ID.
    ctx.caller = { ...ctx.caller, canonicalIdentity: 'different', supplierId: 'different' };
    await assert.rejects(transactions.QueryEvidence(ctx, key), denied);
    await assert.rejects(transactions.ListEvidence(ctx, order), denied);
    await assert.rejects(transactions.RegisterEvidence(ctx, input), denied);
    assert.equal(writes.size, 0);
  }
  for (const extra of [{ registrantIdentity: first.registrantIdentity }, { sha256: 'not-a-hash' },
    { contentBase64: 'AP8=' }]) {
    await assert.rejects(l.call('RegisterEvidence', { ...input, ...extra }), /INVALID_ARGUMENT/);
  }
  assert.deepEqual(await l.call('QueryEvidence', key, 'auditor'), first);
});

test('one evidence ID cannot move to another real order or change kind, signer or bytes', async () => {
  const l = new Ledger();
  const firstOrder = await l.consumed();
  const otherGrant = { ...grant, grantId: 'second_grant', taskId: 'second_task' };
  await l.call('CreateGrant', otherGrant);
  const { grantId, taskId } = otherGrant;
  const planSnapshot = { ...approval.planSnapshot, grantId, taskId };
  const planHash = cp.planHash(planSnapshot);
  const approvalId = 'second_approval';
  await l.call('ApprovePlan', { approvalId, grantId, planSnapshot, planHash });
  const { permitId } = await l.call('IssuePermit', { approvalId });
  const { order } = await l.call('ConsumePermitAndCreateOrder', { ...consumption, permitId,
    planSnapshot, planHash, requestId: 'second_request' }, 'agent');
  const secondOrder = { orderId: order.orderId };
  const input = evidence(firstOrder);
  const record = await l.call('RegisterEvidence', input, 'supplier');
  for (const change of [secondOrder, { kind: 'QUOTE_SNAPSHOT' }, { sha256: cp.sha256Bytes('different') }]) {
    await assert.rejects(l.call('RegisterEvidence', { ...input, ...change }, 'supplier'), conflict);
  }
  await assert.rejects(l.call('RegisterEvidence', input), conflict);
  const other = await l.call('RegisterEvidence', { ...input, ...secondOrder, evidenceId: 'evidence_2' });
  for (const role of ['supervisor', 'agent', 'supplier', 'auditor']) {
    assert.deepEqual(await l.call('ListEvidence', firstOrder, role), { items: [record] });
    assert.deepEqual(await l.call('ListEvidence', secondOrder, role), { items: [other] });
  }
  l.seed(l.k.orderEvidence(order.orderId, key.evidenceId), key.evidenceId);
  await assert.rejects(l.call('ListEvidence', secondOrder, 'auditor'), /INVALID_STATE/);
});

test('concurrent evidence proposals commit one record and index; equal retries write nothing', async () => {
  const l = new Ledger();
  const order = await l.consumed();
  const input = evidence(order);
  const altered = { ...input, sha256: cp.sha256Bytes('changed') };
  const proposals = [l.prepare(), l.prepare(), l.prepare()];
  const [first] = await Promise.all(proposals.map((p, i) =>
    transactions.RegisterEvidence(p.ctx, i === 2 ? altered : input)));
  assert.deepEqual(proposals.map(p => p.commit()), [true, false, false]);
  const replay = l.prepare();
  assert.deepEqual(await transactions.RegisterEvidence(replay.ctx, input), first);
  assert.equal(replay.writes.size, 0);
  await assert.rejects(l.call('RegisterEvidence', altered), conflict);
  for (const k of [l.k.evidence(key.evidenceId), l.k.orderEvidence(order.orderId, key.evidenceId)]) {
    assert.deepEqual(l.history.get(k).map(h => h.txId), [first.createTxId]);
  }
  assert.deepEqual(await l.call('ListEvidence', order, 'auditor'), { items: [first] });
});

test('failed order index write leaves no partial evidence, retry uses the original ID', async () => {
  const l = new Ledger();
  const order = await l.consumed();
  const input = evidence(order);
  const { ctx } = l.prepare();
  const put = ctx.stub.putState;
  ctx.stub.putState = async (k, v) => {
    if (k === l.k.orderEvidence(order.orderId, key.evidenceId)) throw Error('index unavailable');
    return put(k, v);
  };
  await assert.rejects(transactions.RegisterEvidence(ctx, input), /index unavailable/);
  await assert.rejects(l.call('QueryEvidence', key, 'auditor'), /NOT_FOUND/);
  assert.deepEqual(await l.call('ListEvidence', order), { items: [] });
  const recovered = await l.call('RegisterEvidence', input);
  assert.deepEqual(await l.call('ListEvidence', order, 'auditor'), { items: [recovered] });
});

test('supplier list and history visibility follows the consumed approval, even after revocation', async () => {
  const l = new Ledger();
  await l.issued();
  const unrelated = { approvalId: 'other_approval' };
  await l.call('ApprovePlan', { ...approval, ...unrelated });
  const other = await l.call('IssuePermit', unrelated);
  const history = (type, id) => l.call('QueryHistory', { type, id }, 'supplier');
  const rows = [['Grant', grant.grantId, 'grantId'], ['Approval', issue.approvalId, 'approvalId'],
    ['Permit', query.permitId, 'permitId']];
  for (const [type, id] of rows) await assert.rejects(history(type, id), denied);
  await l.call('ConsumePermitAndCreateOrder', consumption, 'agent');
  await l.call('RevokeGrant', { grantId: grant.grantId });
  await assert.rejects(history('Approval', unrelated.approvalId), denied);
  await assert.rejects(history('Permit', other.permitId), denied);
  for (const [type, id, field] of rows) {
    const visible = [];
    let bookmark;
    do {
      const page = await l.call('ListRecords', { type, limit: 1, bookmark }, 'supplier');
      visible.push(...page.items.map(item => item[field]));
      bookmark = page.bookmark;
    } while (bookmark);
    assert.deepEqual(visible, [id]);
    assert.deepEqual(await history(type, id), await l.call('QueryHistory', { type, id }, 'auditor'));
  }
});
