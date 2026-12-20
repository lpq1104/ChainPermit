import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { promisify } from 'node:util';

const run = (port: string) =>
  promisify(execFile)(process.execPath, ['scripts/check-real.mjs', port], { timeout: 20000 });

test('5号 read check accepts only a live real supplier with both dependencies up', async (t) => {
  const deps = { sqlite: { status: 'UP' }, orgS: { status: 'UP' } };
  const data = { service: 'supplier', mode: 'real', dependencies: deps };
  const ok = { ok: true, data, meta: { mode: 'real' } };
  let status = 200;
  let body: unknown = ok;
  let requests = 0;
  const server = createServer((request, response) => {
    requests++;
    assert.equal(request.url, '/health');
    assert.equal(request.method, 'GET');
    assert.equal(request.headers.authorization, undefined);
    if (status === 302) response.setHeader('Location', '/do-not-follow');
    response.writeHead(status).end(typeof body === 'string' ? body : JSON.stringify(body));
  }).listen(0, '127.0.0.1');
  t.after(() => {
    server.close();
  });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = String(address.port);
  assert.match((await run(port)).stdout, /SUPPLIER_READ_READY/);
  const failures: [number, unknown, RegExp][] = [
    [200, { ...ok, data: { ...data, service: 'audit' } }, /Expected supplier/],
    [200, { ...ok, data: { ...data, mode: 'mock' } }, /real mode/],
    [200, { ...ok, meta: { mode: 'mock' } }, /real mode/],
    [200, { ...ok, ok: false }, /Health check failed/],
    [503, ok, /Health check failed/],
    [200, { ...ok, data: { ...data, dependencies: {} } }, /SQLite unavailable/],
    [
      503,
      { ...ok, data: { ...data, dependencies: { ...deps, orgS: { status: 'NOT_CONFIGURED' } } } },
      /OrgS not configured/,
    ],
    [
      503,
      { ...ok, data: { ...data, dependencies: { ...deps, orgS: { status: 'DOWN' } } } },
      /OrgS unavailable/,
    ],
    [200, 'sensitive-test-response', /SUPPLIER_NOT_READY/],
    [302, ok, /SUPPLIER_NOT_READY/],
  ];
  for (const [code, payload, expected] of failures) {
    status = code;
    body = payload;
    await assert.rejects(run(port), (e: Error & { code: number; stderr: string }) => {
      assert.equal(e.code, 1);
      assert.match(e.stderr, expected);
      assert.doesNotMatch(e.stderr, /sensitive-test-response/);
      return true;
    });
  }
  await assert.rejects(run(port + '/other'), /Usage/);
  assert.equal(requests, failures.length + 1);
});
