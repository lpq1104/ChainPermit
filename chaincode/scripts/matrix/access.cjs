const assert = require('node:assert/strict');
const { call } = require('../peer.cjs');
const cp = require('../../dist/generated/chainpermit');

async function execute({ service, ids, input, events, consume, txIds, valid, supervisor, request }) {
  const { grantId, planId, approvalId, permitId } = ids;
  const read = (role, method, args) => call(role, method, args, false, '45s', true);
  async function denied(role, method, args, error = 'FORBIDDEN') {
    await assert.rejects(read(role, method, args), e => String(e.stderr).includes('CP_ERROR:' + error + ':'));
    events.push({ action: method, role, error, phase: ids.orderId ? 'after' : 'before' });
  }
  const others = ['other-supervisor', 'secondaryAgent', 'other-supplier'];
  const key = { permitId };
  const current = await read('auditor', 'QueryPermit', key);
  assert.equal(current.status, 'Active');
  assert.equal(current.createTxId, txIds.issue);
  const foreignId = approvalId + '_denied';
  const reply = await service.api('agent', 'approvals', { planId, approvalId: foreignId }, 403);
  assert.equal(reply.error.code, 'FORBIDDEN');
  events.push({ action: 'agent-approval', http: reply.http, error: reply.error.code });
  await denied('other-supervisor', 'ApprovePlan', { approvalId: foreignId, grantId,
    planSnapshot: input.planSnapshot, planHash: input.planHash });
  await denied('auditor', 'QueryApproval', { approvalId: foreignId }, 'NOT_FOUND');
  await denied('other-supervisor', 'RevokeGrant', { grantId });
  await denied('other-supervisor', 'RevokePermit', key);
  await denied('other-supervisor', 'IssuePermit', { approvalId });
  await denied('secondaryAgent', 'QueryExecution', { requestId: input.requestId }, 'NOT_FOUND');
  await denied('secondaryAgent', 'ConsumePermitAndCreateOrder', input, 'IDENTITY_MISMATCH');
  for (const role of [...others, 'supplier']) {
    await denied(role, 'QueryPermit', key);
    await denied(role, 'QueryHistory', { type: 'Approval', id: approvalId });
  }
  assert.deepEqual(await read('auditor', 'QueryPermit', key), current);
  const { orderId } = await consume();
  const content = Buffer.from(JSON.stringify({ orderId, requestId: input.requestId }));
  const evidenceId = ids.evidenceId = planId + '_log';
  request.file = { evidenceId, kind: 'EXECUTION_LOG', contentBase64: content.toString('base64') };
  const stored = valid('evidence', await supervisor('orders/' + orderId + '/evidence', request.file));
  assert.equal(stored.sha256, cp.sha256Bytes(content));
  for (const role of others) {
    await denied(role, 'QueryOrder', { orderId });
    await denied(role, 'QueryHistory', { type: 'Permit', id: permitId });
    await denied(role, 'QueryEvidence', { evidenceId });
    await denied(role, 'ListEvidence', { orderId });
    await denied(role, 'RegisterEvidence', { evidenceId, orderId, kind: stored.kind, sha256: stored.sha256 });
    const seen = new Set();
    let bookmark = '';
    do {
      assert.ok(!seen.has(bookmark), 'pagination stalled');
      seen.add(bookmark);
      const page = await read(role, 'ListRecords', { type: 'Order', limit: 2, ...(bookmark && { bookmark }) });
      assert.deepEqual(page.items, [], 'second identity must have no orders on the isolated ledger');
      bookmark = page.bookmark;
    } while (bookmark);
    events.push({ action: 'ListRecords', role, pages: seen.size, visible: 0 });
  }
  for (const role of ['agent', 'supplier', 'auditor']) {
    assert.deepEqual(await read(role, 'QueryEvidence', { evidenceId }), stored);
    const history = await read(role, 'QueryHistory', { type: 'Permit', id: permitId });
    assert.deepEqual(history.items.map(h => h.txId), [txIds.consume, txIds.issue]);
    events.push({ action: 'QueryHistory', role, txIds: history.items.map(h => h.txId) });
  }
  assert.deepEqual((await read('auditor', 'ListEvidence', { orderId })).items, [stored]);
}
module.exports = { execute };
