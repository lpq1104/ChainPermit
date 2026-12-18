// CP-RECOV-001. Run from the repo root against local real services and a disposable ledger.
// Only the procurement child started here is killed. Its private test DB survives the restart.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { parseEnv } = require('node:util');
const { randomBytes } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const cp = require('../dist/generated/chainpermit');
const fixture = require('../../shared/fixtures/procurement-v1.json');

const config = name => parseEnv(readFileSync('services/' + name + '/.env', 'utf8'));
const procurement = config('procurement');
const supplier = config('supplier');
const sessions = JSON.parse(procurement.AUTH_SESSIONS_JSON);
const agent = sessions.find(s => s.role === 'agent');
const supervisor = sessions.find(s => s.role === 'supervisor');
const base = 'http://127.0.0.1:3141';
const orgS = 'http://127.0.0.1:3102';

async function api(url, token, body) {
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(30000),
    headers: token ? { authorization: 'Bearer ' + token, 'content-type': 'application/json' } : {},
    body: JSON.stringify(body),
  });
  const result = await response.json();
  assert.equal(response.status, 200, url + ' ' + response.status + ' ' + result.error?.code);
  return result;
}

async function main() {
  assert.equal(procurement.SERVICE_MODE, 'real');
  assert.equal(supplier.SERVICE_MODE, 'real');
  assert.equal(procurement.SUPPLIER_BASE_URL, orgS);
  assert.equal((await api(orgS + '/health')).data.mode, 'real');
  const dir = mkdtempSync(join(tmpdir(), 'cp-recovery-'));
  let child;
  async function start() {
    child = spawn(process.execPath, ['dist/src/server.js'], {
      cwd: 'services/procurement', windowsHide: true,
      env: { ...process.env, ...procurement, HOST: '127.0.0.1', PORT: '3141', DATABASE_PATH: join(dir, 'test.sqlite') },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    // Wait for this child to bind the port before sending any credentials.
    let output = '';
    child.stdout.on('data', data => { output += data; });
    for (let i = 0; i < 150 && !output.includes('"event":"started"'); i++) {
      assert.equal(child.exitCode, null, 'procurement startup failed');
      await delay(100);
    }
    assert.ok(output.includes('"event":"started"'), 'procurement startup timeout');
    assert.equal((await api(base + '/health')).data.mode, 'real');
  }
  async function stop() {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
  }
  try {
    await start();
    const prefix = 'restart_' + randomBytes(6).toString('hex');
    const taskId = prefix + '_task', grantId = prefix + '_grant', planId = prefix + '_plan';
    const approvalId = prefix + '_approval', requestId = prefix + '_request';
    const planSnapshot = { ...fixture.planSnapshot, taskId, grantId };
    const { supplierId, amount, quoteId, quoteVersion } = planSnapshot;
    const planHash = cp.planHash(planSnapshot);
    const proc = (actor, path, body) => api(base + '/api/v1/' + path, actor.token, body);
    await proc(supervisor, 'tasks', { ...fixture.task, taskId, grantId });
    await proc(supervisor, 'grants', { grantId, taskId, agentIdentity: agent.canonicalIdentity,
      allowedSuppliers: [supplierId], allowedActions: ['CREATE_ORDER'], budgetLimit: fixture.task.budgetLimit,
      policyVersion: 'v1' });
    await proc(agent, 'plans', { planId, planSnapshot, planHash, rationale: '方案 C 满足约束',
      quoteRefs: [{ quoteId, quoteVersion }] });
    await proc(supervisor, 'approvals', { approvalId, planId });
    const { data: permit } = await proc(supervisor, 'approvals/' + approvalId + '/permit', {});
    const input = { requestId, permitId: permit.permitId, planSnapshot, planHash, supplierId, amount, action: 'CREATE_ORDER' };
    const first = await proc(agent, 'executions', input);
    assert.equal(first.transaction.validationCode, 'VALID');
    const { execution, order } = first.data;
    assert.equal(order.status, 'PendingSupplier');
    console.log('VALID', requestId, execution.consumeTxId, 'stopping procurement', child.pid);
    await stop();
    await start();
    const lookup = () => proc(agent, 'executions/by-request/' + requestId);
    assert.deepEqual((await lookup()).data, { execution, order });
    const replay = await proc(agent, 'executions', input);
    assert.deepEqual(replay.data.execution, execution);
    assert.deepEqual(replay.data.order, order);
    assert.equal((await proc(supervisor, 'grants/' + grantId)).data.budgetUsed, amount);
    const confirm = await api(orgS + '/api/v1/orders/' + order.orderId + '/confirm', supplier.SUPPLIER_TOKEN, {});
    assert.equal(confirm.transaction.validationCode, 'VALID');
    assert.equal(confirm.data.status, 'Confirmed');
    assert.equal(confirm.data.supplierConfirmation.confirmationId, cp.confirmationId(order.orderId));
    assert.deepEqual((await lookup()).data, { execution, order: confirm.data });
    console.log('PASS CP-RECOV-001 restarted', child.pid, requestId, execution.executionId, order.orderId,
      'budgetUsed', amount, 'Confirmed', confirm.data.supplierConfirmation.confirmTxId);
  } finally {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  }
}
main().catch(err => { console.error(err.stack); process.exitCode = 1; });
