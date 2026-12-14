import { id, record, type Mode } from './contracts.js';

function value(env: NodeJS.ProcessEnv, name: string) {
  return env[name]?.trim() || undefined;
}

function number(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number, integer = true) {
  const result = Number(value(env, name) ?? fallback);
  if (!Number.isFinite(result) || result < min || result > max || (integer && !Number.isInteger(result))) {
    throw new Error(`Invalid ${name}`);
  }
  return result;
}

function baseUrl(env: NodeJS.ProcessEnv, name: string, fallback: string, httpsOnly = false) {
  try {
    const url = new URL(value(env, name) ?? fallback);
    if (url.username || url.password || url.search || url.hash ||
        (url.protocol !== 'https:' && (httpsOnly || url.protocol !== 'http:')) ||
        (!httpsOnly && url.pathname !== '/')) throw new Error();
    return url.href.replace(/\/+$/, '');
  } catch {
    throw new Error(`Invalid ${name}`);
  }
}

function mode(env: NodeJS.ProcessEnv, name: string, fallback: Mode): Mode {
  const result = value(env, name) ?? fallback;
  if (result !== 'mock' && result !== 'real') throw new Error(`Invalid ${name}`);
  return result;
}

type Session = { role: 'supervisor'; alias: string } | { role: 'agent' | 'supplier' | 'auditor' };

export function configuration(env: NodeJS.ProcessEnv) {
  const serviceMode = mode(env, 'SERVICE_MODE', 'mock');
  const modelMode = mode(env, 'MODEL_MODE', 'real');
  if (serviceMode === 'real' && modelMode === 'mock') throw new Error('MODEL_MODE=mock requires SERVICE_MODE=mock');

  const procurementToken = value(env, 'PROCUREMENT_AGENT_TOKEN') ?? value(env, 'AGENT_TOKEN');
  const supplierToken = value(env, 'SUPPLIER_AGENT_TOKEN') ?? value(env, 'AGENT_TOKEN');
  const sessions = new Map<string, Session>();
  const aliases = new Set<string>();
  function addSupervisor(alias: string, token: unknown) {
    if (!id.safeParse(alias).success || typeof token !== 'string' || !/^\S+$/.test(token) ||
        aliases.has(alias) || sessions.has(token)) throw new Error('Invalid supervisor session configuration');
    aliases.add(alias);
    sessions.set(token, { role: 'supervisor', alias });
  }
  const supervisor = value(env, 'SUPERVISOR_TOKEN');
  if (supervisor) addSupervisor(value(env, 'SUPERVISOR_ALIAS') ?? 'orgp-supervisor', supervisor);
  const otherSupervisors = value(env, 'SUPERVISOR_SESSIONS_JSON');
  if (otherSupervisors) {
    let parsed: Record<string, unknown>;
    try { parsed = record(JSON.parse(otherSupervisors)); } catch { throw new Error('Invalid SUPERVISOR_SESSIONS_JSON'); }
    if (Object.keys(parsed).length === 0) throw new Error('Invalid SUPERVISOR_SESSIONS_JSON');
    for (const [alias, token] of Object.entries(parsed)) addSupervisor(alias, token);
  }
  const restricted = [
    [procurementToken, 'agent'], [supplierToken, 'agent'],
    [value(env, 'SUPPLIER_TOKEN'), 'supplier'], [value(env, 'AUDITOR_TOKEN'), 'auditor'],
  ] as const;
  for (const [token, role] of restricted) {
    if (!token) continue;
    const assigned = sessions.get(token);
    if (!/^\S+$/.test(token) || (assigned && assigned.role !== role)) throw new Error('Conflicting role credentials');
    sessions.set(token, { role });
  }

  return {
    host: value(env, 'HOST') ?? '127.0.0.1',
    port: number(env, 'PORT', 3104, 1, 65535),
    origins: (env.CORS_ALLOWED_ORIGINS ?? 'http://localhost:5173').split(',').map((origin) => origin.trim()),
    mode: serviceMode,
    sessions,
    supervisorConfigured: aliases.size > 0,
    databasePath: value(env, 'DATABASE_PATH') ?? 'data/agent.sqlite',
    httpTimeout: number(env, 'HTTP_TIMEOUT_MS', 15000, 50, 150000),
    pollInterval: number(env, 'POLL_INTERVAL_MS', 2000, 10, 300000),
    approvalWindow: number(env, 'APPROVAL_POLL_WINDOW_MS', 1800000, 20, 86400000),
    procurement: { base: baseUrl(env, 'PROCUREMENT_BASE_URL', 'http://127.0.0.1:3101'), token: procurementToken },
    supplier: { base: baseUrl(env, 'SUPPLIER_BASE_URL', 'http://127.0.0.1:3102'), token: supplierToken },
    model: {
      mode: modelMode,
      base: baseUrl(env, 'DEEPSEEK_BASE_URL', 'https://api.deepseek.com', true),
      key: value(env, 'DEEPSEEK_API_KEY'),
      id: value(env, 'MODEL_ID') ?? 'deepseek-flash',
      temperature: number(env, 'MODEL_TEMPERATURE', 0, 0, 2, false),
      maxTokens: number(env, 'MODEL_MAX_TOKENS', 384, 32, 8192),
      timeout: number(env, 'MODEL_TIMEOUT_MS', 20000, 100, 120000),
    },
  };
}

export type Configuration = ReturnType<typeof configuration>;
