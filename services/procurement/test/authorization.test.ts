import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./procurement-fixture.js";

async function planned(t: TestContext) {
  const f = await setup(t);
  assert.equal((await f.create()).statusCode, 200);
  const plan = {
    planId: "approval_plan",
    planSnapshot: f.shared.planSnapshot,
    planHash: f.shared.expected.planHash,
    rationale: "C meets constraints",
    quoteRefs: [{ quoteId: "quote_C", quoteVersion: "v1" }],
  };
  assert.equal(
    (
      await f.service().app.inject({
        method: "POST",
        url: "/api/v1/plans",
        headers: f.headers(1),
        payload: plan,
      })
    ).statusCode,
    200,
  );
  const approve = (approvalId = "approval_01", role = 0) =>
    f.service().app.inject({
      method: "POST",
      url: "/api/v1/approvals",
      headers: f.headers(role),
      payload: { approvalId, planId: plan.planId },
    });
  const getPlan = () =>
    f.service().app.inject({
      url: "/api/v1/plans/" + plan.planId,
      headers: f.headers(1),
    });
  const issue = () =>
    f.service().app.inject({
      method: "POST",
      url: "/api/v1/approvals/approval_01/permit",
      headers: f.headers(0),
      payload: {},
    });
  return { ...f, plan, approve, getPlan, issue };
}

test("approval is unique per stored Plan; issue is explicit, replay-safe and revocable", async (t) => {
  const f = await planned(t);
  assert.equal((await f.approve("unauthorized", 1)).statusCode, 403);
  const race = await Promise.all([f.approve(), f.approve("approval_02")]);
  assert.deepEqual(race.map((r) => r.statusCode).sort(), [200, 409]);
  assert.equal((await f.getPlan()).json().data.status, "Approved");
  assert.equal((await f.getPlan()).json().data.approvalId, "approval_01");
  assert.equal((await f.approve()).json().replayed, true);
  const count = f.state.submits.length;
  const absent = await f.service().app.inject({
    url: "/api/v1/approvals/approval_01/permit",
    headers: f.headers(1),
  });
  assert.equal(absent.statusCode, 404);
  assert.equal(f.state.submits.length, count);
  const issued = await f.issue();
  assert.equal(issued.statusCode, 200);
  const permitId = issued.json().data.permitId;
  assert.equal((await f.issue()).json().data.permitId, permitId);
  assert.equal((await f.issue()).json().replayed, true);
  assert.equal((await f.getPlan()).json().data.permitId, permitId);
  const revoke = () =>
    f.service().app.inject({
      method: "POST",
      url: `/api/v1/permits/${permitId}/revoke`,
      headers: f.headers(0),
      payload: {},
    });
  assert.equal((await revoke()).json().data.status, "Revoked");
  assert.equal((await revoke()).json().replayed, true);
  assert.equal((await f.getPlan()).json().data.status, "Approved");
  const query = f.state.query!;
  f.state.query = (method, input, identity) => {
    if (method === "QueryPermit")
      throw new Error("CP_ERROR:FORBIDDEN:private object");
    return query(method, input, identity);
  };
  assert.equal(
    (
      await f.service().app.inject({
        url: "/api/v1/permits/" + permitId,
        headers: f.headers(1),
      })
    ).statusCode,
    404,
  );
  f.state.query = query;
  assert.equal(
    (
      await f.service().app.inject({
        url: "/api/v1/approvals/not_owned",
        headers: f.headers(1),
      })
    ).statusCode,
    404,
  );
});

test("UNKNOWN approvals and issuance hide unconfirmed Plan links; GET heals them after restart without resubmit", async (t) => {
  const f = await planned(t);
  f.state.fail = "submit";
  const approval = await f.approve();
  assert.equal(approval.statusCode, 202);
  f.state.fail = "commit";
  const pending = (await f.getPlan()).json().data;
  assert.equal(pending.status, "PendingApproval");
  assert.equal(pending.approvalId, undefined);
  assert.equal(pending.operationId, approval.json().recovery.operationId);
  assert.equal((await f.approve("approval_02")).statusCode, 409);
  const count = f.state.submits.length;
  await f.restart();
  f.state.fail = "";
  assert.equal((await f.getPlan()).json().data.approvalId, "approval_01");
  assert.equal(f.state.submits.length, count);
  f.state.fail = "submit";
  const issue = await f.issue();
  assert.equal(issue.statusCode, 202);
  f.state.fail = "commit";
  const waiting = (await f.getPlan()).json().data;
  assert.equal(waiting.permitId, undefined);
  assert.equal(waiting.operationId, issue.json().recovery.operationId);
  await f.restart();
  f.state.fail = "";
  const after = (await f.getPlan()).json().data;
  assert.ok(after.permitId);
  assert.equal(after.operationId, undefined);
  assert.equal(f.state.submits.length, count + 1);
});

test("INVALID approval cannot promote a Plan or expose a permit", async (t) => {
  const f = await planned(t);
  f.state.code = 11;
  assert.equal((await f.approve()).statusCode, 409);
  const plan = (await f.getPlan()).json().data;
  assert.equal(plan.status, "PendingApproval");
  assert.equal(plan.approvalId, undefined);
  assert.equal((await f.issue()).statusCode, 404);
});

test("VALID approval with a failed local association is healed by GET; inconsistent ledger data is rejected", async (t) => {
  const f = await planned(t);
  const original = f.state.query!;
  f.state.query = (method, input, identity) => {
    if (method === "QueryApproval") throw new Error("temporary read failure");
    return original(method, input, identity);
  };
  const response = await f.approve();
  assert.equal(response.statusCode, 500);
  const operationId = response.json().operationId;
  const operation = await f.service().app.inject({
    url: "/api/v1/operations/" + operationId,
    headers: f.headers(0),
  });
  assert.equal(operation.json().data.status, "VALID");
  const count = f.state.submits.length;
  f.state.query = original;
  await f.restart();
  assert.equal((await f.getPlan()).json().data.status, "Approved");
  assert.equal(f.state.submits.length, count);
  f.state.query = (method, input, identity) => {
    const value = original(method, input, identity);
    return method === "QueryApproval"
      ? { ...(value as object), amount: 1 }
      : value;
  };
  assert.equal((await f.getPlan()).statusCode, 503);
});
