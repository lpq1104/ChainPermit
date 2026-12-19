const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync, readdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { call } = require('../peer.cjs');
const cp = require('../../dist/generated/chainpermit');

const audit = (method, args) => call('auditor', method, args, false, '45s', true);
async function scan(type) {
  const rows = [], seen = new Set();
  let bookmark;
  do {
    assert.ok(!seen.has(bookmark), 'pagination stalled');
    seen.add(bookmark);
    const page = await audit('ListRecords', { type, limit: 10, bookmark });
    rows.push(...page.items);
    bookmark = page.bookmark;
  } while (bookmark);
  return rows;
}

function verify(result, request, events, ledger, evidence) {
  const { businessIds: ids, txIds, orderCount, supplierBusinessCount, budgetUsed, caseId } = result;
  assert.ok(result.mode === 'real' && result.formal === false && result.passed && !result.undetermined);
  assert.equal(result.inputDigest, createHash('sha256').update(JSON.stringify(request)).digest('hex'));
  assert.equal(result.commit.status, 'VALID');
  assert.equal(result.commit.txId, txIds.issue);
  assert.equal(ids.grantId, request.grant.grantId);
  assert.equal(ids.approvalId, request.approvalId);
  assert.equal(ids.permitId, cp.permitId(ids.approvalId));
  const byGrant = type => ledger[type].filter(row => row.grantId === ids.grantId);
  const grants = byGrant('Grant'), approvals = byGrant('Approval'), permits = byGrant('Permit');
  const orders = ledger.Order.filter(o => o.planSnapshot.grantId === ids.grantId);
  const executions = byGrant('Execution');
  for (const set of [grants, approvals, permits]) assert.equal(set.length, 1);
  const [grant] = grants, [approval] = approvals, [permit] = permits;
  assert.equal(grant.createTxId, txIds.grant);
  assert.equal(grant.status, 'Active');
  assert.equal(grant.budgetUsed, budgetUsed);
  assert.equal(grant.budgetLimit, request.grant.budgetLimit);
  assert.equal(approval.approvalId, ids.approvalId);
  assert.equal(approval.createTxId, txIds.approval);
  assert.equal(approval.lastTxId, txIds.issue);
  assert.equal(approval.permitId, ids.permitId);
  assert.deepEqual(approval.planSnapshot, request.input.planSnapshot);
  assert.equal(approval.planHash, cp.planHash(approval.planSnapshot));
  assert.equal(permit.planHash, approval.planHash);
  assert.equal(permit.createTxId, txIds.issue);
  assert.equal(permit.permitId, ids.permitId);
  assert.equal(permit.approvalId, ids.approvalId);
  assert.equal(permit.status, txIds.revoke ? 'Revoked' : orderCount ? 'Consumed' : 'Active');
  assert.equal(permit.lastTxId, txIds.revoke || txIds.consume);
  assert.equal(orderCount, ids.orderId ? 1 : 0);
  assert.equal(orders.length, orderCount);
  assert.equal(executions.length, orderCount);
  assert.equal(budgetUsed, orders.reduce((sum, o) => sum + o.amount, 0));
  assert.ok(budgetUsed <= grant.budgetLimit);
  assert.equal(supplierBusinessCount, txIds.confirm ? 1 : 0);
  if (orderCount) {
    const [order] = orders, [execution] = executions;
    assert.equal(permit.executionId, ids.executionId);
    assert.equal(execution.executionId, ids.executionId);
    assert.equal(execution.consumeTxId, txIds.consume);
    assert.equal(order.orderId, ids.orderId);
    assert.equal(order.permitId, ids.permitId);
    assert.equal(order.createTxId, txIds.consume);
    assert.equal(order.status, txIds.confirm ? 'Confirmed' : 'PendingSupplier');
    if (txIds.confirm) assert.equal(order.lastTxId, txIds.confirm);
  }
  const files = request.files || (request.file ? [request.file] : []);
  assert.equal(files.length, caseId.startsWith('CP-EVID-') ? 3 : caseId === 'CP-AUTHZ-001' ? 1 : 0);
  assert.equal(evidence.length, files.length);
  for (const file of files) {
    const entry = evidence.find(row => row.evidenceId === file.evidenceId);
    assert.equal(entry.orderId, ids.orderId);
    assert.equal(entry.kind, file.kind);
    assert.equal(entry.createTxId, txIds[file.kind] || txIds.evidence);
    assert.equal(entry.sha256, cp.sha256Bytes(Buffer.from(file.contentBase64, 'base64')));
  }
  const pending = events.filter(e => e.transaction?.status === 'UNKNOWN');
  assert.equal(pending.length, caseId === 'CP-API-004' ? 2 : 0);
  for (const e of pending) {
    assert.ok(e.operationId);
    assert.equal(e.transaction.txId, txIds[e.action]);
    assert.ok(events.some(x => x.action === e.action + '-resolved' && x.operationId === e.operationId &&
      x.transaction.status === 'VALID' && x.transaction.txId === e.transaction.txId && x.originalTxId === e.transaction.txId));
  }
  const race = events.filter(e => e.action === 'race');
  assert.equal(race.length, caseId === 'CP-PERMIT-001' ? 3 : 0);
  assert.equal(new Set(race.map(e => e.transaction.txId)).size, race.length);
  if (race.length) assert.ok(race.some(e => e.transaction.status === 'VALID' && e.transaction.txId === txIds.issue));
  const conflicts = race.filter(e => e.transaction.validationCode === 'MVCC_READ_CONFLICT');
  return [result.batchId, caseId, result.runId, permit.status, conflicts.length, pending.length, evidence.length,
    budgetUsed, orderCount, supplierBusinessCount, txIds.issue, result.inputDigest];
}

async function main(batches) {
  const { buildResult } = await import('../../../tests/lib/record.js');
  assert.ok(batches.length && batches.every(b => /^prerun-\d{2}$/.test(b)));
  const ledger = {};
  for (const type of ['Grant', 'Approval', 'Permit', 'Order', 'Execution']) ledger[type] = await scan(type);
  const lines = ['batchId,caseId,runId,permitStatus,mvcc,resolvedUnknown,evidence,budgetUsed,orders,receipts,issueTxId,inputDigest'];
  const seen = new Set();
  for (const batch of batches) {
    const root = join('artifacts', batch);
    for (const id of readdirSync(root).sort()) {
      const runs = readdirSync(join(root, id)).sort();
      assert.equal(runs.length, 3, 'expected three rounds for ' + id);
      for (const run of runs) {
        const read = name => JSON.parse(readFileSync(join(root, id, run, name + '.json'), 'utf8'));
        const result = buildResult(read('result'));
        assert.deepEqual([result.batchId, result.caseId, result.runId], [batch, id, run]);
        assert.ok(!seen.has(result.txIds.issue));
        seen.add(result.txIds.issue);
        const { orderId } = result.businessIds;
        const evidence = orderId ? (await audit('ListEvidence', { orderId })).items : [];
        lines.push(verify(result, read('request'), read('response'), ledger, evidence).join(','));
      }
    }
  }
  assert.ok(seen.size);
  writeFileSync(join('artifacts', batches.join('_') + '.csv'), lines.join('\n') + '\n', { flag: 'wx' });
  console.log('PASS OrgA authorization reconciliation', seen.size);
}
if (require.main === module) main(process.argv.slice(2)).catch(err => { console.error(err.stack); process.exitCode = 1; });
module.exports = { verify };
