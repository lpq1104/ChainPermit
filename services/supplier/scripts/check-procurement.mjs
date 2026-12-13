// Optional cross-service check. Load only the teammate's built read adapter, never its database.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createPlanSources } from '../../procurement/dist/src/integrations/plan-sources.js';
import { supplier } from '../dist/src/server.js';
import { Receipts } from '../dist/src/receipts.js';
import { quotes } from '../dist/src/contracts.js';

const env = { AGENT_TOKEN: randomUUID(), SUPERVISOR_TOKEN: randomUUID(), SUPPLIER_TOKEN: randomUUID() };
const db = new Receipts(':memory:');
const server = supplier(db, env).listen(0, '127.0.0.1');
try {
  await once(server, 'listening');
  const cfg = {
    mode: 'mock',
    supplierBaseUrl: 'http://127.0.0.1:' + server.address().port,
    supplierAgentToken: env.AGENT_TOKEN,
    supplierTimeoutMs: 4000,
  };
  const adapter = createPlanSources(cfg, {});
  for (const q of quotes) assert.deepEqual(await adapter.getQuote(q.quoteId, q.quoteVersion), q);
  await assert.rejects(adapter.getQuote('quote_C', 'v2'), { code: 'NOT_FOUND' });
  await assert.rejects(createPlanSources({ ...cfg, mode: 'real' }, {}).getQuote('quote_C', 'v1'), {
    code: 'DEPENDENCY_UNAVAILABLE',
  });
  assert.equal(db.count(), 0);
  console.log('PASS supplier 05: A-D v1, missing version, real rejects mock; no ledger writes');
} finally {
  server.close();
  db.close();
}
