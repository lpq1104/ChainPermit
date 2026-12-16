import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { gatewayFixture } from "./gateway-fixture.js";
import { buildApp } from "../src/app.js";
import type {
  Grant,
  PlanInput,
  Quote,
  TaskInput,
} from "../src/domain/inputs.js";

async function setup(t: TestContext) {
  const f = await gatewayFixture(t);
  const registry = JSON.parse(readFileSync(f.registryPath, "utf8")) as {
    identities: unknown[];
  };
  registry.identities.push({
    alias: "orgs-supplier",
    org: "orgs",
    mspId: "OrgSMSP",
    role: "supplier",
    supplierId: "supplier_01",
  });
  writeFileSync(f.registryPath, JSON.stringify(registry));
  const shared = JSON.parse(
    readFileSync(resolve("../../shared/fixtures/procurement-v1.json"), "utf8"),
  ) as {
    task: TaskInput;
    planSnapshot: PlanInput["planSnapshot"];
    expected: { planHash: string };
    quotes: Quote[];
  };
  const supplier = createServer((request, response) => {
    assert.equal(
      request.headers.authorization,
      "Bearer " + f.sessions[1]!.token,
    );
    const url = new URL(request.url!, "http://localhost");
    const quote = shared.quotes.find(
      (q) =>
        url.pathname.endsWith("/" + q.quoteId) &&
        url.searchParams.get("version") === q.quoteVersion,
    );
    response.writeHead(quote ? 200 : 404, {
      "content-type": "application/json",
    });
    response.end(JSON.stringify({ ok: true, data: quote }));
  });
  supplier.listen(0, "127.0.0.1");
  await once(supplier, "listening");
  const address = supplier.address();
  assert.ok(address && typeof address === "object");
  f.config.supplierBaseUrl = `http://127.0.0.1:${address.port}`;
  f.config.supplierAgentToken = f.sessions[1]!.token;
  let grant: Grant | undefined;
  const drafts = new Map<string, Grant>();
  f.state.query = (method, input) => {
    if (method === "QueryGrant" && grant && grant.grantId === input.grantId)
      return grant;
    throw new Error("CP_ERROR:NOT_FOUND:not found");
  };
  f.state.onEndorse = (method, input, txId, identity) => {
    const draft =
      method === "CreateGrant"
        ? ({
            ...input,
            schemaVersion: 1,
            principalId: identity,
            budgetUsed: 0,
            status: "Active",
            createTxId: txId,
          } as Grant)
        : ({ ...grant!, status: "Revoked", lastTxId: txId } as Grant);
    drafts.set(txId, draft);
    f.state.result = draft;
  };
  f.state.onSubmit = (txId) => {
    if (f.state.code === 0) grant = drafts.get(txId);
  };
  let service = await buildApp(f.config);
  t.after(async () => {
    await service.app.close();
    supplier.closeAllConnections();
    await new Promise<void>((done) => supplier.close(() => done()));
    f.cleanup();
  });
  const headers = (index: number) => ({
    authorization: "Bearer " + f.sessions[index]!.token,
  });
  async function restart() {
    await service.app.close();
    service = await buildApp(f.config);
  }
  const input = {
    grantId: shared.task.grantId,
    taskId: shared.task.taskId,
    agentIdentity: f.sessions[1]!.canonicalIdentity,
    allowedSuppliers: ["supplier_01"],
    allowedActions: ["CREATE_ORDER"],
    budgetLimit: shared.task.budgetLimit,
    policyVersion: "v1",
  };
  const task = await service.app.inject({
    method: "POST",
    url: "/api/v1/tasks",
    headers: headers(0),
    payload: shared.task,
  });
  assert.equal(task.statusCode, 200);
  const create = (payload = input) =>
    service.app.inject({
      method: "POST",
      url: "/api/v1/grants",
      headers: headers(0),
      payload,
    });
  return {
    ...f,
    shared,
    input,
    create,
    headers,
    restart,
    service: () => service,
  };
}

test("HTTP Task -> signed Grant -> real-source Plan enforces binding, replay, quotes and revocation", async (t) => {
  const f = await setup(t);
  const app = f.service().app;
  for (const change of [
    { budgetLimit: 1 },
    { agentIdentity: "orgp-agent" },
    { grantId: "wrong" },
  ]) {
    assert.equal((await f.create({ ...f.input, ...change })).statusCode, 409);
  }
  assert.equal(
    (await f.create({ ...f.input, allowedSuppliers: ["unknown"] })).statusCode,
    400,
  );
  assert.equal(
    (
      await app.inject({
        method: "POST",
        url: "/api/v1/grants",
        headers: f.headers(1),
        payload: f.input,
      })
    ).statusCode,
    403,
  );
  const created = await f.create();
  assert.equal(created.statusCode, 200);
  assert.equal(created.json().transaction.status, "VALID");
  assert.equal(created.json().data.budgetUsed, 0);
  assert.equal((await f.create()).json().replayed, true);
  assert.equal(f.state.submits.length, 1);
  const read = await app.inject({
    url: "/api/v1/grants/" + f.input.grantId,
    headers: f.headers(1),
  });
  assert.equal(read.statusCode, 200);
  assert.equal(
    (await app.inject({ url: "/api/v1/grants/foreign", headers: f.headers(1) }))
      .statusCode,
    404,
  );
  const plan = {
    planId: "real_source_plan",
    planSnapshot: f.shared.planSnapshot,
    planHash: f.shared.expected.planHash,
    rationale: "choose C",
    quoteRefs: [{ quoteId: "quote_C", quoteVersion: "v1" }],
  };
  const submitPlan = (payload = plan) =>
    app.inject({
      method: "POST",
      url: "/api/v1/plans",
      headers: f.headers(1),
      payload,
    });
  assert.equal((await submitPlan()).json().data.status, "PendingApproval");
  assert.equal((await submitPlan()).json().replayed, true);
  assert.ok(
    f.state.calls.some(
      (call) => call.method === "QueryGrant" && call.role === "agent",
    ),
  );
  assert.equal(
    (
      await submitPlan({
        ...plan,
        planId: "tampered",
        planHash: "0".repeat(64),
      })
    ).statusCode,
    409,
  );
  const revoke = () =>
    app.inject({
      method: "POST",
      url: `/api/v1/grants/${f.input.grantId}/revoke`,
      headers: f.headers(0),
      payload: {},
    });
  assert.equal((await revoke()).json().data.status, "Revoked");
  assert.equal((await revoke()).json().replayed, true);
  assert.equal(
    (await submitPlan({ ...plan, planId: "after_revoke" })).json().error.code,
    "GRANT_REVOKED",
  );
  assert.equal(f.state.submits.length, 2);
});

test("HTTP Grant UNKNOWN survives restart and recovers original tx without another broadcast", async (t) => {
  const f = await setup(t);
  f.state.fail = "submit";
  const first = await f.create();
  assert.equal(first.statusCode, 202);
  const recovery = first.json().recovery.operationId as string;
  const txId = first.json().transaction.txId;
  f.state.fail = "commit";
  assert.equal((await f.create()).statusCode, 202);
  assert.equal(f.state.submits.length, 1);
  await f.restart();
  f.state.fail = "";
  const replay = await f.create();
  assert.equal(replay.statusCode, 200);
  assert.equal(replay.json().replayed, true);
  assert.equal(replay.json().originalTxId, txId);
  assert.equal(f.state.submits.length, 1);
  const operation = await f.service().app.inject({
    url: "/api/v1/operations/" + recovery,
    headers: f.headers(0),
  });
  assert.equal(operation.json().data.status, "VALID");
  assert.equal(operation.json().data.txId, txId);
  assert.equal(
    (
      await f.service().app.inject({
        url: "/api/v1/operations/" + recovery,
        headers: f.headers(1),
      })
    ).statusCode,
    404,
  );
});

test("HTTP Grant persists pre-broadcast errors for explicit retry and retains INVALID evidence", async (t) => {
  const f = await setup(t);
  f.state.fail = "endorse";
  const rejected = await f.create();
  assert.equal(rejected.statusCode, 503);
  const operationId = rejected.json().operationId;
  assert.equal(f.state.submits.length, 0);
  await f.restart();
  f.state.fail = "";
  f.state.code = 11;
  const invalid = await f.create();
  assert.equal(invalid.statusCode, 409);
  assert.equal(invalid.json().operationId, operationId);
  assert.equal(invalid.json().transaction.validationCode, "MVCC_READ_CONFLICT");
  assert.equal(f.state.submits.length, 1);
  const op = await f.service().app.inject({
    url: "/api/v1/operations/" + operationId,
    headers: f.headers(0),
  });
  assert.equal(op.json().data.status, "INVALID");
  assert.equal((await f.create()).statusCode, 409);
  assert.equal(f.state.submits.length, 1);
});
