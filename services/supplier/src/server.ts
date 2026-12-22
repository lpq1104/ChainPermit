import { createServer, type IncomingMessage } from 'node:http';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { id, quotes, codes, Fault, orderSchema, type OrgS } from './contracts.js';
import { decodeUpload, SupplierService } from './service.js';
import type { Receipts } from './receipts.js';

const roles = ['supervisor', 'agent', 'supplier'] as const;
async function body(req: IncomingMessage, max: number) {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > max) {
      req.resume();
      throw new Fault('PAYLOAD_TOO_LARGE');
    }
    parts.push(chunk);
  }
  if (!size) return {};
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)));
  } catch {
    throw new Fault('INVALID_ARGUMENT');
  }
}
export function supplier(receipts: Receipts, env: NodeJS.ProcessEnv, peer?: OrgS) {
  const managed = env.MANAGED_CATALOG === 'true';
  const currentQuotes = () => managed ? z.array(z.object({
    quoteId:id, quoteVersion:z.string(), supplierId:id, productId:id, quantity:z.number(),
    unitPrice:z.number(), amount:z.number(), deliveryDays:z.number(), warrantyMonths:z.number(), description:z.string(),
  })).parse(receipts.catalog()) : quotes;
  const mode = z.enum(['mock', 'real']).parse(env.SERVICE_MODE ?? 'mock');
  if (mode === 'mock' && peer) throw new Error('Mock mode cannot connect to a ledger');
  const service = peer && new SupplierService(receipts, peer);
  const sessions = new Map<string, string>();
  for (const role of roles) {
    const value = env[role.toUpperCase() + '_TOKEN']?.trim();
    if (!value || sessions.has(value))
      throw new Error('Configure three distinct supplier service tokens');
    sessions.set(value, role);
  }
  const origins = (env.CORS_ALLOWED_ORIGINS ?? 'http://localhost:5173').split(',').map((s) => s.trim());
  return createServer(async (req, res) => {
    const origin = req.headers.origin;
    res.setHeader('Vary', 'Origin');
    if (origin && origins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    const reply = (status: number, body: object) => {
      res.writeHead(status).end(JSON.stringify({ ...body, meta: { mode } }));
    };
    const ok = (data: unknown) => reply(200, { ok: true, data });
    const fail = (code: keyof typeof codes, data?: unknown) =>
      reply(codes[code], {
        ok: false,
        data,
        error: { code, message: code, retryable: codes[code] === 503 },
      });
    try {
      if (!req.url?.startsWith('/') || req.url.startsWith('//')) return fail('INVALID_ARGUMENT');
      const url = new URL('http://localhost' + req.url);
      const path = url.pathname;
      const q = url.searchParams;
      const health = req.method === 'GET' && path === '/health';
      const role = sessions.get(/^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '');
      if (!health && !role) return fail('UNAUTHENTICATED');
      if ('x-role' in req.headers || 'x-identity' in req.headers || 'x-signer' in req.headers)
        return fail('FORBIDDEN');
      const length = Number(req.headers['content-length'] ?? 0);
      const max = (path.endsWith('/evidence') ? 8 : 1) * 1024 * 1024;
      if (length > max) return fail('PAYLOAD_TOO_LARGE');
      if (req.method === 'GET' && (length || req.headers['transfer-encoding']))
        return fail('INVALID_ARGUMENT');
      if (health) {
        if (q.size) return fail('INVALID_ARGUMENT');
        let up = true;
        try {
          receipts.count();
        } catch {
          up = false;
        }
        const ledger = peer ? await peer.health().catch(() => false) : false;
        const data = {
          service: 'supplier',
          mode,
          dependencies: {
            sqlite: { status: up ? 'UP' : 'DOWN' },
            orgS: { status: !peer ? 'NOT_CONFIGURED' : ledger ? 'UP' : 'DOWN' },
          },
        };
        return up && (mode === 'mock' || ledger) ? ok(data) : fail('DEPENDENCY_UNAVAILABLE', data);
      }
      if (mode === 'real' && !peer) return fail('DEPENDENCY_UNAVAILABLE');
      if (path === '/api/v1/catalog') {
        if (role !== 'supplier') return fail('FORBIDDEN');
        if (q.size) return fail('INVALID_ARGUMENT');
        if (req.method === 'GET') return ok({items:currentQuotes()});
        if (req.method !== 'POST' || !managed) return fail('FORBIDDEN');
        const input = z.strictObject({
          productName:z.string().trim().min(1).max(40), quantity:z.int().positive(),
          unitPrice:z.int().positive(), deliveryDays:z.int().nonnegative(), warrantyMonths:z.int().nonnegative(),
        }).safeParse(await body(req, 4096));
        if (!input.success) return fail('INVALID_ARGUMENT');
        const data = input.data;
        const name = data.productName.normalize('NFKC');
        const productId = 'p_' + Buffer.from(name).toString('base64url');
        const amount = data.quantity * data.unitPrice;
        if (!id.safeParse(productId).success || !Number.isSafeInteger(amount)) return fail('INVALID_ARGUMENT');
        const quote = {quoteId:'quote_'+randomUUID().replaceAll('-',''), quoteVersion:'v1', supplierId:'supplier_01',
          productId, quantity:data.quantity, unitPrice:data.unitPrice, amount, deliveryDays:data.deliveryDays,
          warrantyMonths:data.warrantyMonths, description:name};
        receipts.addQuote(quote);
        return ok(quote);
      }
      if (req.method === 'GET' && path === '/api/v1/products')
        return q.size
          ? fail('INVALID_ARGUMENT')
          : ok({ items: managed ? Array.from(new Map(currentQuotes().map(item =>
              [item.productId,{productId:item.productId,name:item.description}])).values())
            : [{ productId: 'keyboard', name: '键盘' }] });
      if (req.method === 'GET' && path === '/api/v1/quotes') {
        const productId = q.get('productId') ?? '';
        const raw = q.get('quantity') ?? '';
        if (
          q.size !== 2 ||
          !id.safeParse(productId).success ||
          !/^[1-9]\d*$/.test(raw) ||
          !Number.isSafeInteger(Number(raw))
        )
          return fail('INVALID_ARGUMENT');
        return ok({
          items: currentQuotes().filter((item) => item.productId === productId && item.quantity === Number(raw)),
        });
      }
      const match = /^\/api\/v1\/quotes\/([^/]+)$/.exec(path);
      if (req.method === 'GET' && match) {
        const version = q.get('version') ?? '';
        if (q.size !== 1 || !id.safeParse(match[1]).success || !/^[A-Za-z0-9_-]{1,64}$/.test(version))
          return fail('INVALID_ARGUMENT');
        const quote = currentQuotes().find((item) => item.quoteId === match[1] && item.quoteVersion === version);
        return quote ? ok(quote) : fail('NOT_FOUND');
      }
      if (req.method === 'GET' && path === '/api/v1/orders') {
        if (role !== 'supplier') return fail('FORBIDDEN');
        if (!peer) return fail('DEPENDENCY_UNAVAILABLE');
        if (q.size) return fail('INVALID_ARGUMENT');
        const items = [];
        const seen = new Set<string>();
        let bookmark = '';
        do {
          const page = z.object({items:z.array(orderSchema).max(50), bookmark:z.string()}).parse(
            await peer.evaluate('ListRecords', {type:'Order', limit:50, ...(bookmark && {bookmark})}));
          bookmark = page.bookmark;
          if (seen.has(bookmark)) return fail('DEPENDENCY_UNAVAILABLE');
          seen.add(bookmark);
          for (let i=0; i<page.items.length; i+=6) {
            const batch = page.items.slice(i,i+6).filter(o => o.supplierId === 'supplier_01');
            items.push(...await Promise.all(batch.map(async o => ({
              orderId:o.orderId, amount:o.amount, status:o.status, productId:o.planSnapshot.productId,
              quantity:o.planSnapshot.quantity, createdAt:await peer.transactionTime?.(o.createTxId).catch(() => null) ?? null,
            }))));
          }
        } while (bookmark);
        return ok({items, source:{org:'OrgS', peerAlias:peer.peerAlias, checkedAt:new Date().toISOString()}});
      }
      const route =
        /^\/api\/v1\/(orders|operations|evidence)\/([^/]+)(?:\/(confirm|evidence|content))?$/.exec(path);
      if (!route) return fail('NOT_FOUND');
      if (role !== 'supplier') return fail('FORBIDDEN');
      const [, type, resourceId, action] = route;
      if (!resourceId || !id.safeParse(resourceId).success || q.size) return fail('INVALID_ARGUMENT');
      const send = (r: { status: number; body: object }) => reply(r.status, r.body);
      if (req.method === 'GET') {
        if (!service) return fail('DEPENDENCY_UNAVAILABLE');
        if (type === 'orders' && !action) return send(await service.order(resourceId));
        if (type === 'operations' && !action) return send(await service.operation(resourceId));
        if (type === 'evidence' && action === 'content') return send(await service.content(resourceId));
      }
      if (req.method === 'POST' && type === 'orders') {
        const input = await body(req, max);
        if (action === 'confirm') {
          if (!z.strictObject({}).safeParse(input).success) return fail('INVALID_ARGUMENT');
          return service ? send(await service.confirm(resourceId)) : fail('DEPENDENCY_UNAVAILABLE');
        }
        if (action === 'evidence') {
          const file = decodeUpload(resourceId, input);
          return service ? send(await service.register(file)) : fail('DEPENDENCY_UNAVAILABLE');
        }
      }
      return fail('NOT_FOUND');
    } catch (e) {
      if (e instanceof Fault) return fail(e.code);
      if (e instanceof z.ZodError) return fail('DEPENDENCY_UNAVAILABLE');
      if (e instanceof Error && e.message === 'IDEMPOTENCY_CONFLICT')
        return fail('IDEMPOTENCY_CONFLICT');
      return fail('INTERNAL_ERROR');
    }
  });
}
