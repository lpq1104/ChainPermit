import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Receipts } from './receipts.js';

type Quote = {
  quoteId: string; quoteVersion: string; supplierId: string; productId: string;
  quantity: number; unitPrice: number; amount: number; deliveryDays: number;
  warrantyMonths: number; description: string;
};
const fixture = new URL('../../../../shared/fixtures/procurement-v1.json', import.meta.url);
const { quotes }: {quotes: Quote[]} = JSON.parse(readFileSync(fixture, 'utf8'));
quotes.sort((a,b) => a.quoteId.localeCompare(b.quoteId) || a.quoteVersion.localeCompare(b.quoteVersion));
const id = /^[A-Za-z0-9_-]{1,96}$/;
const roles = ['supervisor', 'agent', 'supplier'] as const;
const codes = {
  400:'INVALID_ARGUMENT', 401:'UNAUTHENTICATED', 403:'FORBIDDEN', 404:'NOT_FOUND',
  413:'PAYLOAD_TOO_LARGE', 503:'DEPENDENCY_UNAVAILABLE'
};

export function supplier(receipts: Receipts, env: NodeJS.ProcessEnv) {
  const sessions = new Map<string,string>();
  for (const role of roles) {
    const value = env[role.toUpperCase() + '_TOKEN']?.trim();
    if (!value || sessions.has(value)) throw new Error('Configure three distinct supplier service tokens');
    sessions.set(value, role);
  }
  const origins = (env.CORS_ALLOWED_ORIGINS ?? 'http://localhost:5173').split(',').map(s => s.trim());
  return createServer((req, res) => {
    const origin = req.headers.origin;
    res.setHeader('Vary', 'Origin');
    if (origin && origins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Headers','Authorization, Content-Type');
      res.setHeader('Access-Control-Allow-Methods','GET, POST, OPTIONS');
    }
    if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    const reply = (status: number, body: object) => {
      res.writeHead(status).end(JSON.stringify({...body,meta:{mode:'mock'}}));
    };
    const ok = (data: unknown) => reply(200,{ok:true,data});
    const fail = (status: keyof typeof codes, data?: unknown) => reply(status,{
      ok:false,data,error:{code:codes[status],message:codes[status],retryable:status===503}
    });

    if (!req.url?.startsWith('/') || req.url.startsWith('//')) return fail(400);
    const url = new URL('http://localhost'+req.url);
    const path = url.pathname;
    const q = url.searchParams;
    const health = req.method==='GET' && path==='/health';
    const role = sessions.get(/^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '');
    if (!health && !role) return fail(401);
    if ('x-role' in req.headers || 'x-identity' in req.headers || 'x-signer' in req.headers) return fail(403);
    const length = Number(req.headers['content-length'] ?? 0);
    if (length > (path.endsWith('/evidence') ? 8 : 1)*1024*1024) return fail(413);
    if (req.method==='GET' && (length || req.headers['transfer-encoding'])) return fail(400);
    if (health) {
      let up = true;
      try { receipts.count(); } catch { up = false; }
      const data = {service:'supplier',mode:'mock',dependencies:{
        sqlite:{status:up?'UP':'DOWN'},orgS:{status:'NOT_CONFIGURED'}
      }};
      return up ? ok(data) : fail(503,data);
    }
    if (req.method==='GET' && path==='/api/v1/products')
      return q.size ? fail(400) : ok({items:[{productId:'keyboard',name:'键盘'}]});
    if (req.method==='GET' && path==='/api/v1/quotes') {
      const productId=q.get('productId') ?? '';
      const raw=q.get('quantity') ?? '';
      if (q.size!==2 || !id.test(productId) || !/^[1-9]\d*$/.test(raw) ||
          !Number.isSafeInteger(Number(raw))) return fail(400);
      return ok({items:quotes.filter(item=>item.productId===productId && item.quantity===Number(raw))});
    }
    const match = /^\/api\/v1\/quotes\/([^/]+)$/.exec(path);
    if (req.method==='GET' && match) {
      const version=q.get('version') ?? '';
      if (q.size!==1 || !id.test(match[1]!) || !/^[A-Za-z0-9_-]{1,64}$/.test(version)) return fail(400);
      const quote=quotes.find(item=>item.quoteId===match[1] && item.quoteVersion===version);
      return quote ? ok(quote) : fail(404);
    }
    // D2 never reports an unconnected ledger as a successful order.
    if (/^\/api\/v1\/(orders|operations|evidence)\//.test(path)) {
      if (role!=='supplier') return fail(403);
      return q.size ? fail(400) : fail(503);
    }
    return fail(404);
  });
}
