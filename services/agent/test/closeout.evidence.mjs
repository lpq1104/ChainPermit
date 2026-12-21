// Offline consistency checks for the archived pre-run. No live ledger or model calls.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { executionId, orderId, payloadHash, planHash } from '../dist/src/generated/chainpermit.js';
import { planIdFor, requestIdFor } from '../dist/src/planning.js';

const prefix = 'closeout_20261220_03';
function readResult(suffix) {
  const file = new URL(`../../../artifacts/ai-ui-closeout/${prefix}${suffix}/result.json`, import.meta.url);
  return JSON.parse(readFileSync(file, 'utf8'));
}

const first = readResult('');
const last = readResult('-resume-1797780609182');
const { completedRun: run, plan, permit, audit } = last;
const { execution, order } = last.execution;

test('the original run waited for approval with the same plan seen on resume', () => {
  for (const result of [first, last]) {
    assert.equal(result.prefix, prefix);
    assert.equal(result.formal, false);
    assert.equal(result.mode, 'real');
  }
  assert.equal(first.waitingRun.status, 'WaitingApproval');
  assert.equal(first.waitingRun.runId, run.runId);
  assert.equal(first.plan.status, 'PendingApproval');
  assert.equal(plan.status, 'Approved');
  assert.equal(plan.planId, planIdFor(run.runId, run.taskId));
  assert.equal(run.planId, plan.planId);
  assert.equal(plan.planSnapshot.taskId, run.taskId);
  assert.equal(first.waitingRun.planId, plan.planId);
  assert.equal(first.plan.planHash, plan.planHash);
  assert.equal(plan.planSnapshot.quoteId, 'quote_C');
  assert.equal(plan.planSnapshot.amount, 190000);
  assert.equal(last.traces.runId, run.runId);
  const submissions = last.traces.items.filter(t => t.tool === 'SubmitPlan');
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].output.model.mode, 'real');
  assert.equal(submissions[0].output.model.modelId, 'DeepSeek-V4.1-Flash');
});

test('execution and order match the original request and the shared digests', () => {
  const digest = planHash(first.plan.planSnapshot);
  for (const item of [plan, permit, execution, order, audit.execution, audit.order]) {
    assert.equal(item.planHash, digest);
  }
  assert.equal(planHash(plan.planSnapshot), digest);
  assert.equal(planHash(audit.order.planSnapshot), digest);
  assert.equal(run.status, 'Completed');
  assert.equal(run.requestId, requestIdFor(run.runId, run.taskId));
  assert.equal(first.completedRun.requestId, run.requestId);
  const consumes = last.traces.items.filter(t => t.tool === 'ConsumePermitAndCreateOrder');
  assert.equal(consumes.length, 1);
  assert.equal(consumes[0].businessIds.requestId, run.requestId);
  assert.equal(consumes[0].output.status, 'VALID');
  assert.equal(run.permitId, permit.permitId);
  assert.equal(permit.status, 'Consumed');
  const expected = payloadHash({ permitId: run.permitId, planHash: digest, action: 'CREATE_ORDER',
    supplierId: plan.planSnapshot.supplierId, amount: plan.planSnapshot.amount });
  assert.equal(run.executionId, executionId(execution.callerIdentity, run.requestId));
  for (const record of [first.execution.execution, execution, audit.execution]) {
    assert.equal(record.requestId, run.requestId);
    assert.equal(record.permitId, run.permitId);
    assert.equal(record.executionId, run.executionId);
    assert.equal(record.orderId, orderId(run.executionId));
    assert.equal(record.payloadHash, expected);
    assert.equal(record.consumeTxId, execution.consumeTxId);
  }
});

test('OrgA confirms the original order and one budget charge across the page checks', () => {
  assert.equal(last.passed, true);
  assert.equal(last.checks.length, 24);
  for (const check of last.checks) assert.equal(check.passed, true, check.name);
  assert.equal(audit.source.org, 'OrgA');
  assert.deepEqual(audit.missing, []);
  assert.equal(audit.grant.grantId, plan.planSnapshot.grantId);
  assert.equal(audit.grant.budgetUsed, plan.planSnapshot.amount);
  assert.equal(audit.permit.permitId, run.permitId);
  assert.equal(audit.permit.status, 'Consumed');
  assert.equal(first.execution.order.status, 'PendingSupplier');
  assert.equal(first.execution.order.orderId, execution.orderId);
  assert.equal(audit.order.orderId, execution.orderId);
  assert.equal(order.orderId, execution.orderId);
  assert.equal(audit.order.status, 'Confirmed');
  assert.equal(audit.order.supplierConfirmation.confirmTxId, order.supplierConfirmation.confirmTxId);
  const history = Object.fromEntries(audit.history.map(h => [h.type, h.items]));
  assert.deepEqual(Object.fromEntries(audit.history.map(h => [h.type, h.items.length])),
    { Grant: 2, Approval: 2, Permit: 2, Execution: 1, Order: 2 });
  assert.equal(history.Grant.find(i => i.txId !== execution.consumeTxId).value.budgetUsed, 0);
  assert.equal(history.Grant.find(i => i.txId === execution.consumeTxId).value.budgetUsed, plan.planSnapshot.amount);
  assert.equal(history.Execution[0].txId, execution.consumeTxId);
  assert.equal(history.Order.find(i => i.value.status === 'PendingSupplier').txId, execution.consumeTxId);
  assert.equal(history.Order.find(i => i.value.status === 'Confirmed').txId, order.supplierConfirmation.confirmTxId);
});
