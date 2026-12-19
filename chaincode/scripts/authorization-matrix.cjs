// Explicit opt-in. Every round creates fresh ledger records on a disposable Fabric network.
const assert = require('node:assert/strict');
const { randomBytes, createHash } = require('node:crypto');
const { mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { services } = require('./matrix/services.cjs');
const fixture = require('../../shared/fixtures/procurement-v1.json');
const cp = require('../dist/generated/chainpermit');

const [suite, batchId] = process.argv.slice(2);
const suites = {
  permit: ['PERMIT-001'], recovery: ['API-004'], access: ['AUTHZ-001'],
  evidence: ['EVID-001', 'EVID-002', 'EVID-003'],
};
async function run(service, caseId, n, environment, buildResult) {
  const runId = 'm03_' + randomBytes(6).toString('hex');
  const dir = join('artifacts', batchId, caseId, runId);
  mkdirSync(dir, { recursive: true });
  const save = (file, data) => writeFileSync(join(dir, file + '.json'), JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
  save('env', environment);
  const start = Date.now();
  const taskId = runId + '_task', grantId = runId + '_grant', planId = runId + '_plan', approvalId = runId + '_approval';
  const permitId = cp.permitId(approvalId);
  const ids = { taskId, grantId, planId, approvalId, permitId };
  const planSnapshot = { ...fixture.planSnapshot, taskId, grantId };
  const { quoteId, quoteVersion, supplierId, amount } = planSnapshot;
  const planHash = cp.planHash(planSnapshot);
  const { api, agentIdentity } = service;
  const grant = { grantId, taskId, agentIdentity, allowedSuppliers: [supplierId],
    allowedActions: ['CREATE_ORDER'], budgetLimit: fixture.task.budgetLimit, policyVersion: 'v1' };
  const input = { requestId: runId + '_req', permitId, planSnapshot, planHash, supplierId, amount, action: 'CREATE_ORDER' };
  const request = { grant, planId, approvalId, input };
  const events = [], txIds = {};
  const supervisor = (path, body) => api('supervisor', path, body);
  function valid(action, result) {
    const { transaction, data } = result;
    assert.equal(transaction.status, 'VALID');
    assert.equal(transaction.validationCode, 'VALID');
    assert.match(transaction.txId, /^[a-f0-9]{64}$/);
    txIds[action] = transaction.txId;
    events.push({ action, transaction });
    return data;
  }
  const issuePath = 'approvals/' + approvalId + '/permit';
  async function consume() {
    const result = valid('consume', await api('agent', 'executions', input));
    const { execution, order } = result;
    assert.equal(execution.executionId, cp.executionId(agentIdentity, input.requestId));
    assert.equal(order.orderId, cp.orderId(execution.executionId));
    assert.equal(order.createTxId, txIds.consume);
    assert.equal(order.permitId, permitId);
    Object.assign(ids, { requestId: input.requestId, orderId: order.orderId, executionId: execution.executionId });
    return order;
  }
  const r = { service, ids, input, supervisor, issuePath, valid, consume, events, txIds, request };
  console.log('Run', caseId, n, runId);
  try {
    await supervisor('tasks', { ...fixture.task, taskId, grantId });
    valid('grant', await supervisor('grants', grant));
    await api('agent', 'plans', { planId, planSnapshot, planHash, rationale: '固定方案 C', quoteRefs: [{ quoteId, quoteVersion }] });
    if (suite === 'recovery') await require('./matrix/approval-recovery.cjs').execute(r);
    else {
      valid('approval', await supervisor('approvals', { approvalId, planId }));
      if (suite === 'permit') await require('./matrix/issue.cjs').execute(r, n);
      else {
        const permit = valid('issue', await supervisor(issuePath, {}));
        assert.equal(permit.permitId, permitId);
        await require('./matrix/' + suite + '.cjs').execute(r, caseId);
      }
    }
    const { budgetUsed, budgetLimit } = (await supervisor('grants/' + grantId)).data;
    assert.equal(budgetLimit, grant.budgetLimit);
    assert.equal(budgetUsed, ids.orderId ? amount : 0);
    const receipts = ids.orderId ? service.receipts(ids.orderId) : [];
    assert.deepEqual(receipts.map(row => row.tx_id), txIds.confirm ? [txIds.confirm] : []);
    const record = buildResult({
      caseId, runId, batchId, mode: 'real', formal: false, environment, identities: fixture.identityAliases,
      inputDigest: createHash('sha256').update(JSON.stringify(request)).digest('hex'),
      businessIds: ids, txIds, commit: { status: 'VALID', txId: txIds.issue, validationCode: 'VALID' },
      orderCount: ids.orderId ? 1 : 0, supplierBusinessCount: receipts.length, budgetUsed,
      timing: { totalMs: Date.now() - start }, startedAt: new Date(start).toISOString(), finishedAt: new Date().toISOString(),
      passed: true, reason: 'Permit issued. See response.json for the scenario assertions and transaction history.',
    });
    save('result', record);
    console.log('PASS', caseId, runId, 'budget', budgetUsed);
  } catch (error) {
    save('failure', { caseId, runId, formal: false, passed: false, stage: events.at(-1)?.action, code: error.code || error.name });
    throw error;
  } finally {
    save('request', request);
    save('response', events);
    save('commit', events.filter(e => e.transaction));
  }
}

async function main() {
  if (!Object.hasOwn(suites, suite) || !/^prerun-\d{2}$/.test(batchId))
    throw Error('Usage: node chaincode/scripts/authorization-matrix.cjs permit|recovery|access|evidence prerun-XX');
  const { buildResult } = await import('../../tests/lib/record.js');
  const { FABRIC_VERSION: fabricVersion, CHAINCODE_VERSION: chaincodeVersion } = process.env;
  assert.ok(fabricVersion && chaincodeVersion, 'Set FABRIC_VERSION and CHAINCODE_VERSION');
  mkdirSync('artifacts', { recursive: true });
  mkdirSync(join('artifacts', batchId));
  const service = services();
  const environment = { fabricVersion, chaincodeVersion, nodeVersion: process.version, services: service.endpoints };
  let completed = false;
  try {
    for (const name of ['supplier', 'audit', 'procurement']) await service.start(name);
    for (const id of suites[suite]) {
      for (let n = 1; n <= 3; n++) await run(service, 'CP-' + id, n, environment, buildResult);
    }
    completed = true;
  } finally {
    await service.close(completed);
  }
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
