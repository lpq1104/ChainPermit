// Run from the repo root with local real services. No tokens or file contents in the output.
const assert = require('node:assert/strict');
const { randomBytes, createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { parseEnv } = require('node:util');
const config = name => parseEnv(readFileSync('services/' + name + '/.env', 'utf8'));
const proc = config('procurement'), sup = config('supplier'), audit = config('audit');
const sessions = JSON.parse(proc.AUTH_SESSIONS_JSON);
const supervisor = sessions.find(s => s.role === 'supervisor').token;
const agent = sessions.find(s => s.role === 'agent').token;
const prefix = 'evid_' + randomBytes(6).toString('hex');

async function api(port, path, token, body, expected = 200) {
  const response = await fetch('http://127.0.0.1:' + port + path, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: token ? { authorization: 'Bearer ' + token, 'content-type': 'application/json' } : {},
    body: JSON.stringify(body),
  });
  const result = await response.json();
  assert.equal(response.status, expected, path + ' ' + response.status + ' ' + result.error?.code);
  return result;
}

async function main() {
  for (const [port, env] of [[3101, proc], [3102, sup], [3103, audit]]) {
    assert.equal(env.SERVICE_MODE, 'real');
    assert.equal((await api(port, '/health')).data.mode, 'real');
  }
  console.log('Run', prefix);
  // The procurement smoke creates an order and registers an execution log as its supervisor.
  const result = JSON.parse(execFileSync(process.execPath, ['scripts/smoke.mjs', prefix], {
    cwd: 'services/procurement', encoding: 'utf8', windowsHide: true,
    env: { ...process.env, ...proc, PROCUREMENT_BASE_URL: 'http://127.0.0.1:3101' },
  }));
  const { orderId, evidenceId, requestId, budgetUsed } = result;
  assert.equal(result.status, 'PROCUREMENT_SMOKE_OK');
  assert.equal(budgetUsed, 190000);
  const base = '/api/v1/orders/' + orderId;
  const confirm = await api(3102, base + '/confirm', sup.SUPPLIER_TOKEN, {});
  assert.equal(confirm.transaction.validationCode, 'VALID');
  assert.equal(confirm.data.status, 'Confirmed');
  console.log('PASS procurement and confirmation', requestId, orderId, budgetUsed, confirm.data.lastTxId);

  const stored = await api(3101, '/api/v1/evidence/' + evidenceId + '/content', supervisor);
  const log = { evidenceId, kind: 'EXECUTION_LOG', contentBase64: stored.data.contentBase64 };
  const quote = { evidenceId: prefix + '_quote', kind: 'QUOTE_SNAPSHOT',
    contentBase64: Buffer.from(JSON.stringify(confirm.data.planSnapshot)).toString('base64') };
  const trace = { evidenceId: prefix + '_trace', kind: 'AGENT_TRACE',
    contentBase64: Buffer.from(JSON.stringify({ requestId, executionId: result.executionId })).toString('base64') };
  for (const [port, token] of [[3101, agent], [3102, sup.AGENT_TOKEN]]) {
    const denied = await api(port, base + '/evidence', token, trace, 403);
    assert.equal(denied.error.code, 'FORBIDDEN');
  }
  const absent = await api(3103, '/api/v1/audit/verify-evidence', audit.AUDITOR_TOKEN,
    { orderId, evidenceId: trace.evidenceId, contentBase64: trace.contentBase64 });
  assert.equal(absent.data.reason, 'EVIDENCE_NOT_REGISTERED');
  console.log('PASS agent upload denied on both services, no registration');
  const changed = Buffer.from('altered bytes').toString('base64');
  for (const [port, token, file] of [[3101, supervisor, log], [3102, sup.SUPPLIER_TOKEN, quote],
    [3101, supervisor, trace]]) {
    const upload = data => api(port, base + '/evidence', token, data);
    const original = (await upload(file)).data;
    assert.deepEqual((await upload(file)).data, original);
    const conflict = await api(port, base + '/evidence', token, { ...file, contentBase64: changed }, 409);
    assert.equal(conflict.error.code, 'IDEMPOTENCY_CONFLICT');
    const hash = createHash('sha256').update(Buffer.from(file.contentBase64, 'base64')).digest('hex');
    assert.equal(original.sha256, hash);
    const download = await api(port, '/api/v1/evidence/' + file.evidenceId + '/content', token);
    assert.equal(download.data.contentBase64, file.contentBase64);
    for (const [contentBase64, expected] of [[file.contentBase64, 'MATCH'], [changed, 'MISMATCH'], [undefined, 'MISSING']]) {
      const { data } = await api(3103, '/api/v1/audit/verify-evidence', audit.AUDITOR_TOKEN,
        { orderId, evidenceId: file.evidenceId, contentBase64 });
      assert.equal(data.result, expected);
      assert.equal(data.expectedHash, hash);
      if (expected === 'MISSING') assert.equal(data.reason, 'CONTENT_NOT_PROVIDED');
    }
    console.log('PASS', port, file.evidenceId, original.createTxId, 'replay, 409, MATCH, MISMATCH, MISSING');
  }
  const { data } = await api(3103, '/api/v1/audit/orders/' + orderId + '/evidence', audit.AUDITOR_TOKEN);
  assert.equal(data.source.org, 'OrgA');
  const ids = data.items.filter(i => i.result === 'REGISTERED').map(i => i.evidenceId);
  assert.deepEqual(ids.sort(), [log.evidenceId, quote.evidenceId, trace.evidenceId].sort());
  console.log('PASS OrgA three registrations', orderId);
}
main().catch(err => { console.error(err.message); process.exitCode = 1; });
