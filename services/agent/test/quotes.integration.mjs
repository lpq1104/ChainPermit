import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { Receipts } from '../../supplier/dist/src/receipts.js';
import { supplier } from '../../supplier/dist/src/server.js';
import { configuration } from '../dist/src/config.js';
import { quoteSchema, quotesSchema } from '../dist/src/contracts.js';
import { data, Gateways } from '../dist/src/dependencies.js';
import { planDigest, quoteSnapshot, selectQuote } from '../dist/src/planning.js';

const fixture = JSON.parse(readFileSync(new URL('../../../shared/fixtures/procurement-v1.json', import.meta.url), 'utf8'));

test('AC-07: GetQuote against the supplier HTTP routes in mock mode', async (t) => {
  const token = randomUUID();
  const receipts = new Receipts(':memory:');
  const server = supplier(receipts, {
    SERVICE_MODE: 'mock', AGENT_TOKEN: token, SUPERVISOR_TOKEN: randomUUID(), SUPPLIER_TOKEN: randomUUID(),
  });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    receipts.close();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const client = new Gateways(configuration({ SUPPLIER_BASE_URL: base, SUPPLIER_AGENT_TOKEN: token }));
  const { task, planSnapshot, expected } = fixture;

  await t.test('omitting quantity or version gives 400 INVALID_ARGUMENT', async () => {
    for (const path of ['/quotes?productId=keyboard', '/quotes/quote_C']) {
      const response = await fetch(base + '/api/v1' + path, {
        headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(4000),
      });
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error.code, 'INVALID_ARGUMENT');
    }
  });

  await t.test('list by product and quantity, then read the selected version and verify the digest', async () => {
    const listed = await client.listQuotes(task.productId, task.quantity);
    assert.equal(listed.mode, 'mock');
    const { items } = quotesSchema.parse(data(listed));
    assert.equal(items.length, fixture.quotes.length);
    const { selected } = selectQuote(task, items);
    assert.equal(selected?.quoteId, expected.selectedQuoteId);
    const checked = await client.getQuote(selected.quoteId, selected.quoteVersion);
    const snapshot = quoteSnapshot(task, quoteSchema.parse(data(checked)));
    assert.deepEqual(snapshot, planSnapshot);
    assert.equal(planDigest(snapshot), expected.planHash);
  });

  await t.test('another quantity returns no quotes and an unknown version never falls back', async () => {
    const empty = await client.listQuotes(task.productId, task.quantity + 1);
    assert.deepEqual(data(empty).items, []);
    const missing = await client.getQuote(planSnapshot.quoteId, 'missing_version');
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, 'NOT_FOUND');
  });
});
