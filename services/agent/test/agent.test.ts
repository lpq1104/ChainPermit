import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { configuration } from '../src/config.js';
import { payloadHash } from '../src/generated/chainpermit.js';
import { record, taskSchema, type Consumption, type Mode, type PlanInput, type Quote, type Snapshot } from '../src/contracts.js';
import type { Fetch } from '../src/dependencies.js';
import { planDigest, quoteSnapshot, selectQuote } from '../src/planning.js';
import { createAgent } from '../src/server.js';

const fixturePath = new URL('../../../../shared/fixtures/procurement-v1.json', import.meta.url);
const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as {
  task: Record<string, unknown>; quotes: Quote[]; planSnapshot: Snapshot; expected: { planHash: string };
};
const timestamp = '2026-12-13T06:00:00Z';
const task = taskSchema.parse({ ...fixture.task, schemaVersion: 1, createdAt: timestamp });
const secondTask = { ...task, taskId: 'other_task', grantId: 'other_grant' };
const supervisor = 'test-supervisor';
const colleague = 'test-other-supervisor';
const procurementAgent = 'test-procurement-agent';
const supplierAgent = 'test-supplier-agent';
const modelKey = 'test-model-key';
const approvalId = 'example_approval';
const permitId = 'example_permit';
const operationId = 'example_operation';
const txId = 'fixture_only_commit';
const descriptionMarker = 'TEST_ONLY_QUOTE_DESCRIPTION';

function json(status: number, body: object, mode: Mode = 'real') {
  return new Response(JSON.stringify(mode === 'mock' ? { ...body, meta: { mode } } : body), { status });
}

class Dependencies {
  mode: Mode = 'mock';
  executionTx = txId;
  mismatchedPayload = false;
  gatewayStatus = 'UP';
  procurementUnavailable = false;
  approve = false;
  permitIssued = true;
  draft:unknown;
  modelQuote = 'quote_C';
  modelRequests: { tools: string[]; containedDescription: boolean }[] = [];
  budget = task.budgetLimit;
  savedPlan?: PlanInput;
  submittedPlans: PlanInput[] = [];
  consumptionRequests: Consumption[] = [];
  recoveryReads: string[] = [];
  operationReads = 0;
  planReads = 0;
  commit: 'UNKNOWN' | 'VALID' | 'INVALID' = 'UNKNOWN';
  immediate: 'UNKNOWN' | 'VALID' | 'INVALID' | 'OK_ONLY' | 'REPLAY' = 'UNKNOWN';
  quotes = fixture.quotes.map((quote) => ({ ...quote, description: descriptionMarker }));

  execution(input: Consumption) {
    return {
      execution: {
        executionId: 'example_execution', orderId: 'example_order', requestId: input.requestId, permitId,
        approvalId, grantId: input.planSnapshot.grantId, planHash: input.planHash, consumeTxId: this.executionTx,
        payloadHash: payloadHash(this.mismatchedPayload ? { ...input, amount: input.amount + 1 } : input),
      },
      order: {
        orderId: 'example_order', executionId: 'example_execution', permitId, supplierId: input.supplierId,
        planHash: input.planHash, planSnapshot: input.planSnapshot, amount: input.amount, status: 'PendingSupplier',
      },
    };
  }

  fetch: Fetch = async (input, init) => {
    const url = new URL(String(input));
    const authorization = new Headers(init?.headers).get('Authorization');
    const { pathname } = url;
    const ok = (data: unknown, extra: object = {}) => json(200, { ok: true, data, ...extra }, this.mode);
    const error = (status: number, code: string) => json(status, { ok: false, error: { code } }, this.mode);
    if (url.hostname === 'model.example') {
      assert.equal(authorization, `Bearer ${modelKey}`);
      if (pathname === '/models') return json(200, { data: [{ id: 'deepseek-flash' }] });
      assert.equal(pathname, '/chat/completions');
      const body = JSON.parse(String(init?.body)) as { tools: { function: { name: string } }[] };
      if(body.tools[0]?.function.name==='ExtractDemand') return json(200,{
        id:'test-demand',model:'deepseek-flash',choices:[{finish_reason:'stop',message:{tool_calls:[
          {function:{name:'ExtractDemand',arguments:JSON.stringify(this.draft)}}]}}],
      });
      this.modelRequests.push({ tools: body.tools.map(({ function: tool }) => tool.name),
        containedDescription: String(init?.body).includes(descriptionMarker) });
      return json(200, {
        id: 'test-completion', model: 'deepseek-flash', usage: { prompt_tokens: 300, completion_tokens: 40 },
        choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{ function: { name: 'SubmitPlan', arguments: JSON.stringify({
          quoteId: this.modelQuote, quoteVersion: 'v1', rationale: '符合采购约束，且到货时间较短。',
        }) } }] } }],
      });
    }
    if (url.hostname === 'supplier.example') {
      if (pathname === '/health') return ok({ service: 'supplier', mode: this.mode, dependencies: { orgS: { status: 'UP' } } });
      assert.equal(authorization, `Bearer ${supplierAgent}`);
      if (pathname === '/api/v1/products') return ok({ items: [{ productId: task.productId, name: '键盘' }] });
      if (pathname === '/api/v1/quotes') return ok({ items: this.quotes });
      const found = this.quotes.find((quote) => `/api/v1/quotes/${quote.quoteId}` === pathname &&
        quote.quoteVersion === url.searchParams.get('version'));
      return found ? ok(found) : error(404, 'NOT_FOUND');
    }

    assert.equal(url.hostname, 'procurement.example');
    if (this.procurementUnavailable) throw new Error('test dependency down');
    if (pathname === '/health') return ok({ service: 'procurement', mode: this.mode,
      dependencies: { fabric: { status: this.gatewayStatus } } });
    if (pathname === `/api/v1/tasks/${task.taskId}` && authorization === `Bearer ${supervisor}`) {
      return ok({ ...task, budgetLimit: this.budget });
    }
    if (pathname === `/api/v1/tasks/${secondTask.taskId}` && authorization === `Bearer ${colleague}`) return ok(secondTask);
    if (pathname.startsWith('/api/v1/tasks/')) return error(404, 'NOT_FOUND');
    assert.equal(authorization, `Bearer ${procurementAgent}`);
    for (const current of [task, secondTask]) {
      if (pathname === `/api/v1/grants/${current.grantId}`)
        return ok({taskId:current.taskId, grantId:current.grantId, status:'Active', allowedSuppliers:['supplier_01']});
    }
    if (pathname === '/api/v1/plans' && init?.method === 'POST') {
      const plan = JSON.parse(String(init.body)) as PlanInput;
      this.submittedPlans.push(plan);
      this.savedPlan = plan;
      return ok({ ...plan, status: 'PendingApproval' });
    }
    if (this.savedPlan && pathname === `/api/v1/plans/${this.savedPlan.planId}`) {
      this.planReads++;
      return ok({ ...this.savedPlan, status: this.approve ? 'Approved' : 'PendingApproval',
        ...(this.approve ? { approvalId, ...(this.permitIssued ? { permitId } : {}) } : {}) });
    }
    if (pathname === `/api/v1/approvals/${approvalId}/permit` && this.savedPlan) {
      if (!this.permitIssued) return error(404, 'NOT_FOUND');
      const { planHash, planSnapshot } = this.savedPlan;
      return ok({ permitId, approvalId, planHash, grantId: planSnapshot.grantId, supplierId: planSnapshot.supplierId,
        amount: planSnapshot.amount, action: 'CREATE_ORDER', status: 'Active' });
    }
    if (pathname === '/api/v1/executions' && init?.method === 'POST') {
      const payload = JSON.parse(String(init.body)) as Consumption;
      this.consumptionRequests.push(payload);
      if (this.immediate === 'VALID') return ok(this.execution(payload), {
        operationId, transaction: { status: 'VALID', validationCode: 'VALID', txId },
      });
      if (this.immediate === 'OK_ONLY') return ok(this.execution(payload));
      if (this.immediate === 'REPLAY') return ok(this.execution(payload), { replayed: true, originalTxId: txId });
      if (this.immediate === 'INVALID') return json(409, { ok: false, error: { code: 'COMMIT_INVALID' },
        operationId, transaction: { status: 'INVALID', validationCode: 'MVCC_READ_CONFLICT', txId } }, this.mode);
      return json(202, { ok: false, error: { code: 'COMMIT_TIMEOUT' },
        recovery: { operationId, requestId: payload.requestId }, transaction: { status: 'UNKNOWN', txId } }, this.mode);
    }
    if (pathname === `/api/v1/operations/${operationId}`) {
      this.operationReads++;
      return ok({ operationId, requestId: this.consumptionRequests[0]?.requestId, status: this.commit, txId,
        ...(this.commit === 'INVALID' ? { validationCode: 'MVCC_READ_CONFLICT' } : {}) });
    }
    if (pathname.startsWith('/api/v1/executions/by-request/')) {
      const requestId = pathname.slice('/api/v1/executions/by-request/'.length);
      this.recoveryReads.push(requestId);
      const requested = this.consumptionRequests.find((entry) => entry.requestId === requestId);
      return requested && this.commit === 'VALID' ? ok(this.execution(requested)) : error(404, 'NOT_FOUND');
    }
    return error(404, 'NOT_FOUND');
  };
}

function environment(dependencies: Dependencies, databasePath = ':memory:', approvalWindow = 3000) {
  return configuration({
    SERVICE_MODE: dependencies.mode, DATABASE_PATH: databasePath,
    SUPERVISOR_TOKEN: supervisor, SUPERVISOR_SESSIONS_JSON: JSON.stringify({ colleague }),
    PROCUREMENT_AGENT_TOKEN: procurementAgent, SUPPLIER_AGENT_TOKEN: supplierAgent,
    PROCUREMENT_BASE_URL: 'http://procurement.example', SUPPLIER_BASE_URL: 'http://supplier.example',
    DEEPSEEK_BASE_URL: 'https://model.example', DEEPSEEK_API_KEY: modelKey,
    POLL_INTERVAL_MS: '15', APPROVAL_POLL_WINDOW_MS: String(approvalWindow),
  });
}

async function startServer(t: TestContext, dependencies: Dependencies, db?: string, window?: number) {
  const agent = createAgent(environment(dependencies, db, window), { fetch: dependencies.fetch });
  const listening = once(agent.server, 'listening');
  agent.server.listen(0, '127.0.0.1');
  await listening;
  const address = agent.server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await agent.close(); } };
  t.after(close);
  async function call(path: string, options: { token?: string | null; body?: object; headers?: HeadersInit; method?: string } = {}) {
    const headers = new Headers(options.headers);
    if (options.token !== null) headers.set('Authorization', `Bearer ${options.token ?? supervisor}`);
    if (options.body) headers.set('Content-Type', 'application/json');
    const response = await fetch(base + path, {
      method: options.method ?? (options.body ? 'POST' : 'GET'), headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    return { status: response.status, headers: response.headers, body: response.status === 204 ? {} : record(await response.json()) };
  }
  const post = (runId = 'test_run', taskId = task.taskId) => call('/api/v1/runs', { body: { runId, taskId } });
  const run = async () => record((await call('/api/v1/runs/test_run')).body.data);
  const traces = async () => record((await call('/api/v1/runs/test_run/traces')).body.data).items;
  return { call, post, run, traces, close };
}

async function until<T>(read: () => T | Promise<T>, done: (value: T) => boolean) {
  const deadline = Date.now() + 4500;
  do {
    const value = await read();
    if (done(value)) return value;
    await delay(15);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for the expected run state.');
}

test('demand extraction keeps unknown limits blank and never submits a plan',async t=>{
  const sources=new Dependencies();
  sources.mode='real';
  const agent=await startServer(t,sources);
  const path='/api/v1/demand-draft';
  const body={text:'购买37把有线键盘，希望安静'};
  const draft={itemName:'键盘',quantity:37,budgetYuan:null,maxDeliveryDays:null,minWarrantyMonths:null,
    specification:'有线',priorities:'安静',questions:['总预算是多少？']};
  sources.draft=draft;
  assert.equal((await agent.call(path,{body,token:null})).status,401);
  assert.equal((await agent.call(path,{body:{text:' '}})).status,400);
  assert.deepEqual((await agent.call(path,{body})).body.data,draft);
  for(const bad of [{quantity:-1},{budgetYuan:'3.123'},{supplierId:'fake'}]){
    sources.draft={...draft,...bad};
    assert.equal((await agent.call(path,{body})).body.ok,false);
  }
  assert.equal(sources.submittedPlans.length,0);
});

test('agent accepts a mock model only with mock services', () => {
  for (const [service, model] of [['mock', 'mock'], ['mock', 'real'], ['real', 'real']] as const) {
    const config = configuration({ SERVICE_MODE: service, MODEL_MODE: model });
    assert.equal(config.mode, service);
    assert.equal(config.model.mode, model);
  }
  assert.throws(() => configuration({ SERVICE_MODE: 'real', MODEL_MODE: 'mock' }),
    /MODEL_MODE=mock requires SERVICE_MODE=mock/);
});

test('fixed fixture selects C and matches the shared SHA-256', () => {
  const result = selectQuote(task, fixture.quotes);
  assert.equal(result.selected?.quoteId, 'quote_C');
  assert.ok(result.selected);
  assert.deepEqual(quoteSnapshot(task, result.selected), fixture.planSnapshot);
  assert.equal(planDigest(fixture.planSnapshot), fixture.expected.planHash);
  const supplierQuote = result.selected;
  assert.equal(selectQuote(task, [{ ...supplierQuote, quoteVersion: 'b' }, { ...supplierQuote, quoteVersion: 'A' }])
    .selected?.quoteVersion, 'A');
});

test('HTTP auth, input, health and ownership follow the common envelope', async (t) => {
  const sources = new Dependencies();
  const agent = await startServer(t, sources);
  assert.equal((await agent.call('/health', { token: null })).status, 200);
  assert.equal((await agent.call('/api/v1/runs', { method: 'OPTIONS', token: null,
    headers: { Origin: 'http://localhost:5173' } })).headers.get('access-control-allow-origin'), 'http://localhost:5173');
  const start = { runId: 'test_run', taskId: task.taskId };
  for (const [options, status, code] of [
    [{ token: null, body: start }, 401, 'UNAUTHENTICATED'],
    [{ token: procurementAgent, body: start }, 403, 'FORBIDDEN'],
    [{ body: start, headers: { 'X-Role': 'supervisor' } }, 403, 'FORBIDDEN'],
    [{ body: { ...start, extra: true } }, 400, 'INVALID_ARGUMENT'],
    [{ body: { ...start, runId: 'r'.repeat(97) } }, 400, 'INVALID_ARGUMENT'],
    [{ body: { ...start, taskId: 'task/1' } }, 400, 'INVALID_ARGUMENT'],
    [{ body: { ...start, runId: 'a'.repeat(1024 * 1024) } }, 413, 'PAYLOAD_TOO_LARGE'],
  ] as const) {
    const reply = await agent.call('/api/v1/runs', options);
    assert.equal(reply.status, status);
    assert.equal(record(reply.body.error).code, code);
    assert.equal(record(reply.body.meta).mode, 'mock');
  }
  assert.equal((await agent.call('/api/v1/runs/test_run?extra=1')).status, 400);
  assert.equal((await agent.call('/api/v1/runs', { body: start, token: colleague })).status, 404);
  assert.equal((await agent.post()).status, 200);
  assert.equal((await agent.call('/api/v1/runs/test_run/traces', { token: colleague })).status, 404);
  const lookup = `/api/v1/tasks/${task.taskId}/run`;
  assert.equal(record(record((await agent.call(lookup)).body.data).run).runId, 'test_run');
  assert.equal(record((await agent.call(lookup, { token: colleague })).body.data).run, null);
  sources.procurementUnavailable = true;
  const missing = await agent.post('fresh_run', secondTask.taskId);
  assert.equal(missing.status, 503);
  assert.equal(record(missing.body.error).retryable, true);
});

test('concurrent starts share one run and one immutable plan', async (t) => {
  const sources = new Dependencies();
  const agent = await startServer(t, sources);
  const replies = await Promise.all([agent.post(), agent.post()]);
  assert.ok(replies.every((reply) => reply.status === 200));
  assert.equal(replies.filter((reply) => reply.body.replayed === true).length, 1);
  const another = await agent.post('other_run');
  assert.equal(another.status, 409);
  assert.equal(record(another.body.error).code, 'INVALID_STATE');
  const conflict = await agent.post('test_run', secondTask.taskId);
  assert.equal(record(conflict.body.error).code, 'IDEMPOTENCY_CONFLICT');
  const run = await until(agent.run, (value) => value.status === 'WaitingApproval');
  assert.equal(sources.submittedPlans.length, 1);
  assert.equal(sources.submittedPlans[0]?.planSnapshot.quoteId, 'quote_C');
  assert.equal(sources.submittedPlans[0]?.planId, run.planId);
  assert.equal(sources.submittedPlans[0]?.planHash, fixture.expected.planHash);
  assert.deepEqual(sources.modelRequests, [{ tools: ['SubmitPlan'], containedDescription: false }]);
  const trace = JSON.stringify(await agent.traces());
  const list = JSON.parse(trace).find((entry: { output: { quotes?: unknown } }) => entry.output.quotes);
  assert.ok(list.output.quotes.length > 1);
  assert.ok(list.output.quotes.every((q: { amount: number }) => q.amount > 0));
  for (const secret of [supervisor, procurementAgent, supplierAgent, modelKey, descriptionMarker]) assert.ok(!trace.includes(secret));
});

test('infeasible task reports unmet constraints with zero plan or order requests', async (t) => {
  const sources = new Dependencies();
  sources.budget = 130000;
  const agent = await startServer(t, sources);
  await agent.post();
  const ending = await until(agent.run, (run) => run.status === 'NoSolution');
  assert.ok(record(ending).reason);
  assert.ok(Array.isArray(ending.unmetConstraints) && ending.unmetConstraints.includes('budgetLimit'));
  assert.equal(sources.submittedPlans.length, 0);
  assert.equal(sources.consumptionRequests.length, 0);
});

test('model selection outside the verified tool arguments cannot submit a plan', async (t) => {
  const sources = new Dependencies();
  sources.modelQuote = 'quote_B';
  const agent = await startServer(t, sources);
  await agent.post();
  const ending = await until(agent.run, (run) => run.status === 'Failed');
  assert.equal(record(ending.error).code, 'PLAN_MISMATCH');
  assert.equal(sources.submittedPlans.length, 0);
  assert.deepEqual(sources.modelRequests, [{ tools: ['SubmitPlan'], containedDescription: false }]);
});

test('mock results stay in WaitingApproval and replay can resume a paused poll', async (t) => {
  const sources = new Dependencies();
  sources.approve = true;
  const agent = await startServer(t, sources, undefined, 150);
  await agent.post();
  await until(() => sources.planReads, (reads) => reads > 0);
  await delay(210);
  const paused = sources.planReads;
  await delay(40);
  assert.equal(sources.planReads, paused);
  assert.equal((await agent.post()).body.replayed, true);
  await until(() => sources.planReads, (reads) => reads > paused);
  assert.equal((await agent.run()).status, 'WaitingApproval');
  assert.equal(sources.consumptionRequests.length, 0);
});

test('UNKNOWN persists through restart and queries the same original request', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'chainpermit-agent-test-'));
  const database = join(directory, 'runs.sqlite');
  const sources = new Dependencies();
  sources.mode = 'real';
  sources.approve = true;
  const before = await startServer(t, sources, database);
  let after: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    await before.post();
    const pending = await until(before.run, (run) => run.reason === 'EXECUTION_PENDING' && run.operationId === operationId);
    assert.equal(sources.consumptionRequests.length, 1);
    await before.close();

    const wrongMode = environment(sources, database);
    wrongMode.mode = 'mock';
    assert.throws(() => createAgent(wrongMode), /separate DATABASE_PATH/);
    after = await startServer(t, sources, database);
    await until(() => sources.recoveryReads, (values) => values.length > 0);
    assert.equal((await after.post()).body.replayed, true);
    assert.equal((await after.run()).requestId, pending.requestId);
    assert.equal(sources.operationReads > 0, true);
    sources.commit = 'VALID';
    const complete = await until(after.run, (run) => run.status === 'Completed');
    assert.equal(complete.executionId, 'example_execution');
    const queue='/api/v1/archives';
    for(const kind of ['QUOTE_SNAPSHOT','AGENT_TRACE','EXECUTION_LOG']){
      const job=record(record((await after.call(queue)).body.data).job);
      assert.equal(job.kind,kind);
      const raw=Buffer.from(String(job.contentBase64),'base64').toString();
      assert.equal(JSON.parse(raw).orderId,job.orderId);
      assert.ok(!raw.includes(procurementAgent));
      if(kind==='AGENT_TRACE') assert.match(raw,/QueryExecution/);
      await after.call(queue,{body:{evidenceId:job.evidenceId,error:null}});
    }
    assert.equal(record((await after.call(queue)).body.data).job,null);
    assert.equal(sources.consumptionRequests.length, 1);
    assert.ok(sources.recoveryReads.every((value) => value === pending.requestId));
    assert.match(JSON.stringify(await after.traces()), /QueryExecution/);
  } finally {
    await after?.close();
    await before.close();
    for (const file of [database, database + '-wal', database + '-shm']) rmSync(file, { force: true });
    rmdirSync(directory);
  }
});

test('real health requires a connected Gateway and real tasks cannot use mock responses', async (t) => {
  const sources = new Dependencies();
  sources.mode = 'real';
  sources.gatewayStatus = 'NOT_CONFIGURED';
  const agent = await startServer(t, sources);
  const health = await agent.call('/health', { token: null });
  assert.equal(health.status, 503);
  const dependencies = record(record(health.body.data).dependencies);
  assert.equal(record(dependencies.procurement).status, 'DOWN');
  assert.equal(record(dependencies.supplier).status, 'UP');
  sources.mode = 'mock';
  assert.equal((await agent.post()).status, 503);
  assert.equal((await agent.call('/api/v1/runs/test_run')).status, 404);
  assert.equal(sources.submittedPlans.length, 0);
});

test('recovery waits for the original transaction even if a different execution is visible', async (t) => {
  const sources = new Dependencies();
  sources.mode = 'real';
  sources.approve = true;
  sources.commit = 'VALID';
  sources.executionTx = 'another_tx';
  const agent = await startServer(t, sources);
  await agent.post();
  await until(() => sources.recoveryReads.length, (count) => count >= 2);
  assert.equal((await agent.run()).reason, 'EXECUTION_PENDING');
  sources.executionTx = txId;
  await until(agent.run, (run) => run.status === 'Completed');
  assert.equal(sources.consumptionRequests.length, 1);
});

test('replayed consumption pins originalTxId while querying the existing execution', async (t) => {
  const sources = new Dependencies();
  sources.mode = 'real';
  sources.approve = true;
  sources.commit = 'VALID';
  sources.immediate = 'REPLAY';
  sources.executionTx = 'another_tx';
  const agent = await startServer(t, sources);
  await agent.post();
  await until(() => sources.recoveryReads.length, (count) => count >= 2);
  assert.equal((await agent.run()).reason, 'EXECUTION_PENDING');
  sources.executionTx = txId;
  await until(agent.run, (run) => run.status === 'Completed');
  assert.equal(sources.consumptionRequests.length, 1);
});

test('VALID with a different consumption digest stays pending until a matching read', async (t) => {
  const sources = new Dependencies();
  sources.mode = 'real';
  sources.approve = true;
  sources.commit = 'VALID';
  sources.immediate = 'VALID';
  sources.mismatchedPayload = true;
  const agent = await startServer(t, sources);
  await agent.post();
  await until(() => sources.recoveryReads.length, (count) => count >= 2);
  assert.equal((await agent.run()).reason, 'EXECUTION_PENDING');
  sources.mismatchedPayload = false;
  await until(agent.run, (run) => run.status === 'Completed');
  assert.equal(sources.consumptionRequests.length, 1);
});

test('INVALID is investigated and does not send another consumption', async (t) => {
  const sources = new Dependencies();
  sources.mode = 'real';
  sources.approve = true;
  sources.immediate = 'INVALID';
  sources.commit = 'INVALID';
  const agent = await startServer(t, sources);
  await agent.post();
  const ending = await until(agent.run, (run) => run.status === 'Failed');
  assert.equal(record(ending.error).code, 'COMMIT_INVALID');
  assert.equal(sources.consumptionRequests.length, 1);
  assert.equal(sources.recoveryReads.length, 1);
});

test('HTTP 200 alone remains pending until the original execution can be verified', async (t) => {
  const sources = new Dependencies();
  sources.mode = 'real';
  sources.approve = true;
  sources.immediate = 'OK_ONLY';
  const agent = await startServer(t, sources);
  await agent.post();
  await until(() => sources.recoveryReads, (reads) => reads.length > 0);
  assert.equal((await agent.run()).reason, 'EXECUTION_PENDING');
  sources.commit = 'VALID';
  assert.equal((await until(agent.run, (run) => run.status === 'Completed')).executionId, 'example_execution');
  assert.equal(sources.consumptionRequests.length, 1);
});

test('observed VALID with the correct transaction and business linkage completes the run', async (t) => {
  const sources = new Dependencies();
  sources.mode = 'real';
  sources.approve = true;
  sources.permitIssued = false;
  sources.immediate = 'VALID';
  const agent = await startServer(t, sources);
  await agent.post();
  const waiting = await until(agent.run, (run) => run.approvalId === approvalId);
  assert.equal(waiting.status, 'WaitingApproval');
  assert.equal(sources.consumptionRequests.length, 0);
  sources.permitIssued = true;
  assert.equal((await until(agent.run, (run) => run.status === 'Completed')).executionId, 'example_execution');
  assert.equal(sources.consumptionRequests.length, 1);
  assert.equal(sources.recoveryReads.length, 0);
});
