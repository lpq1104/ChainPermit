import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { bindings, secret } from './store.mjs';

// Run from the repository root. The frozen .env files and service databases are the rollback inputs.
const names = ['procurement', 'supplier', 'audit', 'agent'];
const originals = Object.fromEntries(names.map((name) => {
  const source = readFileSync(`services/${name}/.env`, 'utf8');
  return [name, { source, env: parseEnv(source) }];
}));
const identities = JSON.parse(readFileSync('network/identities/identity-map.json', 'utf8')).identities;
const canonical = (alias) => identities.find((entry) => entry.alias === alias)?.canonicalIdentity;
const sessions = JSON.parse(originals.procurement.env.AUTH_SESSIONS_JSON);
const supervisors = sessions.filter(({ role }) => role === 'supervisor');
const supervisorAlias = bindings.supervisor.identity;
const agentAlias = originals.procurement.env.DEFAULT_AGENT_ALIAS || 'orgp-agent-01';
if (supervisors.length !== 1 || supervisors[0].identityAlias !== supervisorAlias
  || supervisors[0].canonicalIdentity !== canonical(supervisorAlias)
  || supervisors[0].organization !== bindings.supervisor.organization
  || !canonical(agentAlias)
  || sessions.filter(({ role }) => role === 'agent').length !== 1
  || !sessions.some(({ role, identityAlias, canonicalIdentity }) =>
    role === 'agent' && identityAlias === agentAlias && canonicalIdentity === canonical(agentAlias))
  || originals.supplier.env.ORGS_CANONICAL_IDENTITY !== canonical(bindings.supplier.identity)
  || originals.audit.env.ORGA_AUDITOR_ALIAS !== bindings.auditor.identity) {
  throw new Error('Existing service identities do not match the v2 single-identity bindings');
}

const supervisor = secret();
const supplier = secret();
const auditor = secret();
const procurementAgent = secret();
const supplierAgent = secret();
const localUrl = (name, fallback) => `http://127.0.0.1:${originals[name].env.PORT || fallback}`;
const updates = {
  procurement: {
    AUTH_SESSIONS_JSON: JSON.stringify(sessions.map((session) =>
      ({ ...session, token: session.role === 'supervisor' ? supervisor : procurementAgent }))),
    SUPPLIER_AGENT_TOKEN: supplierAgent,
    SUPPLIER_BASE_URL: localUrl('supplier', 3102),
  },
  supplier: { SUPERVISOR_TOKEN: supervisor, SUPPLIER_TOKEN: supplier, AGENT_TOKEN: supplierAgent },
  audit: { AUDITOR_TOKEN: auditor, MOCK_SUPERVISOR_TOKEN: supervisor },
  agent: {
    SERVICE_MODE: 'real', MODEL_MODE: 'real', DATABASE_PATH: './data/agent-real.sqlite',
    PROCUREMENT_BASE_URL: localUrl('procurement', 3101), SUPPLIER_BASE_URL: localUrl('supplier', 3102),
    SUPERVISOR_ALIAS: supervisorAlias, SUPERVISOR_TOKEN: supervisor, SUPERVISOR_SESSIONS_JSON: '',
    PROCUREMENT_AGENT_TOKEN: procurementAgent, SUPPLIER_AGENT_TOKEN: supplierAgent,
    AGENT_TOKEN: '', SUPPLIER_TOKEN: '', AUDITOR_TOKEN: '',
  },
};
const format = (values) => Object.entries(values).map(([key, value]) => `${key}='${value}'\n`).join('');
const outputs = new Map(names.map((name) => {
  const override = { ...updates[name], HOST: '127.0.0.1', CORS_ALLOWED_ORIGINS: 'http://127.0.0.1:3100' };
  const source = originals[name].source.split(/\r?\n/).filter((line) => {
    const key = /^\s*([A-Z_]+)\s*=/.exec(line)?.[1];
    return !key || !Object.hasOwn(override, key);
  }).join('\n');
  return [`services/${name}/.env.v2`, source.trimEnd() + '\n\n' + format(override)];
}));
outputs.set('services/gateway/.env.v2', format({
  PROCUREMENT_TOKEN: supervisor, AGENT_TOKEN: supervisor, SUPPLIER_TOKEN: supplier, AUDIT_TOKEN: auditor,
  ...Object.fromEntries(names.map((name, index) =>
    [`${name.toUpperCase()}_URL`, localUrl(name, 3101 + index)])),
}));
outputs.set('web/.env.v2', format({ VITE_USE_MOCK: 'false', VITE_AGENT_IDENTITY: canonical(agentAlias) }));
if ([...outputs.keys()].some((path) => existsSync(path))) throw new Error('A v2 configuration already exists');
const written = [];
try {
  for (const [path, content] of outputs) {
    writeFileSync(path, content, { flag: 'wx', mode: 0o600 });
    written.push(path);
  }
} catch (error) {
  for (const path of written) unlinkSync(path);
  throw error;
}
console.log('Generated six local v2 configurations. Restart all four services with .env.v2 before using the gateway.');
