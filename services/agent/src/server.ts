import { z } from 'zod';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Configuration } from './config.js';
import { Fault, id, runRequest, taskSchema, upstreamData, type Mode } from './contracts.js';
import { data, DeepSeek, Gateways, type Fetch, type PlannerModel } from './dependencies.js';
import { inquiryAction } from './inquiries.js';
import { Runner } from './runner.js';
import { RunStore } from './store.js';

const maxJson = 1024 * 1024;

function send(res: ServerResponse, status: number, body: object, mode: Mode) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(mode === 'mock' ? { ...body, meta: { mode } } : body));
}

function contentLength(req: IncomingMessage) { return Number(req.headers['content-length'] ?? 0); }

async function jsonBody(req: IncomingMessage): Promise<unknown> {
  const contentType = req.headers['content-type'];
  if (contentType && !/^application\/json(?:\s*;|$)/i.test(contentType)) {
    req.resume();
    throw new Fault('INVALID_ARGUMENT');
  }
  let received = 0;
  const chunks: Buffer[] = [];
  for await (const value of req.iterator({ destroyOnReturn: false })) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    received += chunk.length;
    if (received > maxJson) {
      req.resume();
      throw new Fault('PAYLOAD_TOO_LARGE');
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new Fault('INVALID_ARGUMENT');
  }
}

export function createAgent(config: Configuration, options: { fetch?: Fetch; model?: PlannerModel } = {}) {
  const gateways = new Gateways(config, options.fetch);
  const model = options.model ?? new DeepSeek(config.model, options.fetch);
  const store = new RunStore(config.databasePath, config.mode);
  const runner = new Runner(store, gateways, model, config);

  async function readHealth() {
    const [procurement, supplier, modelHealth] = await Promise.all([
      gateways.health('procurement'), gateways.health('supplier'), model.health(),
    ]);
    let sqlite = false;
    try { sqlite = store.ping(); } catch { /* Report the dependency as down. */ }
    const dependencies = {
      procurement, supplier, model: modelHealth,
      sqlite: { status: sqlite ? 'UP' : 'DOWN' },
      supervisorSession: { status: config.supervisorConfigured ? 'UP' : 'NOT_CONFIGURED' },
    };
    return { service: 'agent', mode: config.mode, dependencies };
  }

  let health: ReturnType<typeof readHealth> | undefined;
  let healthUntil = 0;
  async function healthResponse(res: ServerResponse) {
    const now = Date.now();
    if (!health || now >= healthUntil) {
      health = readHealth();
      healthUntil = now + 3000;
    }
    const snapshot = await health;
    const ok = Object.values(snapshot.dependencies).every(({ status }) => status === 'UP');
    const error = new Fault('DEPENDENCY_UNAVAILABLE');
    send(res, ok ? 200 : 503, ok ? { ok, data: snapshot } : { ok, data: snapshot, error: error.detail }, config.mode);
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      if (res.destroyed || res.headersSent) return;
      const fault = error instanceof Fault ? error : new Fault('INTERNAL_ERROR');
      send(res, fault.status, { ok: false, error: fault.detail }, config.mode);
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Vary', 'Origin');
    const origin = req.headers.origin;
    if (origin && config.origins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    }
    if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }

    if (!req.url?.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\')) throw new Fault('INVALID_ARGUMENT');
    const path = req.url.split('?')[0];
    const url = new URL('http://agent.local' + req.url);
    if (path !== url.pathname || url.searchParams.size > 0 || url.hash) throw new Fault('INVALID_ARGUMENT');
    if ('x-role' in req.headers || 'x-identity' in req.headers || 'x-signer' in req.headers) throw new Fault('FORBIDDEN');
    if (contentLength(req) > maxJson) { req.resume(); throw new Fault('PAYLOAD_TOO_LARGE'); }
    if (req.method === 'GET' && (contentLength(req) !== 0 || req.headers['transfer-encoding'])) {
      req.resume();
      throw new Fault('INVALID_ARGUMENT');
    }
    if (req.method === 'GET' && path === '/health') { await healthResponse(res); return; }

    const token = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? '')?.[1];
    const session = token ? config.sessions.get(token) : undefined;
    if (!token || !session) throw new Fault('UNAUTHENTICATED');
    if (session.role !== 'supervisor') throw new Fault('FORBIDDEN');

    if (req.method==='POST' && path==='/api/v1/demand-draft') {
      const input=z.strictObject({text:z.string().trim().min(1).max(2000)}).safeParse(await jsonBody(req));
      if(!input.success) throw new Fault('INVALID_ARGUMENT');
      if(config.mode!=='real'||!model.extract) throw new Fault('DEPENDENCY_UNAVAILABLE');
      send(res,200,{ok:true,data:await model.extract(input.data.text)},config.mode);
      return;
    }
    // Internal supervisor routes. The browser gateway never proxies the queue.
    if(config.mode==='real' && path==='/api/v1/archives' && req.method==='GET'){
      send(res,200,{ok:true,data:{job:store.pendingArchive(session.alias)}},config.mode);
      return;
    }
    if(config.mode==='real' && path==='/api/v1/archives' && req.method==='POST'){
      const result=z.strictObject({evidenceId:id,error:z.string().regex(/^[A-Z_]{1,64}$/).nullable()}).safeParse(await jsonBody(req));
      if(!result.success) throw new Fault('INVALID_ARGUMENT');
      store.archiveResult(session.alias,result.data.evidenceId,result.data.error);
      send(res,200,{ok:true,data:{}},config.mode);
      return;
    }
    const status=/^\/api\/v1\/archives\/([A-Za-z0-9_-]{1,96})$/.exec(path??'');
    if(status && req.method==='GET'){
      send(res,200,{ok:true,data:{items:store.archiveStatus(session.alias,status[1]!)}},config.mode);
      return;
    }
    const rfq=/^\/api\/v1\/tasks\/([A-Za-z0-9_-]{1,96})\/(inquiry|publish|recommend|choose|close)$/.exec(path??'');
    if (rfq && config.mode==='real' && req.method===(rfq[2]==='inquiry'?'GET':'POST')) {
      const input=req.method==='POST'?await jsonBody(req):undefined;
      const reply=await gateways.getTask(rfq[1]!,token);
      const task=upstreamData(taskSchema,data(reply));
      if(reply.mode!=='real'||task.taskId!==rfq[1]) throw new Fault('PLAN_MISMATCH');
      const inquiry=await inquiryAction(gateways,task,rfq[2]!,model,input);
      send(res,200,{ok:true,data:{inquiry}},config.mode);
      return;
    }
    if (req.method === 'POST' && path === '/api/v1/runs') {
      const parsed = runRequest.safeParse(await jsonBody(req));
      if (!parsed.success) throw new Fault('INVALID_ARGUMENT');
      const { runId, taskId } = parsed.data;
      const existing = store.replay(runId, taskId, session.alias, config.approvalWindow);
      if (existing) {
        send(res, 200, { ok: true, data: existing.run, replayed: true }, existing.mode);
        runner.wake();
        return;
      }
      const reply = await gateways.getTask(taskId, token);
      const task = upstreamData(taskSchema, data(reply));
      if (task.taskId !== taskId) throw new Fault('DEPENDENCY_UNAVAILABLE', '采购服务返回了不同任务');
      if (reply.mode !== config.mode) throw new Fault('DEPENDENCY_UNAVAILABLE', '采购服务运行模式不匹配');
      const { work, replayed } = store.start(runId, task, session.alias, config.mode, config.approvalWindow);
      send(res, 200, { ok: true, data: work.run, ...(replayed ? { replayed } : {}) }, work.mode);
      runner.wake();
      return;
    }

    const lookup = /^\/api\/v1\/tasks\/([^/]+)\/run$/.exec(path ?? '');
    if (req.method === 'GET' && lookup) {
      const parsed = id.safeParse(lookup[1]);
      if (!parsed.success) throw new Fault('INVALID_ARGUMENT');
      send(res, 200, { ok: true, data: { run: store.latestForTask(parsed.data, session.alias) } }, config.mode);
      return;
    }

    const matched = /^\/api\/v1\/runs\/([^/]+)(\/traces)?$/.exec(path ?? '');
    if (req.method === 'GET' && matched) {
      let decoded: string;
      try { decoded = decodeURIComponent(matched[1] ?? ''); } catch { throw new Fault('INVALID_ARGUMENT'); }
      const parsed = id.safeParse(decoded);
      if (!parsed.success) throw new Fault('INVALID_ARGUMENT');
      const work = store.owned(parsed.data, session.alias);
      const response = matched[2] ? { runId: parsed.data, items: store.traces(parsed.data) } : work.run;
      send(res, 200, { ok: true, data: response }, work.mode);
      return;
    }
    throw new Fault('NOT_FOUND');
  }

  server.once('listening', () => runner.start());
  return {
    server,
    async close() {
      const closed = server.listening ? new Promise<void>((resolve, reject) =>
        server.close((error) => error ? reject(error) : resolve())) : Promise.resolve();
      await Promise.all([closed, runner.stop()]);
      store.close();
    },
  };
}
