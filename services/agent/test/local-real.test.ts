import assert from 'node:assert/strict';
import { test } from 'node:test';
import { localReal } from '../src/local-real.js';
import type { Fetch } from '../src/dependencies.js';

const supervisor = 's'.repeat(32);
const agent = 'a'.repeat(32);
const supplier = 'b'.repeat(32);
const actors = [
  { role: 'supervisor', token: supervisor, identityAlias: 'owner' },
  { role: 'agent', token: 'c'.repeat(32), identityAlias: 'other' },
  { role: 'agent', token: agent, identityAlias: 'chosen' },
].map((s) => ({ ...s, organization: 'OrgP', canonicalIdentity: 'fixture-' + s.identityAlias }));

function files(proc = '', vendor = '') {
  return (path: string) => {
    if (path === '../procurement/.env') return [
      'SERVICE_MODE=real', 'DEFAULT_AGENT_ALIAS=chosen', `AUTH_SESSIONS_JSON='${JSON.stringify(actors)}'`,
      'SUPPLIER_BASE_URL=http://localhost:4102', 'SUPPLIER_AGENT_TOKEN=' + supplier, proc,
    ].join('\n');
    assert.equal(path, '../supplier/.env');
    return ['SERVICE_MODE=real', 'PORT=4102', 'AGENT_TOKEN=' + supplier, vendor].join('\n');
  };
}

function health(mode = 'real', status = 'UP'): Fetch {
  return async (input) => {
    const procurement = new URL(String(input)).port === '3101';
    return Response.json({ ok: true, data: {
      mode, service: procurement ? 'procurement' : 'supplier',
      dependencies: { [procurement ? 'fabric' : 'orgS']: { status } },
    } });
  };
}

test('local real preflight uses only unauthenticated loopback health probes and selects the bound agent', async () => {
  const calls: string[] = [];
  const config = await localReal({
    SERVICE_MODE: 'mock', MODEL_MODE: 'mock', DATABASE_PATH: 'mock.sqlite', HOST: '0.0.0.0',
    SUPERVISOR_TOKEN: 'stale', PROCUREMENT_BASE_URL: 'https://unused.example',
    SUPPLIER_BASE_URL: 'https://unused.example', AGENT_TOKEN: 'stale',
  }, files(), async (input, init) => {
    calls.push(String(input));
    assert.equal(init?.method, 'GET');
    assert.equal(new Headers(init?.headers).has('authorization'), false);
    return health()(input);
  });
  assert.deepEqual(calls.sort(), ['http://127.0.0.1:3101/health', 'http://127.0.0.1:4102/health']);
  assert.equal(config.mode, 'real');
  assert.equal(config.model.mode, 'real');
  assert.equal(config.databasePath, './data/agent-real.sqlite');
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 3104);
  assert.equal(config.procurement.token, agent);
  assert.equal(config.supplier.token, supplier);
  assert.deepEqual(config.sessions.get(supervisor), { role: 'supervisor', alias: 'owner' });
  assert.equal(config.sessions.has('stale'), false);
});

test('local real preflight rejects inconsistent sessions before network access without printing secrets', async () => {
  let calls = 0;
  for (const read of [
    files('SERVICE_MODE=mock'), files('', 'SERVICE_MODE=mock'),
    files('DEFAULT_AGENT_ALIAS=missing'), files('SUPPLIER_BASE_URL=http://other.example:4102'),
    files('', 'AGENT_TOKEN=' + 'x'.repeat(32)), files('AUTH_SESSIONS_JSON=' + supervisor),
    files(`AUTH_SESSIONS_JSON='${JSON.stringify(actors).replace('fixture-owner', 'mock:owner')}'`),
  ]) {
    await assert.rejects(localReal({}, read, async () => { calls++; return Response.error(); }),
      (error: Error) => ![supervisor, agent, supplier].some((secret) => error.message.includes(secret)));
  }
  assert.equal(calls, 0);
});

test('HTTP 200 is insufficient when a service reports mock mode or a disconnected ledger', async () => {
  await assert.rejects(localReal({}, files(), health('mock')), /fabric\)=DOWN.*orgS\)=DOWN/);
  await assert.rejects(localReal({}, files(), health('real', 'DOWN')), /fabric\)=DOWN.*orgS\)=DOWN/);
});
