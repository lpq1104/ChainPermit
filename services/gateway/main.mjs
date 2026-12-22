import { bindings, digest, openStore, secret } from './store.mjs';
import { createGateway, services } from './server.mjs';

const [command, argument, duration = '24'] = process.argv.slice(2);
const database = process.env.GATEWAY_DATABASE || 'services/gateway/data/gateway.sqlite';

if (command === 'invite' && Object.hasOwn(bindings, argument)) {
  const hours = Number(duration);
  if (!Number.isInteger(hours) || hours < 1 || hours > 168) throw new Error('Invite validity must be 1–168 hours');
  const { identity, organization } = bindings[argument];
  const db = openStore(database);
  if (db.prepare('SELECT 1 FROM accounts WHERE identity = ? AND enabled = 1').get(identity))
    throw new Error('This identity already has an active account');
  const invitation = secret();
  db.prepare('INSERT INTO invites VALUES (?, ?, ?, ?, ?, NULL)')
    .run(digest(invitation), argument, identity, organization, Date.now() + hours * 3600_000);
  db.close();
  console.log(invitation);
} else if (command === 'disable' && argument) {
  const db = openStore(database);
  db.exec('BEGIN IMMEDIATE');
  db.prepare('UPDATE accounts SET enabled = 0 WHERE username = ?').run(argument.toLowerCase());
  db.prepare('DELETE FROM sessions WHERE account_id IN (SELECT id FROM accounts WHERE enabled = 0)').run();
  db.exec('COMMIT');
  db.close();
} else if (!command) {
  const origin = new URL(process.env.WEB_ORIGIN || 'http://localhost:5173');
  if (origin.href !== origin.origin + '/' || !['http:', 'https:'].includes(origin.protocol)
    || origin.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname))
    throw new Error('Invalid WEB_ORIGIN');
  const upstreams = {};
  for (const [service, { port }] of Object.entries(services)) {
    const key = service.toUpperCase();
    const base = new URL(process.env[`${key}_URL`] || `http://127.0.0.1:${port}`);
    const token = process.env[`${key}_TOKEN`];
    if (!['http:', 'https:'].includes(base.protocol) || base.href !== base.origin + '/'
      || !/^[A-Za-z0-9_-]{32,256}$/.test(token ?? '') || /REPLACE|PLACEHOLDER|CHANGE_ME/i.test(token))
      throw new Error(`Invalid ${key} upstream configuration`);
    upstreams[service] = { base: base.origin, token };
  }
  // The agent forwards the caller's supervisor credential to procurement to check task ownership.
  if (upstreams.agent.token !== upstreams.procurement.token
    || new Set(['procurement', 'supplier', 'audit'].map((service) => upstreams[service].token)).size !== 3)
    throw new Error('Procurement and agent must share the supervisor token; supplier and audit must use distinct tokens');
  const port = Number(process.env.GATEWAY_PORT || 3100);
  createGateway({ db: openStore(database), origin: origin.origin, upstreams }).listen(port, '127.0.0.1', () => {
    console.log(`ChainPermit gateway listening on 127.0.0.1:${port}`);
  });
} else {
  throw new Error('Usage: main.mjs [invite <supervisor|supplier|auditor> [hours] | disable <username>]');
}
