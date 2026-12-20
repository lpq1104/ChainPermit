import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { z } from 'zod';
import { configuration } from './config.js';
import { Gateways, type Fetch } from './dependencies.js';
import { id } from './contracts.js';

const token = z.string().regex(/^[A-Za-z0-9_-]{32,256}$/)
  .refine((s) => !/REPLACE|CHANGE_ME|PLACEHOLDER/i.test(s));
const sessions = z.array(z.object({
  organization: z.literal('OrgP'), role: z.enum(['supervisor', 'agent']),
  identityAlias: id, canonicalIdentity: z.string().min(1).refine((s) => !s.startsWith('mock:')), token,
}));

function readLocal(path: string) {
  try { return readFileSync(path, 'utf8'); }
  catch { throw new Error(`无法读取 ${path}，请先配置同机真实服务`); }
}

// Use the same local sessions as tests/scripts/run-matrix.js. Never export a peer's .env.
export async function localReal(env: NodeJS.ProcessEnv, read = readLocal, fetcher: Fetch = globalThis.fetch) {
  const procurement = parseEnv(read('../procurement/.env'));
  const supplier = parseEnv(read('../supplier/.env'));
  if (procurement.SERVICE_MODE !== 'real' || supplier.SERVICE_MODE !== 'real') {
    throw new Error('采购和供应商 .env 均需设置 SERVICE_MODE=real');
  }
  let actors;
  try { actors = sessions.parse(JSON.parse(procurement.AUTH_SESSIONS_JSON ?? '')); }
  catch { throw new Error('请检查采购 AUTH_SESSIONS_JSON 及真实 OrgP 身份'); }
  const supervisor = actors.find((s) => s.role === 'supervisor');
  const alias = procurement.DEFAULT_AGENT_ALIAS || 'orgp-agent-01';
  const agent = actors.find((s) => s.role === 'agent' && s.identityAlias === alias);
  if (!supervisor || !agent) throw new Error('缺少采购主管或 DEFAULT_AGENT_ALIAS 对应的 agent 会话');

  const supplierToken = token.safeParse(supplier.AGENT_TOKEN);
  if (!supplierToken.success || procurement.SUPPLIER_AGENT_TOKEN !== supplierToken.data) {
    throw new Error('请核对采购 SUPPLIER_AGENT_TOKEN 与供应商 AGENT_TOKEN');
  }
  // Only forward local credentials to loopback, regardless of the agent's ordinary .env.
  const port = (value: string) => {
    if (!/^\d{1,5}$/.test(value) || +value < 1 || +value > 65535) throw new Error('服务 PORT 无效');
    return value;
  };
  const supplierPort = port(supplier.PORT || '3102');
  if (![`http://127.0.0.1:${supplierPort}`, `http://localhost:${supplierPort}`]
    .includes(procurement.SUPPLIER_BASE_URL?.replace(/\/$/, '') ?? '')) {
    throw new Error('采购 SUPPLIER_BASE_URL 需指向同机供应商端口');
  }
  const config = configuration({
    SERVICE_MODE: 'real', MODEL_MODE: 'real', DATABASE_PATH: './data/agent-real.sqlite',
    SUPERVISOR_ALIAS: supervisor.identityAlias, SUPERVISOR_TOKEN: supervisor.token,
    PROCUREMENT_AGENT_TOKEN: agent.token, SUPPLIER_AGENT_TOKEN: supplierToken.data,
    PROCUREMENT_BASE_URL: `http://127.0.0.1:${port(procurement.PORT || '3101')}`,
    SUPPLIER_BASE_URL: `http://127.0.0.1:${supplierPort}`,
    CORS_ALLOWED_ORIGINS: env.CORS_ALLOWED_ORIGINS,
    DEEPSEEK_API_KEY: env.DEEPSEEK_API_KEY, DEEPSEEK_BASE_URL: env.DEEPSEEK_BASE_URL,
    MODEL_ID: env.MODEL_ID, MODEL_TEMPERATURE: env.MODEL_TEMPERATURE,
    MODEL_MAX_TOKENS: env.MODEL_MAX_TOKENS, MODEL_TIMEOUT_MS: env.MODEL_TIMEOUT_MS,
  });
  const gateways = new Gateways(config, fetcher);
  const [p, s] = await Promise.all([gateways.health('procurement'), gateways.health('supplier')]);
  if (p.status !== 'UP' || s.status !== 'UP') {
    throw new Error(`请核对真实 /health：procurement(fabric)=${p.status} supplier(orgS)=${s.status}`);
  }
  return config;
}
