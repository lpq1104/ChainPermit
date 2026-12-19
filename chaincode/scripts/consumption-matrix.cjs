// Explicit opt-in. Local disposable Fabric channel only; every round creates new records.
const assert = require('node:assert/strict');
const { randomBytes, createHash } = require('node:crypto');
const { mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { services } = require('./matrix/services.cjs');
const { round } = require('./matrix/round.cjs');
const { race } = require('./matrix/race.cjs');
const fixture = require('../../shared/fixtures/procurement-v1.json');

const suites = {
  race: [['CONC-001', 10], ['BUDG-001', 10]],
  retry: [['BUDG-001', 3]],
  security: [['AUTHZ-001', 3], ['TAMPER-001', 3], ['IDEM-001', 3], ['REVOKE-001', 3], ['REVOKE-002', 3]],
  recovery: [['API-005', 3], ['RECOV-001', 3]],
};
const [suite, batchId] = process.argv.slice(2);
function save(path, data) {
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
}
async function run(service, caseId, n, environment, buildResult) {
  const runId = 'm04_' + randomBytes(6).toString('hex');
  const dir = join('artifacts', batchId, caseId, runId);
  const r = round(service, runId, suite === 'retry' ? fixture.planSnapshot.amount * 2 : fixture.task.budgetLimit);
  const start = Date.now();
  mkdirSync(dir, { recursive: true });
  save(join(dir, 'env.json'), environment);
  console.log('Run', caseId, n, runId);
  try {
    if (suite === 'race' || suite === 'retry') await race(r, caseId === 'CP-CONC-001');
    else await require('./matrix/' + suite + '.cjs').execute(r, caseId, n);
    const grant = await r.grant();
    assert.equal(grant.budgetLimit, r.budgetLimit);
    assert.equal(grant.budgetUsed, r.amount * r.orders.length);
    assert.ok(grant.budgetUsed <= r.budgetLimit);
    const first = r.orders[0];
    const txIds = Object.fromEntries(r.events.filter(e => e.transaction?.txId).map((e, i) => ['tx' + i, e.transaction.txId]));
    const commit = first ? { status: 'VALID', txId: first.txId, validationCode: 'VALID' } : { status: 'NOT_SUBMITTED' };
    const record = buildResult({
      caseId, runId, batchId, mode: 'real', formal: false, environment, identities: fixture.identityAliases,
      inputDigest: createHash('sha256').update(JSON.stringify(r.inputs)).digest('hex'),
      businessIds: { taskId: r.taskId, grantId: r.grantId, requestId: first?.requestId ?? r.inputs[0].requestId,
        permitId: first?.permitId ?? r.inputs[0].permitId, ...(first && { orderId: first.orderId, executionId: first.executionId }) },
      txIds, commit, orderCount: r.orders.length, budgetUsed: grant.budgetUsed,
      supplierBusinessCount: r.orders.reduce((total, o) => total + o.receipts, 0),
      timing: { totalMs: Date.now() - start }, startedAt: new Date(start).toISOString(), finishedAt: new Date().toISOString(),
      passed: true, reason: 'Assertions passed. See response.json for individual proposals, retries and histories.',
    });
    save(join(dir, 'result.json'), record);
    console.log('PASS', caseId, runId, 'budget', grant.budgetUsed, 'orders', r.orders.length);
  } catch (error) {
    save(join(dir, 'failure.json'), { caseId, runId, formal: false, passed: false, stage: r.events.at(-1)?.action,
      code: error.code || error.name, undetermined: true });
    throw error;
  } finally {
    save(join(dir, 'request.json'), { budgetLimit: r.budgetLimit, inputs: r.inputs });
    save(join(dir, 'response.json'), { events: r.events, orders: r.orders });
    save(join(dir, 'commit.json'), r.events.filter(e => e.transaction || e.originalTxId));
  }
}

async function main() {
  if (!Object.hasOwn(suites, suite) || !/^prerun-\d{2}$/.test(batchId)) {
    throw Error('Usage: node chaincode/scripts/consumption-matrix.cjs race|retry|security|recovery prerun-XX');
  }
  const { buildResult } = await import('../../tests/lib/record.js');
  const { FABRIC_VERSION: fabricVersion, CHAINCODE_VERSION: chaincodeVersion } = process.env;
  assert.ok(fabricVersion && chaincodeVersion, 'Set FABRIC_VERSION and CHAINCODE_VERSION to the deployed versions');
  mkdirSync('artifacts', { recursive: true });
  mkdirSync(join('artifacts', batchId)); // Do not mix earlier attempts or overwrite a batch.
  const service = services();
  const environment = { fabricVersion, chaincodeVersion, nodeVersion: process.version, services: service.endpoints };
  let completed = false;
  try {
    for (const name of ['supplier', 'audit', 'procurement']) await service.start(name);
    for (const [id, rounds] of suites[suite]) {
      const width = ['race', 'security'].includes(suite) ? 3 : 1;
      for (let i = 1; i <= rounds; i += width) {
        const results = await Promise.allSettled(Array.from({ length: Math.min(width, rounds - i + 1) },
          (_, j) => run(service, 'CP-' + id, i + j, environment, buildResult)));
        const failure = results.find(x => x.status === 'rejected');
        if (failure) throw failure.reason;
      }
    }
    completed = true;
  } finally {
    await service.close(completed);
  }
}
main().catch(err => { console.error(err.stack); process.exitCode = 1; });
