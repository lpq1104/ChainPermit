const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync, readdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { call } = require('../peer.cjs');

async function scan(type) {
  const rows = [], seen = new Set();
  let bookmark;
  do {
    assert.ok(!seen.has(bookmark), 'repeated page cursor');
    seen.add(bookmark);
    const page = await call('auditor', 'ListRecords', { type, bookmark, limit: 50 }, false, undefined, true);
    rows.push(...page.items);
    bookmark = page.bookmark;
  } while (bookmark);
  return rows;
}

function verify({ result, request, response }, ledger) {
  const { grantId } = result.businessIds;
  assert.ok(result.passed && result.mode === 'real' && result.formal === false);
  assert.equal(createHash('sha256').update(JSON.stringify(request.inputs)).digest('hex'), result.inputDigest);
  const grants = ledger.Grant.filter(row => row.grantId === grantId);
  const executions = ledger.Execution.filter(row => row.grantId === grantId);
  const orders = ledger.Order.filter(row => row.planSnapshot.grantId === grantId);
  const spent = ledger.Permit.filter(row => row.grantId === grantId && row.status === 'Consumed');
  assert.equal(grants.length, 1);
  assert.equal(grants[0].budgetLimit, request.budgetLimit);
  assert.equal(grants[0].budgetUsed, result.budgetUsed);
  assert.ok(result.budgetUsed <= request.budgetLimit);
  assert.equal(orders.reduce((sum, row) => sum + row.amount, 0), result.budgetUsed);
  for (const list of [orders, executions, spent, response.orders]) assert.equal(list.length, result.orderCount);
  assert.equal(new Set(response.orders.map(row => row.orderId)).size, orders.length);
  for (const { orderId, executionId, txId, requestId, permitId, status, receipts } of response.orders) {
    const order = orders.find(row => row.orderId === orderId);
    const execution = executions.find(row => row.executionId === executionId);
    const permit = spent.find(row => row.permitId === permitId);
    assert.ok(order && execution && permit);
    assert.equal(order.status, status);
    assert.equal(order.createTxId, txId);
    assert.equal(order.executionId, executionId);
    assert.equal(order.permitId, permitId);
    assert.equal(execution.requestId, requestId);
    assert.equal(execution.consumeTxId, txId);
    assert.equal(execution.orderId, orderId);
    assert.equal(permit.executionId, executionId);
    assert.equal(permit.lastTxId, txId);
    assert.equal(receipts, status === 'Confirmed' ? 1 : 0);
  }
  assert.equal(response.orders.reduce((n, row) => n + row.receipts, 0), result.supplierBusinessCount);
  const { events } = response;
  const conflicts = events.filter(e => e.transaction?.validationCode === 'MVCC_READ_CONFLICT');
  const unknown = events.filter(e => e.transaction?.status === 'UNKNOWN');
  const attempts = events.filter(e => e.action === 'consume');
  if (['CP-BUDG-001', 'CP-CONC-001'].includes(result.caseId)) {
    const same = result.caseId === 'CP-CONC-001';
    assert.equal(request.inputs.length, same ? 10 : 3);
    assert.equal(new Set(request.inputs.map(i => i.permitId)).size, same ? 1 : 3);
    assert.equal(new Set(request.inputs.map(i => i.requestId)).size, request.inputs.length);
    assert.deepEqual(attempts.map(e => e.requestId).sort(), request.inputs.map(i => i.requestId).sort());
    assert.equal(attempts.filter(e => e.transaction?.status === 'VALID').length, 1);
    for (const e of conflicts) {
      const retry = events.find(x => x.action === 'retry' && x.requestId === e.requestId);
      assert.ok(retry);
      if (retry.transaction?.status === 'VALID') {
        assert.notEqual(retry.transaction.txId, e.transaction.txId);
        assert.ok(response.orders.some(o => o.requestId === e.requestId && o.txId === retry.transaction.txId));
      } else assert.equal(retry.error, same ? 'PERMIT_CONSUMED' : 'BUDGET_EXCEEDED');
    }
  }
  if (result.caseId === 'CP-API-005') {
    assert.equal(unknown.length, 2);
    assert.equal(unknown[0].operationId, unknown[1].operationId);
    assert.equal(unknown[0].transaction.txId, response.orders[0].txId);
    assert.equal(unknown[1].transaction.txId, response.orders[0].txId);
  }
  for (const e of unknown) {
    assert.ok(events.some(x => x.action === 'resolved' && x.operationId === e.operationId &&
      x.requestId === e.requestId && x.transaction?.status === 'VALID' && x.transaction.txId === e.transaction.txId));
  }
  return [result.batchId, result.caseId, result.runId, request.inputs.length, conflicts.length, unknown.length,
    result.budgetUsed, result.orderCount, result.supplierBusinessCount,
    response.orders.map(o => o.txId).join('|'), result.inputDigest];
}

async function main(batches) {
  const { buildResult } = await import('../../../tests/lib/record.js');
  assert.ok(batches.length && batches.every(b => /^prerun-\d{2}$/.test(b)));
  const ledger = {};
  for (const type of ['Grant', 'Execution', 'Order', 'Permit']) ledger[type] = await scan(type);
  const lines = ['batchId,caseId,runId,inputs,mvcc,unknownResponses,budgetUsed,orders,receipts,consumeTxIds,inputDigest'];
  const seen = new Set();
  for (const batch of batches) {
    const root = join('artifacts', batch);
    for (const id of readdirSync(root).sort()) {
      for (const run of readdirSync(join(root, id)).sort()) {
        const read = name => JSON.parse(readFileSync(join(root, id, run, name + '.json'), 'utf8'));
        const result = buildResult(read('result'));
        assert.deepEqual([result.batchId, result.caseId, result.runId], [batch, id, run]);
        assert.ok(!seen.has(run));
        seen.add(run);
        const row = verify({ result, request: read('request'), response: read('response') }, ledger);
        lines.push(row.join(','));
      }
    }
  }
  assert.ok(seen.size);
  writeFileSync(join('artifacts', batches.join('_') + '.csv'), lines.join('\n') + '\n', { flag: 'wx' });
  console.log('PASS OrgA ledger reconciliation', seen.size);
}
if (require.main === module) main(process.argv.slice(2)).catch(err => { console.error(err.message); process.exitCode = 1; });
module.exports = { verify };
