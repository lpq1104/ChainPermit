import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { createGateway } from './server.mjs';
import { bindings, digest, openStore, secret, issueInvite, register } from './store.mjs';

test('supplier invitations reserve separate identities and replacement invalidates the old code', () => {
  const db = openStore(':memory:');
  try {
    const codes = [1,2,3].map(()=>issueInvite(db,'supplier',24));
    assert.throws(()=>issueInvite(db,'supplier',24));
    const replacement = issueInvite(db,'supplier',24,'orgs-supplier-02');
    const use = (username,invitation) => register(db,{username,invitation,salt:secret(),hash:secret()});
    assert.equal(use('stale',codes[1]),false);
    assert.equal(use('two',replacement),true);
    assert.equal(use('one',codes[0]),true);
    assert.equal(use('three',codes[2]),true);
    assert.throws(()=>issueInvite(db,'supplier',24,'orgs-supplier-02'));
    assert.equal(db.prepare('SELECT count(distinct identity) n FROM accounts').get().n,3);
  } finally { db.close(); }
});

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

test('invite, account context, session lifetime, and upstream permissions', async (t) => {
  const db = openStore(':memory:');
  const origin = 'http://localhost:5173';
  const credentials = { supervisor: secret(), supplier: secret(), auditor: secret(), agent: secret() };
  const calls = [];
  const upstream = createServer((req, res) => {
    calls.push(req.headers);
    const owned = req.url !== '/api/v1/orders/other_order';
    const pending = req.url === '/api/v1/approvals/pending/permit';
    res.writeHead(pending ? 202 : owned ? 200 : 404, { 'Content-Type': 'application/json' })
      .end(JSON.stringify(pending
        ? { ok: false, error: { code: 'COMMIT_TIMEOUT' }, operationId: 'op_pending' }
        : owned ? { ok: true, data: {} } : { ok: false, error: { code: 'NOT_FOUND' } }));
  });
  const base = await listen(upstream);
  const server = createGateway({ db, origin, upstreams: {
    procurement: { base, token: credentials.supervisor },
    supplier: { base, token: credentials.supplier },
    audit: { base, token: credentials.auditor },
    agent: { base, token: credentials.agent },
  } });
  const url = await listen(server);
  t.after(async () => {
    await Promise.all([server, upstream].map((item) => new Promise((resolve) => item.close(resolve))));
    db.close();
  });

  const password = 'local-test-password';
  function invite(role, expires = Date.now() + 10_000) {
    const invitation = secret();
    const { identity, organization } = bindings[role];
    db.prepare('INSERT INTO invites VALUES (?, ?, ?, ?, ?, NULL)')
      .run(digest(invitation), role, identity, organization, expires);
    return invitation;
  }
  function request(path, method = 'GET', data, session, opts = {}) {
    const headers = { Origin: origin, ...opts };
    if (session) {
      headers.Cookie = session.cookie;
      if (session.browserId) headers['X-ChainPermit-Session'] = session.browserId;
    }
    if (data !== undefined) headers['Content-Type'] = 'application/json';
    return fetch(url + path, { method, headers, body: data === undefined ? undefined : JSON.stringify(data) });
  }
  const register = (username, invitation, extra = {}) =>
    request('/auth/register', 'POST', { username, password, invitation, ...extra });
  async function login(username) {
    const response = await request('/auth/login', 'POST', { username, password });
    assert.equal(response.status, 200);
    const cookieHeader = response.headers.get('set-cookie');
    assert.match(cookieHeader, /HttpOnly; SameSite=Strict/);
    const session = { cookie: cookieHeader.split(';')[0] };
    const me = await request('/auth/me', 'GET', undefined, session);
    assert.equal(me.status, 200);
    const account = (await me.json()).data;
    return { ...session, ...account };
  }

  assert.equal((await request('/gateway/procurement/api/v1/tasks/k')).status, 401);
  assert.equal((await request('/auth/register', 'POST', {}, null, { Origin: 'http://127.0.0.1:5173' })).status, 400);
  assert.equal((await request('/auth/register', 'POST', {}, null, { Origin: 'http://127.0.0.1:5174' })).status, 403);
  assert.equal((await register('expired', invite('supplier', Date.now() - 1))).status, 400);
  const supplierInvite = invite('supplier');
  assert.equal((await register('forged', supplierInvite, { role: 'supervisor' })).status, 400);
  const registrations = await Promise.all([register('supplier', supplierInvite), register('supplier', supplierInvite)]);
  assert.deepEqual(registrations.map((r) => r.status).sort(), [201, 400]);
  assert.equal((await register('second_supplier', invite('supplier'))).status, 400);
  assert.equal((await register('supervisor', invite('supervisor'))).status, 201);
  assert.equal((await register('auditor', invite('auditor'))).status, 201);

  const supplier = await login('supplier');
  const supervisor = await login('supervisor');
  const auditor = await login('auditor');
  assert.equal(supplier.role, 'supplier');
  assert.equal((await request('/gateway/procurement/api/v1/approvals', 'POST', {}, supplier)).status, 403);
  assert.equal((await request('/gateway/supplier/api/v1/orders/k/confirm', 'POST', {}, supervisor)).status, 403);
  assert.equal((await request('/gateway/procurement/api/v1/plans', 'POST', {}, supervisor)).status, 403);
  assert.equal((await request('/gateway/procurement/api/v1/executions', 'POST', {}, supervisor)).status, 403);
  assert.equal((await request('/gateway/audit/api/v1/audit/orders/k', 'POST', {}, auditor)).status, 403);
  assert.equal((await request('/gateway/supplier/api/v1/orders/k/confirm', 'POST', {}, supplier, { Origin: 'http://localhost:9000' })).status, 403);
  assert.equal((await request('/gateway/procurement/api/v1/tasks', 'POST', { organization: 'OrgA' }, supervisor)).status, 403);
  assert.equal((await request('/gateway/agent/api/v1/tasks/k/run', 'GET', undefined, supplier)).status, 403);
  assert.equal((await request('/gateway/agent/api/v1/tasks/k/run', 'GET', undefined, auditor)).status, 403);
  for (const path of ['/gateway/supplier/api/v1/orders','/gateway/audit/api/v1/audit/orders']) {
    assert.equal((await request(path, 'GET', undefined, supervisor)).status, 403);
    assert.equal((await request(path, 'GET', undefined, path.includes('/supplier/') ? auditor : supplier)).status, 403);
  }
  assert.equal(calls.length, 0);
  assert.equal((await request('/gateway/supplier/api/v1/catalog', 'POST', {}, supervisor)).status, 403);
  assert.equal((await request('/gateway/supplier/api/v1/catalog', 'GET', undefined, auditor)).status, 403);
  assert.equal((await request('/gateway/supplier/api/v1/products', 'GET', undefined, auditor)).status, 403);
  assert.equal((await request('/gateway/supplier/api/v1/products', 'GET', undefined, supervisor)).status, 200);
  assert.equal((await request('/gateway/supplier/api/v1/catalog', 'POST', {}, supplier)).status, 200);
  assert.equal((await request('/gateway/supplier/api/v1/orders', 'GET', undefined, supplier)).status, 200);
  assert.equal((await request('/gateway/audit/api/v1/audit/orders', 'GET', undefined, auditor)).status, 200);
  assert.equal((await request('/gateway/agent/api/v1/tasks/k/run', 'GET', undefined, supervisor)).status, 200);
  assert.equal(calls.at(-1).authorization, `Bearer ${credentials.agent}`);
  assert.equal((await request('/gateway/supplier/api/v1/orders/other_order', 'GET', undefined, supplier)).status, 404);
  assert.equal(calls.at(-1).authorization, `Bearer ${credentials.supplier}`);
  assert.equal((await request('/gateway/audit/api/v1/audit/orders/k', 'GET', undefined, auditor)).status, 200);
  assert.equal(calls.at(-1).authorization, `Bearer ${credentials.auditor}`);
  const pending = await request('/gateway/procurement/api/v1/approvals/pending/permit', 'POST', {}, supervisor);
  assert.equal(pending.status, 202);
  assert.equal((await pending.json()).operationId, 'op_pending');

  assert.equal((await request('/auth/context', 'PUT', { pending: 'order1' }, supplier)).status, 200);
  assert.deepEqual((await (await request('/auth/context', 'GET', undefined, supervisor)).json()).data, {});
  assert.equal((await request('/auth/context', 'GET', undefined, { ...supervisor, browserId: supplier.browserId })).status, 401);
  assert.equal((await request('/auth/logout', 'POST', {}, supplier)).status, 200);
  assert.equal((await request('/auth/me', 'GET', undefined, supplier)).status, 401);
  const restored = await login('supplier');
  assert.deepEqual((await (await request('/auth/context', 'GET', undefined, restored)).json()).data, { pending: 'order1' });
  db.prepare('UPDATE accounts SET enabled = 0 WHERE id = ?').run(restored.id);
  assert.equal((await request('/auth/me', 'GET', undefined, restored)).status, 401);
  db.prepare('UPDATE sessions SET expires = 0 WHERE account_id = ?').run(auditor.id);
  assert.equal((await request('/auth/me', 'GET', undefined, auditor)).status, 401);
});
