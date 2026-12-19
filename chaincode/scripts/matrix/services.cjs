// Local development only. Spawn our own processes with fresh DBs, never stop existing services.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { readFileSync, mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { parseEnv } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { DatabaseSync } = require('node:sqlite');

const specs = {
  procurement: [3141, ['dist/src/server.js'], '"event":"started"'],
  supplier: [3102, ['dist/src/main.js'], 'supplier real'],
  audit: [3103, ['--import', 'tsx', 'src/serve.ts'], 'ChainPermit audit real'],
};

function services() {
  const env = {};
  const endpoints = {};
  for (const [name, [port]] of Object.entries(specs)) {
    env[name] = parseEnv(readFileSync('services/' + name + '/.env', 'utf8'));
    assert.equal(env[name].SERVICE_MODE, 'real');
    endpoints[name] = { baseUrl: 'http://127.0.0.1:' + port, mode: 'real' };
  }
  assert.equal(env.procurement.SUPPLIER_BASE_URL, endpoints.supplier.baseUrl);
  const sessions = JSON.parse(env.procurement.AUTH_SESSIONS_JSON);
  const agent = sessions.find(s => s.role === 'agent');
  const actors = {
    supervisor: ['procurement', sessions.find(s => s.role === 'supervisor').token],
    agent: ['procurement', agent.token],
    supplier: ['supplier', env.supplier.SUPPLIER_TOKEN],
    auditor: ['audit', env.audit.AUDITOR_TOKEN],
  };
  const children = new Map();
  const dir = mkdtempSync(join(tmpdir(), 'cp04-'));
  const database = name => join(dir, name + '.sqlite');
  async function start(name, timeout = 15000) {
    assert.ok(!children.has(name));
    const [port, args, ready] = specs[name];
    const child = spawn(process.execPath, args, {
      cwd: 'services/' + name, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, ...env[name], HOST: '127.0.0.1', PORT: port, DATABASE_PATH: database(name),
        COMMIT_WAIT_MS: timeout, RECOVERY_INTERVAL_MS: 60000 },
    });
    children.set(name, child);
    let output = '';
    child.stdout.on('data', data => { output += data; });
    for (let i = 0; i < 300 && !output.includes(ready); i++) {
      assert.equal(child.exitCode, null, name + ' failed to start');
      await delay(100);
    }
    assert.ok(output.includes(ready), name + ' did not bind');
    const response = await fetch(endpoints[name].baseUrl + '/health', { signal: AbortSignal.timeout(20000) });
    const { data } = await response.json();
    assert.equal(response.status, 200, name + ' health');
    assert.equal(data.service, name);
    assert.equal(data.mode, 'real');
  }
  async function stop(name) {
    const child = children.get(name);
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
    children.delete(name);
  }
  async function api(role, path, body, expected = 200) {
    const [name, token] = actors[role];
    assert.ok(children.has(name) && children.get(name).exitCode === null);
    const response = await fetch(endpoints[name].baseUrl + '/api/v1/' + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(45000),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    if (expected !== null) assert.equal(response.status, expected,
      role + ' ' + path + ' HTTP ' + response.status + ' ' + (result.error?.code || ''));
    return { ...result, http: response.status };
  }
  function query(name, sql, id) {
    const db = new DatabaseSync(database(name), { readOnly: true });
    try { return db.prepare(sql).all(id); } finally { db.close(); }
  }
  function receipts(orderId) {
    return query('supplier', 'SELECT tx_id FROM supplier_business JOIN confirmations USING(order_id) WHERE order_id=?', orderId);
  }
  function attempts(requestId) {
    return query('procurement', 'SELECT operation_id, tx_id, status FROM operations WHERE request_id=?', requestId);
  }
  async function close(completed) {
    for (const name of [...children.keys()]) await stop(name);
    if (completed) rmSync(dir, { recursive: true, force: true });
    else console.error('Failed run: local recovery databases retained in', dir);
  }
  return { start, stop, close, api, receipts, attempts, endpoints, agentIdentity: agent.canonicalIdentity };
}
module.exports = { services };
