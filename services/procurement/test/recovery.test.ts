import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { spawnSync } from "node:child_process";
import { setup } from "./procurement-fixture.js";
import { fixture } from "./helpers.js";
import { openStorage, claimStorage } from "../src/storage.js";
import { fingerprint } from "../src/operations.js";
import { buildApp } from "../src/app.js";

async function eventually(check: () => boolean) {
  const until = Date.now() + 10000;
  while (!check()) {
    if (Date.now() >= until)
      assert.fail("Recovery did not finish within test deadline.");
    await delay(25);
  }
}
async function planned(t: TestContext) {
  const f = await setup(t);
  assert.equal((await f.create()).statusCode, 200);
  const plan = {
    planId: "recovery_plan",
    planSnapshot: f.shared.planSnapshot,
    planHash: f.shared.expected.planHash,
    rationale: "C",
    quoteRefs: [{ quoteId: "quote_C", quoteVersion: "v1" }],
  };
  const post = (url: string, payload: Record<string, unknown>, role = 0) =>
    f
      .service()
      .app.inject({ method: "POST", url, payload, headers: f.headers(role) });
  assert.equal((await post("/api/v1/plans", plan, 1)).statusCode, 200);
  const approve = (approvalId = "recovery_approval") =>
    post("/api/v1/approvals", { planId: plan.planId, approvalId });
  const issue = () => post("/api/v1/approvals/recovery_approval/permit", {});
  const own = (id: string, role = 0) =>
    f.service().operations.getOwned(id, f.sessions[role]!.canonicalIdentity);
  return { ...f, plan, post, approve, issue, own };
}

test("background recovers an accepted transaction after restart without a client GET or another submit", async (t) => {
  const f = await setup(t);
  f.state.fail = "submit";
  const pending = await f.create();
  assert.equal(pending.statusCode, 202);
  const id = pending.json().recovery.operationId as string;
  f.state.fail = "commit";
  f.config.recoveryIntervalMs = 100;
  await f.restart();
  assert.equal(
    f.service().operations.getOwned(id, f.sessions[0]!.canonicalIdentity)
      .status,
    "UNKNOWN",
  );
  f.state.fail = "";
  await eventually(
    () =>
      !f
        .service()
        .operations.recoveryRecord(id, f.sessions[0]!.canonicalIdentity)
        .syncPending,
  );
  assert.equal(
    f.service().operations.getOwned(id, f.sessions[0]!.canonicalIdentity)
      .status,
    "VALID",
  );
  assert.equal(f.state.submits.length, 1);
});

test("read-only coordinator repairs VALID Plan links and UNKNOWN permit/consumption while preserving request IDs", async (t) => {
  const f = await planned(t);
  const original = f.state.query!;
  f.state.query = (method, input, identity) => {
    if (method === "QueryApproval") throw new Error("temporary read fault");
    return original(method, input, identity);
  };
  const approval = await f.approve();
  assert.equal(approval.statusCode, 500);
  const approvalId = approval.json().operationId as string;
  assert.equal(f.own(approvalId).status, "VALID");
  f.state.query = original;
  await f.service().recovery.tick();
  assert.equal(
    f.service().inputs.getPlan(f.plan.planId, f.sessions[0]!).status,
    "Approved",
  );
  assert.equal(
    f
      .service()
      .operations.recoveryRecord(approvalId, f.sessions[0]!.canonicalIdentity)
      .syncPending,
    false,
  );
  f.state.fail = "submit";
  const issue = await f.issue();
  assert.equal(issue.statusCode, 202);
  const issueId = issue.json().recovery.operationId as string;
  f.state.fail = "commit";
  await f.service().recovery.tick();
  assert.equal(f.own(issueId).status, "UNKNOWN");
  f.state.fail = "";
  await f.service().recovery.tick();
  assert.equal(f.own(issueId).status, "VALID");
  const permit = await f.service().app.inject({
    url: "/api/v1/approvals/recovery_approval/permit",
    headers: f.headers(1),
  });
  const input = {
    requestId: "recover_consume",
    permitId: permit.json().data.permitId,
    planSnapshot: f.plan.planSnapshot,
    planHash: f.plan.planHash,
    supplierId: f.plan.planSnapshot.supplierId,
    amount: f.plan.planSnapshot.amount,
    action: "CREATE_ORDER",
  };
  f.state.fail = "submit";
  const consumed = await f.post("/api/v1/executions", input, 1);
  assert.equal(consumed.statusCode, 202);
  const count = f.state.submits.length;
  f.state.fail = "";
  await f.service().recovery.tick();
  const operation = f.own(consumed.json().recovery.operationId, 1);
  assert.equal(operation.status, "VALID");
  assert.equal(operation.requestId, input.requestId);
  assert.equal(f.state.submits.length, count);
});

test("GET Operation checks ownership before probing, and never exposes stored original inputs or credentials", async (t) => {
  const f = await setup(t);
  f.state.fail = "submit";
  const first = await f.create();
  const id = first.json().recovery.operationId as string;
  f.state.fail = "";
  const calls = f.state.calls.length;
  const foreign = await f
    .service()
    .app.inject({ url: "/api/v1/operations/" + id, headers: f.headers(1) });
  assert.equal(foreign.statusCode, 404);
  assert.equal(f.state.calls.length, calls);
  assert.equal(
    f.service().operations.getOwned(id, f.sessions[0]!.canonicalIdentity)
      .status,
    "UNKNOWN",
  );
  const response = await f
    .service()
    .app.inject({ url: "/api/v1/operations/" + id, headers: f.headers(0) });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().data.status, "VALID");
  for (const key of [
    "payload",
    "ownerIdentity",
    "input_json",
    "parameterHash",
    "submission_protocol",
  ])
    assert.ok(!Object.hasOwn(response.json().data, key));
  assert.ok(!response.body.includes(f.sessions[0]!.token));
  assert.equal(f.state.submits.length, 1);
});

test("protocol-marked no-txId crashes are safely retryable; legacy no-txId rows remain UNKNOWN", async (t) => {
  const f = await setup(t);
  const ownerIdentity = f.sessions[0]!.canonicalIdentity;
  const safe = f.service().operations.begin({
    ownerIdentity,
    action: "CreateGrant",
    businessKey: f.input.grantId,
    parameterHash: fingerprint(f.input),
    payload: f.input,
    resourceType: "Grant",
    resourceId: f.input.grantId,
  }).operation;
  const legacy = f.service().operations.begin({
    ownerIdentity,
    action: "CreateGrant",
    businessKey: "legacy_grant",
    parameterHash: fingerprint({ legacy: true }),
    resourceType: "Grant",
    resourceId: "legacy_grant",
  }).operation;
  await f.restart();
  assert.equal(
    f.service().operations.getOwned(safe.operationId, ownerIdentity).status,
    "PENDING",
  );
  assert.equal(
    f.service().operations.getOwned(legacy.operationId, ownerIdentity).status,
    "UNKNOWN",
  );
  await f.service().recovery.tick();
  assert.equal(f.state.submits.length, 0);
  const ambiguous = await f.service().app.inject({
    url: "/api/v1/operations/" + legacy.operationId,
    headers: f.headers(0),
  });
  assert.equal(ambiguous.json().data.status, "UNKNOWN");
  assert.ok(ambiguous.json().data.error);
  const retry = await f.create();
  assert.equal(retry.statusCode, 200);
  assert.equal(retry.json().operationId, safe.operationId);
  assert.equal(f.state.submits.length, 1);
});

test("INVALID approval retries reread live state, preserve old attempts and serialize the same Plan association", async (t) => {
  const f = await planned(t);
  f.state.code = 11;
  const first = await f.approve();
  assert.equal(first.statusCode, 409);
  const oldId = first.json().operationId;
  const before = f.state.submits.length;
  await f.service().recovery.tick();
  assert.equal(f.state.submits.length, before);
  f.state.code = 0;
  const race = await Promise.all([f.approve(), f.approve()]);
  assert.ok(race.every((r) => r.statusCode === 200 || r.statusCode === 202));
  const replay = await f.approve();
  assert.equal(replay.statusCode, 200);
  assert.equal(f.state.submits.length, before + 1);
  assert.equal(f.own(oldId).status, "INVALID");
  assert.equal((await f.approve("different_approval")).statusCode, 409);
  const plan = await f.service().app.inject({
    url: "/api/v1/plans/" + f.plan.planId,
    headers: f.headers(1),
  });
  assert.equal(plan.json().data.approvalId, "recovery_approval");
});

test("INVALID consumption cannot retry after revocation, and policy failures cannot retry at all", async (t) => {
  const f = await planned(t);
  assert.equal((await f.approve()).statusCode, 200);
  const issued = await f.issue();
  assert.equal(issued.statusCode, 200);
  const input = {
    requestId: "invalid_consume",
    permitId: issued.json().data.permitId,
    planSnapshot: f.plan.planSnapshot,
    planHash: f.plan.planHash,
    supplierId: f.plan.planSnapshot.supplierId,
    amount: f.plan.planSnapshot.amount,
    action: "CREATE_ORDER",
  };
  f.state.code = 11;
  assert.equal((await f.post("/api/v1/executions", input, 1)).statusCode, 409);
  f.state.code = 0;
  assert.equal(
    (await f.post(`/api/v1/grants/${f.input.grantId}/revoke`, {})).statusCode,
    200,
  );
  const count = f.state.submits.length;
  assert.equal(
    (await f.post("/api/v1/executions", input, 1)).json().error.code,
    "GRANT_REVOKED",
  );
  assert.equal(f.state.submits.length, count);
  assert.equal(
    (await f.post("/api/v1/executions", { ...input, amount: 1 }, 1)).json()
      .error.code,
    "IDEMPOTENCY_CONFLICT",
  );
  const other = await setup(t);
  other.state.code = 10;
  assert.equal((await other.create()).statusCode, 409);
  other.state.code = 0;
  assert.equal((await other.create()).statusCode, 409);
  assert.equal(other.state.submits.length, 1);
});

test("DB ownership rejects a second app and tolerates PID reuse after a crash", async (t) => {
  const f = await setup(t);
  await assert.rejects(buildApp(f.config), /owns this database/);
  await f.restart();
  const standalone = fixture();
  try {
    const moduleUrl = new URL("../src/storage.js", import.meta.url).href;
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const {openStorage,claimStorage}=await import(process.argv[1]);const db=openStorage(process.argv[2]);claimStorage(db);db.close();`,
        moduleUrl,
        standalone.config.databasePath,
      ],
      { windowsHide: true, timeout: 20000 },
    );
    assert.equal(child.status, 0);
    const db = openStorage(standalone.config.databasePath);
    try {
      // Simulate the dead child's PID being reused by a live process.
      db.prepare("UPDATE runtime_owner SET pid=?").run(process.pid);
      const release = claimStorage(db);
      assert.throws(() => claimStorage(db), /owns this database/);
      assert.equal(
        db.prepare("SELECT pid FROM runtime_owner").get()!.pid,
        process.pid,
      );
      release();
    } finally {
      db.close();
    }
  } finally {
    standalone.cleanup();
  }
});

test("original inputs and terminal transaction evidence are immutable, and background work stops before DB close", async (t) => {
  const f = await setup(t);
  const created = await f.create();
  const id = created.json().operationId;
  const db = openStorage(f.config.databasePath);
  try {
    assert.throws(
      () =>
        db
          .prepare("UPDATE operations SET input_json='{}' WHERE operation_id=?")
          .run(id),
      /immutable/,
    );
    assert.throws(
      () =>
        db
          .prepare("UPDATE operations SET tx_id='changed' WHERE operation_id=?")
          .run(id),
      /immutable/,
    );
    assert.throws(
      () =>
        db
          .prepare(
            "UPDATE operations SET status='UNKNOWN' WHERE operation_id=?",
          )
          .run(id),
      /immutable/,
    );
  } finally {
    db.close();
  }
  f.state.fail = "submit";
  const pending = await f.service().app.inject({
    method: "POST",
    url: `/api/v1/grants/${f.input.grantId}/revoke`,
    headers: f.headers(0),
    payload: {},
  });
  assert.equal(pending.statusCode, 202);
  f.state.fail = "";
  f.state.block = "commit";
  const running = f.service().recovery.tick();
  await f.service().app.close();
  await running;
  await f.service().recovery.tick();
  assert.equal(f.state.submits.length, 2);
});

test("AC-08 restores approval and consumption after pre-accept broadcast failure using the original signed transaction", async (t) => {
  const f = await planned(t);
  f.state.requireAccepted = true;
  f.state.fail = "before-submit";
  const pending = await f.approve();
  assert.equal(pending.statusCode, 202);
  const operationId = pending.json().recovery.operationId as string;
  const original = f.own(operationId);
  const prepared = f
    .service()
    .operations.recoveryRecord(
      operationId,
      f.sessions[0]!.canonicalIdentity,
    ).preparedTransaction;
  assert.ok(prepared?.length);
  assert.equal(
    f.service().inputs.getPlan(f.plan.planId, f.sessions[0]!).status,
    "PendingApproval",
  );
  await f.restart();
  f.state.fail = "";
  await f.service().recovery.tick();
  assert.equal(f.own(operationId).status, "VALID");
  assert.equal(f.own(operationId).txId, original.txId);
  assert.equal(
    f.service().inputs.getPlan(f.plan.planId, f.sessions[0]!).status,
    "Approved",
  );
  assert.deepEqual(
    f
      .service()
      .operations.recoveryRecord(operationId, f.sessions[0]!.canonicalIdentity)
      .preparedTransaction,
    prepared,
  );
  assert.equal(f.state.submits.filter((id) => id === original.txId).length, 2);
  assert.equal((await f.issue()).statusCode, 200);
  const permit = (await f.issue()).json().data;
  f.state.fail = "before-submit";
  const requestId = "ac08_request";
  const payload = {
    permitId: permit.permitId,
    planSnapshot: f.plan.planSnapshot,
    planHash: f.shared.expected.planHash,
    supplierId: "supplier_01",
    amount: 190000,
    action: "CREATE_ORDER",
    requestId,
  };
  const consumption = await f.post("/api/v1/executions", payload, 1);
  assert.equal(consumption.statusCode, 202);
  const consumptionId = consumption.json().recovery.operationId as string;
  const consumptionTx = f.own(consumptionId, 1).txId;
  await f.restart();
  f.state.fail = "";
  await f.service().recovery.tick();
  assert.equal(f.own(consumptionId, 1).status, "VALID");
  assert.equal(f.own(consumptionId, 1).txId, consumptionTx);
  const replay = await f.post("/api/v1/executions", payload, 1);
  assert.equal(replay.statusCode, 200);
  assert.equal(replay.json().replayed, true);
  assert.equal(f.state.submits.filter((id) => id === consumptionTx).length, 2);
});
