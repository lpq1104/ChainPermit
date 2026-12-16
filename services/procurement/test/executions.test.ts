import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./procurement-fixture.js";

async function authorized(t: TestContext) {
  const f = await setup(t);
  assert.equal((await f.create()).statusCode, 200);
  const plan = {
    planId: "execute_plan",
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
  assert.equal(
    (
      await post("/api/v1/approvals", {
        approvalId: "execute_approval",
        planId: plan.planId,
      })
    ).statusCode,
    200,
  );
  const issued = await post("/api/v1/approvals/execute_approval/permit", {});
  assert.equal(issued.statusCode, 200);
  const input = {
    requestId: "execute_request",
    permitId: issued.json().data.permitId as string,
    planSnapshot: plan.planSnapshot,
    planHash: plan.planHash,
    supplierId: plan.planSnapshot.supplierId,
    amount: plan.planSnapshot.amount,
    action: "CREATE_ORDER",
  };
  const consume = (payload = input, role = 1) =>
    post("/api/v1/executions", payload, role);
  return { ...f, input, consume, post };
}

test("HTTP consumption is scoped, idempotent and queryable; changed payload conflicts and revocation preserves replay", async (t) => {
  const f = await authorized(t);
  assert.equal((await f.consume(f.input, 0)).statusCode, 403);
  const count = f.state.submits.length;
  const results = await Promise.all([f.consume(), f.consume()]);
  assert.ok(results.every((r) => r.statusCode === 200 || r.statusCode === 202));
  const replay = await f.consume();
  assert.equal(replay.statusCode, 200);
  assert.equal(replay.json().replayed, true);
  const { execution, order, grant } = replay.json().data;
  assert.equal(grant.budgetUsed, 190000);
  assert.equal(f.state.submits.length, count + 1);
  for (const change of [
    { amount: 1 },
    { supplierId: "other" },
    { planHash: "0".repeat(64) },
  ]) {
    const conflict = await f.consume({ ...f.input, ...change });
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.json().error.code, "IDEMPOTENCY_CONFLICT");
  }
  for (const [url, role] of [
    ["/api/v1/executions/by-request/execute_request", 1],
    ["/api/v1/executions/" + execution.executionId, 0],
    ["/api/v1/orders/" + order.orderId, 0],
  ] as const) {
    assert.equal(
      (await f.service().app.inject({ url, headers: f.headers(role) }))
        .statusCode,
      200,
    );
  }
  assert.equal(
    (await f.consume({ ...f.input, requestId: "another_request" })).json().error
      .code,
    "PERMIT_CONSUMED",
  );
  assert.equal(
    (await f.post(`/api/v1/grants/${f.input.planSnapshot.grantId}/revoke`, {}))
      .statusCode,
    200,
  );
  const after = await f.consume();
  assert.equal(after.statusCode, 200);
  assert.equal(after.json().data.order.orderId, order.orderId);
  assert.equal(after.json().data.grant.budgetUsed, 190000);
});

test("UNKNOWN consumption retains original request through 404 and restart, without a second broadcast", async (t) => {
  const f = await authorized(t);
  const count = f.state.submits.length;
  f.state.fail = "submit";
  const pending = await f.consume();
  assert.equal(pending.statusCode, 202);
  assert.equal(pending.json().recovery.requestId, f.input.requestId);
  const original = f.state.query!;
  f.state.query = (method, input, identity) => {
    if (method === "QueryExecution")
      throw new Error("CP_ERROR:NOT_FOUND:peer lag");
    return original(method, input, identity);
  };
  f.state.fail = "commit";
  assert.equal(
    (
      await f.service().app.inject({
        url: "/api/v1/executions/by-request/" + f.input.requestId,
        headers: f.headers(1),
      })
    ).statusCode,
    404,
  );
  assert.equal((await f.consume()).statusCode, 202);
  assert.equal(f.state.submits.length, count + 1);
  await f.restart();
  f.state.fail = "";
  f.state.query = original;
  const recovered = await f.consume();
  assert.equal(recovered.statusCode, 200);
  assert.equal(recovered.json().data.grant.budgetUsed, 190000);
  assert.equal(f.state.submits.length, count + 1);
  f.state.query = (method, input, identity) => {
    const pair = original(method, input, identity) as {
      execution: object;
      order: object;
    };
    return method === "QueryExecution"
      ? { ...pair, execution: { ...pair.execution, consumeTxId: "different" } }
      : pair;
  };
  assert.equal(
    (
      await f.service().app.inject({
        url: "/api/v1/executions/by-request/" + f.input.requestId,
        headers: f.headers(1),
      })
    ).statusCode,
    503,
  );
  f.state.query = (method, input, identity) => {
    if (method === "QueryOrder")
      throw new Error("CP_ERROR:FORBIDDEN:private order");
    return original(method, input, identity);
  };
  assert.equal(
    (
      await f.service().app.inject({
        url: "/api/v1/orders/" + recovered.json().data.order.orderId,
        headers: f.headers(0),
      })
    ).statusCode,
    404,
  );
});
