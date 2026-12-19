const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const fixture = require('../../../shared/fixtures/procurement-v1.json');
const cp = require('../../dist/generated/chainpermit');

function round(service, runId, budgetLimit) {
  const { api, agentIdentity } = service;
  const taskId = runId + '_task', grantId = runId + '_grant';
  const planSnapshot = { ...fixture.planSnapshot, taskId, grantId };
  const { supplierId, amount, quoteId, quoteVersion } = planSnapshot;
  const planHash = cp.planHash(planSnapshot);
  const events = [], inputs = [], orders = [];
  const supervisor = (path, body) => api('supervisor', path, body);
  const agent = (path, body) => api('agent', path, body);
  const grant = async () => (await supervisor('grants/' + grantId)).data;
  const lookup = async input => (await agent('executions/by-request/' + input.requestId)).data;
  const operation = async id => (await agent('operations/' + id)).data;
  function record(action, result, requestId) {
    const { http, transaction, originalTxId, operationId, recovery, error } = result;
    events.push({ action, requestId, http, operationId: operationId || recovery?.operationId,
      transaction, originalTxId, error: error?.code });
    return result;
  }
  function valid(result) {
    assert.equal(result.http, 200, result.error?.code);
    assert.equal(result.transaction?.validationCode, 'VALID');
    assert.equal(result.transaction.status, 'VALID');
    assert.match(result.transaction.txId, /^[a-f0-9]{64}$/);
    return result.data;
  }
  async function prepare(count) {
    await supervisor('tasks', { ...fixture.task, taskId, grantId, budgetLimit });
    valid(record('grant', await supervisor('grants', { grantId, taskId, agentIdentity,
      allowedSuppliers: [supplierId], allowedActions: ['CREATE_ORDER'], budgetLimit, policyVersion: 'v1' })));
    const keys = Array.from({ length: count }, (_, i) => ({
      planId: runId + '_plan_' + i, approvalId: runId + '_approval_' + i,
    }));
    await Promise.all(keys.map(async ({ planId, approvalId }) => {
      await agent('plans', { planId, planSnapshot, planHash, rationale: '固定方案 C',
        quoteRefs: [{ quoteId, quoteVersion }] });
      valid(record(approvalId, await supervisor('approvals', { approvalId, planId })));
    }));
    const permits = await Promise.all(keys.map(async ({ approvalId }, i) => {
      const permitId = cp.permitId(approvalId);
      const permit = valid(record(permitId, await supervisor('approvals/' + approvalId + '/permit', {})));
      assert.equal(permit.permitId, permitId);
      return { requestId: runId + '_req_' + i, permitId, planSnapshot, planHash, supplierId, amount, action: 'CREATE_ORDER' };
    }));
    inputs.push(...permits);
    assert.equal((await grant()).budgetUsed, 0);
  }
  async function consume(input, label = 'consume') {
    return record(label, await api('agent', 'executions', input, null), input.requestId);
  }
  async function absent(input) {
    const result = await api('agent', 'executions/by-request/' + input.requestId, undefined, 404);
    assert.equal(result.error.code, 'NOT_FOUND');
    const orderId = cp.orderId(cp.executionId(agentIdentity, input.requestId));
    const order = await api('supervisor', 'orders/' + orderId, undefined, 404);
    assert.equal(order.error.code, 'NOT_FOUND');
  }
  async function verify(input, txId, status = 'PendingSupplier') {
    const { execution, order } = await lookup(input);
    assert.equal(execution.executionId, cp.executionId(agentIdentity, input.requestId));
    assert.equal(execution.payloadHash, cp.payloadHash(input));
    assert.equal(execution.consumeTxId, txId);
    assert.equal(order.createTxId, txId);
    assert.equal(order.orderId, cp.orderId(execution.executionId));
    assert.equal(order.status, status);
    const { orderId } = order;
    const orgS = (await api('supplier', 'orders/' + orderId)).data;
    assert.equal(orgS.verification.sourceOrg, 'OrgS');
    assert.deepEqual(orgS.order, order);
    // Independent peer delivery may lag the commit event on OrgP.
    const audit = await auditOrder(api, orderId, status);
    assert.deepEqual(audit.order, order);
    assert.deepEqual(audit.execution, execution);
    assert.equal(audit.permit.status, 'Consumed');
    assert.equal(audit.permit.executionId, execution.executionId);
    assert.equal(audit.grant.grantId, grantId);
    assert.equal(audit.approval.planHash, planHash);
    assert.deepEqual(audit.grant, await grant());
    const history = Object.fromEntries(audit.history.map(h => [h.type, h.items.map(i => i.txId)]));
    assert.deepEqual(history.Execution, [txId]);
    assert.deepEqual(history.Order, status === 'Confirmed' ? [order.lastTxId, txId] : [txId]);
    assert.equal(history.Permit.length, 2);
    assert.equal(history.Approval.length, 2);
    assert.ok(history.Grant.includes(txId));
    const receipts = service.receipts(orderId);
    assert.deepEqual(receipts.map(r => r.tx_id), status === 'Confirmed' ? [order.lastTxId] : []);
    orders.push({ orderId, requestId: input.requestId, executionId: execution.executionId,
      permitId: input.permitId, status, txId, history, receipts: receipts.length });
  }
  return { service, runId, taskId, grantId, budgetLimit, amount, planHash, events, inputs, orders,
    grant, lookup, operation, supervisor, agent, record, valid, prepare, consume, absent, verify };
}

async function auditOrder(api, id, status) {
  for (let i = 0; i < 12; i++) {
    const reply = await api('auditor', 'audit/orders/' + id, undefined, null);
    if (reply.http === 200 && reply.data.order.status === status) {
      assert.equal(reply.data.source.org, 'OrgA');
      return reply.data;
    }
    if (![200, 404].includes(reply.http)) throw Error('OrgA HTTP ' + reply.http);
    await delay(250);
  }
  throw Error('OrgA did not observe ' + id + ' ' + status);
}

module.exports = { round, auditOrder };
