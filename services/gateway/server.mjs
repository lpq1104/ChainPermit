import { auditArchive } from './archive.mjs';
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import { suppliers, bindings, checkPassword, digest, passwordHash, register, secret } from './store.mjs';

const id = '[A-Za-z0-9_-]{1,96}';
export const services = {
  procurement: { role: 'supervisor', port: 3101,
    GET: `tasks|(?:tasks|grants|plans|approvals|permits|operations|executions|orders)/${id}|approvals/${id}/permit`,
    POST: `tasks(?:/${id}/(?:edit|delete))?|grants|approvals|approvals/${id}/permit|(?:grants|permits)/${id}/revoke` },
  supplier: { role: 'supplier', port: 3102,
    GET: `inquiries|products|catalog|orders|(?:orders|operations)/${id}`, POST: `inquiries/${id}/bid|catalog(?:/${id}/(?:edit|delete))?|orders/${id}/confirm` },
  audit: { role: 'auditor', port: 3103,
    GET: `audit/orders(?:/${id}(?:/evidence)?)?`, POST: 'audit/verify-evidence' },
  agent: { role: 'supervisor', port: 3104, GET: `(?:runs/${id}(?:/traces)?|tasks/${id}/(?:run|inquiry))`, POST: `demand-draft|runs|tasks/${id}/(?:publish|recommend|choose|close)` },
};

class Fault extends Error {
  constructor(status, code) { super(code); this.status = status; }
}
const denied = () => new Fault(403, 'FORBIDDEN');
const unauthorized = () => new Fault(401, 'UNAUTHENTICATED');
const invalid = () => new Fault(400, 'INVALID_ARGUMENT');

async function readJson(req, limit) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') throw invalid();
  if (Number(req.headers['content-length']) > limit) throw new Fault(413, 'PAYLOAD_TOO_LARGE');
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw new Fault(413, 'PAYLOAD_TOO_LARGE');
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch { /* invalid JSON */ }
  throw invalid();
}

function respond(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
}
const ok = (res, data, status = 200) => respond(res, status, { ok: true, data });
const lifetime = 8 * 60 * 60;

export function createGateway({ db, origin, upstreams, now = Date.now }) {
  const secure = new URL(origin).protocol === 'https:';
  const allowedOrigins = new Set([origin]);
  if (origin === 'http://localhost:5173') allowedOrigins.add('http://127.0.0.1:5173');
  const name = secure ? '__Host-chainpermit' : 'chainpermit';
  const cookie = (value, age) => `${name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${secure ? '; Secure' : ''}`;
  const authenticated = db.prepare(`
    SELECT accounts.*, sessions.browser_id FROM sessions JOIN accounts ON accounts.id = sessions.account_id
    WHERE sessions.digest = ? AND sessions.expires > ? AND accounts.enabled = 1
  `);
  let windowStart = 0;
  let attempts = 0;
  let hashing = 0;
  const activity = db.prepare('INSERT INTO activity VALUES (?, ?, ?, ?, ?, ?)');

  function record(account, action, object, status, txId = null) {
    try {
      activity.run(now(), account.id, action, object, status, txId);
    } catch { console.error('Could not write gateway activity record'); }
  }

  async function credentials(req, res, path, token) {
    if (windowStart + 60_000 <= now()) {
      windowStart = now();
      attempts = 0;
    }
    if (attempts >= 60 || hashing >= 4) throw new Fault(429, 'RATE_LIMITED');
    attempts++;
    hashing++;
    try {
      const registering = path === '/auth/register';
      const body = await readJson(req, 4096);
      const fields = registering ? ['username', 'password', 'invitation'] : ['username', 'password'];
      if (Object.keys(body).some((key) => !fields.includes(key))
        || typeof body.username !== 'string' || !/^[A-Za-z0-9_-]{3,48}$/.test(body.username)
        || typeof body.password !== 'string' || body.password.length > 128
        || registering && (body.password.length < 12 || typeof body.invitation !== 'string'
          || !/^[A-Za-z0-9_-]{43}$/.test(body.invitation))) throw invalid();
      const username = body.username.toLowerCase();
      if (registering) {
        const salt = secret();
        const hash = (await passwordHash(body.password, salt)).toString('hex');
        if (!register(db, { username, invitation: body.invitation, salt, hash }))
          throw new Fault(400, 'REGISTRATION_REJECTED');
        return ok(res, {}, 201);
      }
      const account = db.prepare('SELECT * FROM accounts WHERE username = ?').get(username);
      if (!await checkPassword(body.password, account)
        || !db.prepare('SELECT enabled FROM accounts WHERE id = ?').get(account.id)?.enabled) throw unauthorized();
      const session = secret();
      db.prepare('DELETE FROM sessions WHERE digest = ? OR expires <= ?').run(token, now());
      db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run(digest(session), account.id, now() + lifetime * 1000, secret());
      record(account, 'POST /auth/login', 'account', 200);
      res.setHeader('Set-Cookie', cookie(session, lifetime));
      return ok(res, {});
    } finally {
      hashing--;
    }
  }

  return createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const { method, url: path } = req;
    const token = digest((req.headers.cookie ?? '').split(/;\s*/)
      .find((part) => part.startsWith(name + '='))?.slice(name.length + 1) ?? '');
    let account, txId;
    let object = 'gateway';
    let action = method;
    try {
      if (method !== 'GET' && !allowedOrigins.has(req.headers.origin)) throw denied();
      if (req.headers.authorization || Object.keys(req.headers).some((key) =>
        /^x-(role|identity|signer|org(?:-id)?|caller-identity|upstream)$/.test(key))) throw denied();
      if (method === 'POST' && (path === '/auth/login' || path === '/auth/register'))
        return await credentials(req, res, path, token);
      account = authenticated.get(token, now());
      if (!account) throw unauthorized();
      if (/^\/auth\/(me|logout|context)$/.test(path ?? '')) action = `${method} ${path}`;
      const binding = bindings[account.role];
      if (!binding || binding.organization !== account.organization ||
        !(account.role === 'supplier' ? suppliers.includes(account.identity) : binding.identity === account.identity)) throw denied();
      if (method === 'GET' && path === '/auth/me') {
        const { id, username, role, organization, browser_id } = account;
        return ok(res, { id, username, role, organization, browserId: browser_id });
      }
      if (req.headers['x-chainpermit-session'] !== account.browser_id) throw unauthorized();
      if (method === 'POST' && path === '/auth/logout') {
        db.prepare('DELETE FROM sessions WHERE digest = ?').run(token);
        res.setHeader('Set-Cookie', cookie('', 0));
        return ok(res, {});
      }
      if (path === '/auth/context' && method === 'GET') {
        const row = db.prepare('SELECT value FROM context WHERE account_id = ?').get(account.id);
        return ok(res, row ? JSON.parse(row.value) : {});
      }
      if (path === '/auth/context' && method === 'PUT') {
        const value = await readJson(req, 32 * 1024);
        if (!authenticated.get(token, now())) throw unauthorized();
        db.prepare('INSERT INTO context VALUES (?, ?) ON CONFLICT(account_id) DO UPDATE SET value = excluded.value')
          .run(account.id, JSON.stringify(value));
        return ok(res, {});
      }

      const archive=/^\/gateway\/audit\/api\/v1\/archives\/([A-Za-z0-9_-]{1,96})(?:\/(auto_[a-f0-9]{64}))?$/.exec(path??'');
      if(archive){
        if(account.role!=='auditor'||method!=='GET') throw denied();
        action='GET archive';
        object=archive[1];
        let result;
        try { result=await auditArchive(upstreams,archive[1],archive[2]); }
        catch { throw new Fault(502,'DEPENDENCY_UNAVAILABLE'); }
        if(!authenticated.get(token,now())) throw unauthorized();
        return ok(res,result);
      }
      const match = /^\/gateway\/(procurement|supplier|audit|agent)\/(health|api\/v1\/[A-Za-z0-9_/-]+)$/.exec(path ?? '');
      if (!match) throw new Fault(404, 'NOT_FOUND');
      const [, service, route] = match;
      action = `${method} ${service}`;
      object = route;
      const rule = services[service][method];
      const productLookup = service === 'supplier' && account.role === 'supervisor' && method === 'GET' && route === 'api/v1/products';
      if ((!productLookup && services[service].role !== account.role) || !(method === 'GET' && route === 'health')
        && !(rule && new RegExp(`^api/v1/(?:${rule})$`).test(route))) throw denied();
      const { base, token: upstreamToken } = upstreams[service];
      const signerToken = service === 'supplier' && account.role === 'supplier' && account.identity !== bindings.supplier.identity
        ? createHmac('sha256',upstreamToken).update(account.identity).digest('base64url') : upstreamToken;
      const headers = { Authorization: `Bearer ${signerToken}` };
      let body;
      if (method === 'POST') {
        const data = await readJson(req, service === 'audit' ? 8 * 1024 * 1024 : 1024 * 1024);
        if (Object.keys(data).some((key) =>
          /^(role|org(?:anization|id)?|mspid|(?:canonical|caller)?identity|identityalias|signer|principalid|upstream(?:url|address)?)$/i.test(key)))
          throw denied();
        if (!authenticated.get(token, now())) throw unauthorized();
        const businessId = data.taskId ?? data.grantId ?? data.approvalId ?? data.orderId ?? data.runId;
        if (typeof businessId === 'string' && new RegExp(`^${id}$`).test(businessId)) object = `${route}#${businessId}`;
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(data);
      }
      let reply, payload;
      try {
        reply = await fetch(`${base}/${route}`, {
          method, body, headers, redirect: 'error', signal: AbortSignal.timeout(120_000),
        });
        payload = await reply.json();
      } catch { throw new Fault(502, 'NETWORK_ERROR'); }
      const candidate = payload.transaction?.txId ?? payload.data?.transaction?.txId;
      if (typeof candidate === 'string' && /^[a-fA-F0-9]{64}$/.test(candidate)) txId = candidate;
      if (!authenticated.get(token, now())) throw unauthorized();
      if (reply.status === 401 || reply.status >= 500 && reply.status !== 503)
        throw new Fault(502, 'DEPENDENCY_UNAVAILABLE');
      return respond(res, reply.status, payload);
    } catch (error) {
      req.resume();
      const status = error instanceof Fault ? error.status : 500;
      const code = error instanceof Fault ? error.message : 'INTERNAL_ERROR';
      respond(res, status, { ok: false, error: { code, message: code, retryable: status >= 500 || status === 429 } });
    } finally {
      if (account) record(account, action, object, res.statusCode, txId);
    }
  });
}
