import { orgSettings } from './profile.js';
import { mkdirSync } from 'node:fs';
import { Receipts } from './receipts.js';
import { supplier } from './server.js';
import { SupplierService } from './service.js';
import { connectOrgS } from './fabric.js';
import type { OrgS } from './contracts.js';

const mode = process.env.SERVICE_MODE ?? 'mock';
let peer: OrgS | undefined;
if (mode === 'real') {
  try {
    peer = connectOrgS(orgSettings(process.env));
  } catch {
    console.error('OrgS not configured. Check identity, endpoint and TLS settings.');
  }
}
mkdirSync('data', { recursive: true });
const store = new Receipts(process.env.DATABASE_PATH || 'data/supplier.sqlite');
const server = supplier(store, { ...process.env, MANAGED_CATALOG:'true' }, peer);
let recovery: Promise<void> | undefined;
server.listen(Number(process.env.PORT ?? 3102), process.env.HOST ?? '127.0.0.1', () => {
  console.log('5号 supplier', mode, server.address());
  if (peer)
    recovery = new SupplierService(store, peer)
      .recover()
      .then(({ deferred }) => {
        console.log('OrgS recovery deferred:', deferred);
      })
      .catch(() => console.error('OrgS recovery incomplete. Check peer and retry.'));
});
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () =>
    server.close(async () => {
      await recovery;
      peer?.close();
      store.close();
    }),
  );
