import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { accessSync, mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const agentDir = fileURLToPath(new URL('../', import.meta.url));
const teammateRepo = resolve(process.argv[2] ?? resolve(agentDir, '../..'));
const procurementDir = join(teammateRepo, 'services/procurement');
const supplierDir = join(teammateRepo, 'services/supplier');
const fixture = JSON.parse(readFileSync(join(teammateRepo, 'shared/fixtures/procurement-v1.json'), 'utf8'));
const readModel = join(procurementDir, 'fixtures/plan-read-model.example.json');
for (const path of [readModel, join(agentDir, 'dist/src/main.js'), join(procurementDir, 'dist/src/server.js'), join(supplierDir, 'dist/src/main.js')]) {
  accessSync(path);
}
if (!process.env.DEEPSEEK_API_KEY) throw new Error('Configure DEEPSEEK_API_KEY in services/agent/.env');

const testToken = () => randomBytes(24).toString('hex');
const supervisor = testToken();
const procurementAgent = testToken();
const supplierAgent = testToken();
const temp = mkdtempSync(join(tmpdir(), 'chainpermit-agent-smoke-'));
const children = [];
const databases = [];

async function freePort() {
  const socket = createServer();
  const listening = once(socket, 'listening');
  socket.listen(0, '127.0.0.1');
  await listening;
  const { port } = socket.address();
  await new Promise((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
  return port;
}

function launch(name, dir, entry, port, env) {
  const database = join(temp, `${name}.sqlite`);
  databases.push(database);
  const child = spawn(process.execPath, [entry], {
    cwd: dir,
    windowsHide: true,
    stdio: 'ignore',
    env: {
      Path: process.env.Path ?? process.env.PATH, SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP, TMP: process.env.TMP,
      SERVICE_MODE: 'mock', HOST: '127.0.0.1', PORT: String(port), DATABASE_PATH: database,
      ...env,
    },
  });
  child.on('error', () => {});
  const stopped = new Promise((resolve) => child.once('close', resolve));
  children.push({ child, stopped });
  return `http://127.0.0.1:${port}`;
}

async function until(read, accept, timeout, message) {
  const end = Date.now() + timeout;
  do {
    const value = await read();
    if (accept(value)) return value;
    await delay(100);
  } while (Date.now() < end);
  throw new Error(message);
}

async function request(base, path, token, input) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  if (input) headers['Content-Type'] = 'application/json';
  const response = await fetch(base + path, {
    method: input ? 'POST' : 'GET', headers, body: input ? JSON.stringify(input) : undefined,
    signal: AbortSignal.timeout(4000), redirect: 'error',
  });
  return { status: response.status, ...await response.json() };
}

async function ready(base, service) {
  return until(() => request(base, '/health').catch(() => ({})),
    (reply) => reply.status === 200 && reply.data?.service === service && reply.data?.mode === 'mock',
    12000, `${service} mock service did not become healthy`);
}

async function waitRun(base, runId) {
  return until(() => request(base, `/api/v1/runs/${runId}`, supervisor),
    ({ data }) => data && data.status !== 'Running', 30000, `${runId} did not finish planning`);
}

try {
  const ports = await Promise.all([freePort(), freePort(), freePort()]);
  assert.equal(new Set(ports).size, 3);
  const procurement = launch('procurement', procurementDir, 'dist/src/server.js', ports[0], {
    DEFAULT_AGENT_ALIAS: 'orgp-agent-01', MOCK_READ_MODEL_PATH: readModel,
    AUTH_SESSIONS_JSON: JSON.stringify([
      { token: supervisor, role: 'supervisor', organization: 'OrgP', identityAlias: 'orgp-supervisor', canonicalIdentity: 'mock:orgp-supervisor' },
      { token: procurementAgent, role: 'agent', organization: 'OrgP', identityAlias: 'orgp-agent-01', canonicalIdentity: 'mock:orgp-agent-01' },
    ]),
  });
  const supplier = launch('supplier', supplierDir, 'dist/src/main.js', ports[1], {
    SUPERVISOR_TOKEN: supervisor, AGENT_TOKEN: supplierAgent, SUPPLIER_TOKEN: testToken(),
  });
  await Promise.all([ready(procurement, 'procurement'), ready(supplier, 'supplier')]);

  const agent = launch('agent', agentDir, 'dist/src/main.js', ports[2], {
    PROCUREMENT_BASE_URL: procurement, SUPPLIER_BASE_URL: supplier, SUPERVISOR_TOKEN: supervisor,
    PROCUREMENT_AGENT_TOKEN: procurementAgent, SUPPLIER_AGENT_TOKEN: supplierAgent,
    DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY, DEEPSEEK_BASE_URL: process.env.DEEPSEEK_BASE_URL,
    MODEL_ID: process.env.MODEL_ID, MODEL_MODE: 'real', MODEL_TEMPERATURE: '0', MODEL_MAX_TOKENS: '384',
  });
  await ready(agent, 'agent');
  assert.equal((await request(procurement, '/api/v1/tasks', supervisor, fixture.task)).status, 200);
  const start = { runId: 'demo01_agent_smoke', taskId: fixture.task.taskId };
  assert.equal((await request(agent, '/api/v1/runs', supervisor, start)).status, 200);
  const waiting = await waitRun(agent, start.runId);
  assert.equal(waiting.data.status, 'WaitingApproval', JSON.stringify(waiting.data.error ?? {}));
  assert.equal(waiting.meta?.mode, 'mock');
  const plan = await request(procurement, `/api/v1/plans/${waiting.data.planId}`, supervisor);
  assert.equal(plan.data.status, 'PendingApproval');
  assert.equal(plan.data.planSnapshot.quoteId, fixture.expected.selectedQuoteId);
  assert.equal(plan.data.planHash, fixture.expected.planHash);
  const replay = await request(agent, '/api/v1/runs', supervisor, start);
  assert.equal(replay.replayed, true);
  assert.equal(replay.data.planId, plan.data.planId);
  const trace = await request(agent, `/api/v1/runs/${start.runId}/traces`, supervisor);
  const planTrace = trace.data.items.find(({ tool }) => tool === 'SubmitPlan');
  assert.equal(planTrace.output.model.mode, 'real');
  assert.ok(!trace.data.items.some(({ tool }) => tool === 'ConsumePermitAndCreateOrder'));

  const infeasible = { ...fixture.task, taskId: 'demo_no_solution_task', grantId: 'demo_no_solution_grant', budgetLimit: 130000 };
  assert.equal((await request(procurement, '/api/v1/tasks', supervisor, infeasible)).status, 200);
  const noSolutionId = 'demo_no_solution_run';
  assert.equal((await request(agent, '/api/v1/runs', supervisor, { runId: noSolutionId, taskId: infeasible.taskId })).status, 200);
  const noSolution = await waitRun(agent, noSolutionId);
  const noSolutionTrace = await request(agent, `/api/v1/runs/${noSolutionId}/traces`, supervisor);
  assert.equal(noSolution.data.status, 'NoSolution');
  assert.ok(noSolution.data.unmetConstraints.includes('budgetLimit'));
  assert.ok(!noSolutionTrace.data.items.some(({ tool }) => ['SubmitPlan', 'ConsumePermitAndCreateOrder'].includes(tool)));

  console.log(JSON.stringify({
    timestamp: new Date().toISOString(), runtime: process.version, integrationMode: 'mock',
    happyPath: { status: waiting.data.status, procurementPlanStatus: plan.data.status, quoteId: plan.data.planSnapshot.quoteId,
      planHash: plan.data.planHash, replayed: replay.replayed, tools: trace.data.items.map(({ tool }) => tool) },
    noSolution: { status: noSolution.data.status, unmetConstraints: noSolution.data.unmetConstraints, submittedPlan: false, sentConsumption: false },
    model: planTrace.output.model,
    modelParameters: { temperature: 0, maxTokens: 384, thinking: 'disabled' },
  }, null, 2));
} finally {
  for (const { child } of children) child.kill();
  await Promise.all(children.map(({ stopped }) => stopped));
  for (const database of databases) {
    for (const file of [database, database + '-wal', database + '-shm']) rmSync(file, { force: true });
  }
  rmdirSync(temp);
}
