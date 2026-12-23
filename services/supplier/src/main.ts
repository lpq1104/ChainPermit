import { orgSettings } from './profile.js';
import { mkdirSync } from 'node:fs';
import { Receipts } from './receipts.js';
import { supplier } from './server.js';
import { SupplierService } from './service.js';
import { connectOrgS } from './fabric.js';
import type { OrgS } from './contracts.js';

const mode = process.env.SERVICE_MODE ?? 'mock';
let peer: OrgS | undefined;
const extra = new Map<string,OrgS>();
if (mode === 'real') {
  try {
    peer = connectOrgS(orgSettings(process.env));
    for (const id of ['supplier_02','supplier_03'])
      extra.set(id,connectOrgS(orgSettings(process.env,id)));
  } catch {
    if (peer) throw new Error('Missing additional OrgS credentials. Check identity-map and MSP files.');
    console.error('OrgS not configured. Check identity, endpoint and TLS settings.');
  }
}
mkdirSync('data', { recursive: true });
const store = new Receipts(process.env.DATABASE_PATH || 'data/supplier.sqlite');
const server = supplier(store, { ...process.env, MANAGED_CATALOG:'true' }, peer, extra);
let recovery: Promise<void> | undefined;
server.listen(Number(process.env.PORT ?? 3102), process.env.HOST ?? '127.0.0.1', () => {
  console.log('5号 supplier', mode, server.address());
  if (peer)
    recovery = Promise.all([new SupplierService(store, peer, true).recover(),
      ...Array.from(extra, ([id, signer]) => new SupplierService(store, signer, true, id).recover())])
      .then(results => {
        const deferred = results.reduce((n,r)=>n+r.deferred,0);
        console.log('OrgS recovery deferred:', deferred);
      })
      .catch(() => console.error('OrgS recovery incomplete. Check peer and retry.'));
});
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () =>
    server.close(async () => {
      await recovery;
      peer?.close();
      for (const signer of extra.values()) signer.close();
      store.close();
    }),
  );
