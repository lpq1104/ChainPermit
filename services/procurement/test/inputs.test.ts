import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildApp } from "../src/app.js";
import {
  planDigest,
  type Grant,
  type PlanInput,
  type Quote,
  type TaskInput,
} from "../src/domain/inputs.js";
import { fixture } from "./helpers.js";
import { openStorage, bindStorageMode } from "../src/storage.js";
import { OperationRepository } from "../src/operations.js";
import { InputRepository } from "../src/repositories/inputs.js";
import { ApprovalRepository } from "../src/repositories/approvals.js";

function setup() {
  const f = fixture();
  const shared = JSON.parse(
    readFileSync(resolve("../../shared/fixtures/procurement-v1.json"), "utf8"),
  ) as {
    task: TaskInput;
    planSnapshot: PlanInput["planSnapshot"];
    quotes: Quote[];
    expected: { planHash: string };
  };
  const grant: Grant = {
    schemaVersion: 1,
    grantId: shared.task.grantId,
    taskId: shared.task.taskId,
    principalId: "mock:supervisor",
    agentIdentity: "mock:agent",
    allowedSuppliers: ["supplier_01"],
    allowedActions: ["CREATE_ORDER"],
    budgetLimit: 200000,
    budgetUsed: 0,
    policyVersion: "v1",
    status: "Active",
    createTxId: "mock_only",
  };
  const model = { schemaVersion: 1, grants: [grant], quotes: shared.quotes };
  const path = join(f.directory, "read-model.json");
  const writeModel = () => writeFileSync(path, JSON.stringify(model));
  writeModel();
  f.config.mockReadModelPath = path;
  const input: PlanInput = {
    planId: "demo01_plan",
    planSnapshot: shared.planSnapshot,
    planHash: shared.expected.planHash,
    rationale: "选中C",
    quoteRefs: [
      { quoteId: "quote_D", quoteVersion: "v1" },
      { quoteId: "quote_C", quoteVersion: "v1" },
    ],
  };
  return { ...f, shared, grant, model, writeModel, input };
}

test("only the owner can edit a saved task before grant submission", async () => {
  const f = setup();
  const service = await buildApp(f.config);
  try {
    const task = f.shared.task;
    const post = (url: string, payload: TaskInput, actor = 0) =>
      service.app.inject({method: "POST", url, headers: f.authorization(actor), payload});
    assert.equal((await post("/api/v1/tasks", task)).statusCode, 200);
    const url = "/api/v1/tasks/" + task.taskId + "/edit";
    const remove = (actor = 0) => service.app.inject({
      method: "POST", url: "/api/v1/tasks/"+task.taskId+"/delete", headers: f.authorization(actor), payload: {},
    });
    assert.equal((await remove(2)).statusCode,404);
    assert.equal((await remove()).json().data.archived,false);
    assert.equal((await remove()).statusCode,404);
    assert.equal((await post("/api/v1/tasks", task)).statusCode,200);
    assert.equal((await post(url, task, 2)).statusCode, 404);
    assert.equal((await post(url, {...task, quantity: 11})).json().data.quantity, 11);
    const db = openStorage(f.config.databasePath);
    try {
      db.prepare(`INSERT INTO operations(operation_id,owner_identity,action,business_key,parameter_hash,status,created_at,updated_at)
        VALUES('op','mock:supervisor','CreateGrant',?,'hash','PENDING','now','now')`).run(task.grantId);
      assert.equal((await post(url, task)).statusCode, 409);
      assert.equal((await remove()).statusCode,409);
      db.prepare(`INSERT INTO operations(operation_id,owner_identity,action,business_key,parameter_hash,status,tx_id,validation_code,created_at,updated_at)
        VALUES('rev','mock:supervisor','RevokeGrant',?,'hash','VALID','tx','VALID','now','now')`).run(task.grantId);
      assert.equal((await remove()).json().data.archived,true);
      assert.equal(db.prepare("SELECT count(*) n FROM tasks").get()!.n,1);
      const list = await service.app.inject({url:"/api/v1/tasks",headers:f.authorization(0)});
      assert.deepEqual(list.json().data,[]);
      assert.throws(() => db.prepare("UPDATE tasks SET input_json=?").run(JSON.stringify(task)), /immutable/);
    } finally {
      db.close();
    }
  } finally {
    await service.app.close();
    f.cleanup();
  }
});

test("Task creation is strict, identity-bound, immutable and idempotent across restart", async () => {
  const f = setup();
  let service = await buildApp(f.config);
  try {
    const create = () =>
      service.app.inject({
        method: "POST",
        url: "/api/v1/tasks",
        headers: f.authorization(0),
        payload: f.shared.task,
      });
    const first = await create();
    assert.equal(first.statusCode, 200);
    assert.equal(first.json().meta.mode, "mock");
    assert.equal(first.json().transaction, undefined);
    const again = await create();
    assert.equal(again.json().replayed, true);
    assert.deepEqual(again.json().data, first.json().data);
    assert.equal(
      (
        await service.app.inject({
          method: "POST",
          url: "/api/v1/tasks",
          headers: f.authorization(1),
          payload: f.shared.task,
        })
      ).statusCode,
      403,
    );
    for (const extra of [
      { ...f.shared.task, role: "supervisor" },
      { ...f.shared.task, quantity: "10" },
      { ...f.shared.task, quantity: 0 },
      { ...f.shared.task, budgetLimit: Number.MAX_SAFE_INTEGER + 1 },
      { ...f.shared.task, requirementText: null },
      { ...f.shared.task, requirementText: "  " },
    ]) {
      assert.equal(
        (
          await service.app.inject({
            method: "POST",
            url: "/api/v1/tasks",
            headers: f.authorization(0),
            payload: extra,
          })
        ).statusCode,
        400,
      );
    }
    const conflict = await service.app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: f.authorization(0),
      payload: { ...f.shared.task, quantity: 11 },
    });
    assert.equal(conflict.statusCode, 409);
    const other = await service.app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: f.authorization(2),
      payload: f.shared.task,
    });
    assert.equal(other.statusCode, 404);
    const hiddenGrant = await service.app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: f.authorization(2),
      payload: { ...f.shared.task, taskId: "other_task" },
    });
    assert.equal(hiddenGrant.statusCode, 404);
    assert.equal(
      (
        await service.app.inject({
          url: "/api/v1/tasks/demo01_task",
          headers: f.authorization(2),
        })
      ).statusCode,
      404,
    );
    const reserve = await service.app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: f.authorization(0),
      payload: { ...f.shared.task, taskId: "different_task" },
    });
    assert.equal(reserve.statusCode, 409);
    await service.app.close();
    service = await buildApp(f.config);
    const recovered = await service.app.inject({
      url: "/api/v1/tasks/demo01_task",
      headers: f.authorization(1),
    });
    assert.deepEqual(recovered.json().data, first.json().data);
    assert.ok(!recovered.body.includes("mock:agent"));
  } finally {
    await service.app.close();
    f.cleanup();
  }
});

test("Plan checks real input shape and read-only fixtures; replay bypasses unavailable dependencies", async () => {
  const f = setup();
  let service = await buildApp(f.config);
  try {
    assert.equal(planDigest(f.input.planSnapshot), f.input.planHash);
    await service.app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: f.authorization(0),
      payload: f.shared.task,
    });
    const submit = (input: object) =>
      service.app.inject({
        method: "POST",
        url: "/api/v1/plans",
        headers: f.authorization(1),
        payload: input,
      });
    const [a, b] = await Promise.all([submit(f.input), submit(f.input)]);
    assert.equal(a.statusCode, 200);
    assert.equal(b.statusCode, 200);
    assert.equal(
      Number(Boolean(a.json().replayed)) + Number(Boolean(b.json().replayed)),
      1,
    );
    assert.equal(a.json().data.status, "PendingApproval");
    assert.equal(a.json().data.approvalId, undefined);
    assert.equal(a.json().data.permitId, undefined);
    assert.equal(a.json().transaction, undefined);
    assert.equal(
      (
        await submit({
          ...f.input,
          quoteRefs: [...f.input.quoteRefs].reverse(),
        })
      ).json().replayed,
      true,
    );
    assert.equal(
      (await submit({ ...f.input, rationale: "修改已存在的方案" })).statusCode,
      409,
    );
    assert.equal(
      (
        await service.app.inject({
          url: "/api/v1/plans/demo01_plan",
          headers: f.authorization(2),
        })
      ).statusCode,
      404,
    );
    await service.app.close();
    delete f.config.mockReadModelPath;
    service = await buildApp(f.config);
    assert.equal((await submit(f.input)).json().replayed, true);
    assert.equal(
      (await submit({ ...f.input, planId: "new_plan" })).statusCode,
      503,
    );
    assert.equal(
      (
        await service.app.inject({
          url: "/api/v1/plans/new_plan",
          headers: f.authorization(1),
        })
      ).statusCode,
      404,
    );
  } finally {
    await service.app.close();
    f.cleanup();
  }
});

test("Plan rejects tampering, hard-constraint violations and unsafe arithmetic before saving", async () => {
  const f = setup();
  const service = await buildApp(f.config);
  try {
    await service.app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: f.authorization(0),
      payload: f.shared.task,
    });
    const submit = (payload: object) =>
      service.app.inject({
        method: "POST",
        url: "/api/v1/plans",
        headers: f.authorization(1),
        payload,
      });
    const zeroPrice = await submit({
      ...f.input,
      planSnapshot: { ...f.input.planSnapshot, unitPrice: 0, amount: 0 },
    });
    assert.equal(zeroPrice.statusCode, 400);
    for (const payload of [
      { ...f.input, identity: "other" },
      { ...f.input, quoteRefs: [...f.input.quoteRefs, ...f.input.quoteRefs] },
      { ...f.input, quoteRefs: [{ quoteId: "quote_D", quoteVersion: "v1" }] },
      {
        ...f.input,
        planSnapshot: {
          ...f.input.planSnapshot,
          unitPrice: Number.MAX_SAFE_INTEGER,
          amount: Number.MAX_SAFE_INTEGER,
        },
      },
      { ...f.input, planSnapshot: { ...f.input.planSnapshot, amount: 1 } },
      { ...f.input, rationale: null },
    ]) {
      assert.equal((await submit(payload)).statusCode, 400);
    }
    for (const change of [
      { productId: "other" },
      { quantity: 9, amount: 171000 },
      { amount: 210000, unitPrice: 21000 },
      { deliveryDays: 4 },
      { warrantyMonths: 12 },
      { grantId: "wrong_grant" },
      { unitPrice: 18000, amount: 180000 },
    ]) {
      const snapshot = { ...f.input.planSnapshot, ...change };
      const response = await submit({
        ...f.input,
        planSnapshot: snapshot,
        planHash: planDigest(snapshot),
      });
      assert.equal(response.statusCode, 409);
      assert.equal(response.json().error.code, "PLAN_MISMATCH");
    }
    assert.equal(
      (await submit({ ...f.input, planHash: "a".repeat(64) })).statusCode,
      409,
    );
    const missing = await submit({
      ...f.input,
      quoteRefs: [
        ...f.input.quoteRefs,
        { quoteId: "missing", quoteVersion: "v1" },
      ],
    });
    assert.equal(missing.statusCode, 404);
    assert.equal(
      (
        await service.app.inject({
          url: "/api/v1/plans/demo01_plan",
          headers: f.authorization(1),
        })
      ).statusCode,
      404,
    );
  } finally {
    await service.app.close();
    f.cleanup();
  }
});

test("Revoked, mismatched and insufficient Grants cannot produce stored plans", async () => {
  const f = setup();
  let service = await buildApp(f.config);
  try {
    await service.app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: f.authorization(0),
      payload: f.shared.task,
    });
    for (const [change, expected] of [
      [{ status: "Revoked" }, "GRANT_REVOKED"],
      [{ allowedSuppliers: ["other_supplier"] }, "PLAN_MISMATCH"],
      [{ principalId: "other_owner" }, "PLAN_MISMATCH"],
      [{ agentIdentity: "other_agent" }, "PLAN_MISMATCH"],
      [{ budgetUsed: 20000 }, "BUDGET_EXCEEDED"],
    ] as const) {
      await service.app.close();
      f.model.grants[0] = { ...f.grant, ...change } as Grant;
      f.writeModel();
      service = await buildApp(f.config);
      const response = await service.app.inject({
        method: "POST",
        url: "/api/v1/plans",
        headers: f.authorization(1),
        payload: f.input,
      });
      assert.equal(response.statusCode, 409);
      assert.equal(response.json().error.code, expected);
    }
  } finally {
    await service.app.close();
    f.cleanup();
  }
});

test("Approval reservation and Operation are one transaction; conflicts leave no orphan operations", async () => {
  const f = setup();
  const service = await buildApp(f.config);
  let second: ReturnType<typeof openStorage> | undefined;
  try {
    await service.app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: f.authorization(0),
      payload: f.shared.task,
    });
    await service.app.inject({
      method: "POST",
      url: "/api/v1/plans",
      headers: f.authorization(1),
      payload: f.input,
    });
    const owner = f.config.sessions[0]!;
    // The unconnected HTTP handler must not reserve or approve anything.
    const unavailable = await service.app.inject({
      method: "POST",
      url: "/api/v1/approvals",
      headers: f.authorization(0),
      payload: { planId: "demo01_plan", approvalId: "approval_1" },
    });
    assert.equal(unavailable.statusCode, 503);
    assert.equal(service.operations.listUnresolved().length, 0);
    const first = service.approvals.reserve("demo01_plan", "approval_1", owner);
    second = openStorage(f.config.databasePath);
    const otherRepo = new ApprovalRepository(
      second,
      new InputRepository(second),
      new OperationRepository(second),
    );
    assert.equal(
      otherRepo.reserve("demo01_plan", "approval_1", owner).operation
        .operationId,
      first.operation.operationId,
    );
    assert.throws(
      () => otherRepo.reserve("demo01_plan", "approval_2", owner),
      /reserved/,
    );
    assert.equal(service.operations.listUnresolved().length, 1);
    assert.throws(
      () =>
        service.approvals.reserve(
          "demo01_plan",
          "approval_1",
          f.config.sessions[1]!,
        ),
      /cannot perform/,
    );
    const query = await service.app.inject({
      url: "/api/v1/plans/demo01_plan",
      headers: f.authorization(1),
    });
    assert.equal(query.json().data.status, "PendingApproval");
    assert.equal(query.json().data.operationId, first.operation.operationId);
    assert.equal(query.json().data.approvalId, undefined);
    const before = service.inputs.getPlan("demo01_plan", owner);
    assert.throws(
      () =>
        second!
          .prepare(
            `UPDATE plans SET input_json='{}' WHERE plan_id='demo01_plan'`,
          )
          .run(),
      /immutable/,
    );
    assert.deepEqual(service.inputs.getPlan("demo01_plan", owner), before);
    assert.throws(
      () =>
        second!
          .prepare(
            `UPDATE tasks SET agent_identity='other' WHERE task_id='demo01_task'`,
          )
          .run(),
      /immutable/,
    );
  } finally {
    second?.close();
    await service.app.close();
    f.cleanup();
  }
});

test("Database mode lock prevents mock records being promoted into real mode", async () => {
  const f = setup();
  const service = await buildApp(f.config);
  await service.app.close();
  try {
    const real = structuredClone(f.config);
    real.mode = "real";
    delete real.mockReadModelPath;
    for (const session of real.sessions)
      session.canonicalIdentity = "x509::" + session.identityAlias;
    await assert.rejects(buildApp(real), /Database mode differs/);
    const db = openStorage(f.config.databasePath);
    try {
      assert.throws(() => bindStorageMode(db, "real"), /Database mode differs/);
    } finally {
      db.close();
    }
  } finally {
    f.cleanup();
  }
});
