import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { authorized } from "../dist/test/procurement-fixture.js";

test("independent HTTP examples cover roles, conflicts, dependency failure and three commit outcomes", async (t) => {
  const f = await authorized(t);
  const cases = [];
  async function sample(name, role, method, path, body, status) {
    const response = await f.service().app.inject({
      method,
      url: path,
      ...(role ? { headers: f.headers(role === "agent" ? 1 : 0) } : {}),
      ...(body === undefined ? {} : { payload: body }),
    });
    assert.equal(response.statusCode, status, name + response.body);
    cases.push({
      name,
      request: {
        role: role ?? "unauthenticated",
        method,
        path,
        ...(body === undefined ? {} : { body }),
      },
      response: { status, body: response.json() },
    });
  }
  await sample(
    "success",
    "supervisor",
    "GET",
    "/api/v1/tasks/" + f.shared.task.taskId,
    undefined,
    200,
  );
  await sample(
    "invalid_fields",
    "supervisor",
    "POST",
    "/api/v1/tasks",
    {},
    400,
  );
  await sample(
    "unauthenticated",
    null,
    "GET",
    "/api/v1/tasks/" + f.shared.task.taskId,
    undefined,
    401,
  );
  await sample(
    "forbidden",
    "agent",
    "POST",
    "/api/v1/tasks",
    f.shared.task,
    403,
  );
  await sample(
    "same_input_replay",
    "supervisor",
    "POST",
    "/api/v1/tasks",
    f.shared.task,
    200,
  );
  await sample(
    "conflicting_input",
    "supervisor",
    "POST",
    "/api/v1/tasks",
    { ...f.shared.task, quantity: 11 },
    409,
  );
  const consumed = await f.consume();
  assert.equal(consumed.statusCode, 200);
  const path =
    "/api/v1/orders/" + consumed.json().data.order.orderId + "/evidence";
  const input = {
    evidenceId: "example_dependency",
    kind: "EXECUTION_LOG",
    contentBase64: "YQ==",
  };
  f.state.fail = "endorse";
  await sample(
    "dependency_unavailable",
    "supervisor",
    "POST",
    path,
    input,
    503,
  );
  f.state.fail = "";
  await sample("commit_valid", "supervisor", "POST", path, input, 200);
  f.state.code = 10;
  await sample(
    "commit_invalid",
    "supervisor",
    "POST",
    path,
    { ...input, evidenceId: "example_invalid" },
    409,
  );
  f.state.code = 0;
  f.state.fail = "submit";
  await sample(
    "commit_unknown",
    "supervisor",
    "POST",
    path,
    { ...input, evidenceId: "example_unknown" },
    202,
  );
  assert.equal(
    cases.find((c) => c.name === "same_input_replay").response.body.replayed,
    true,
  );
  for (const [name, status] of [
    ["commit_valid", "VALID"],
    ["commit_invalid", "INVALID"],
    ["commit_unknown", "UNKNOWN"],
  ])
    assert.equal(
      cases.find((c) => c.name === name).response.body.transaction.status,
      status,
    );
  const result = {
    schemaVersion: 1,
    provenance: "SIMULATED_GATEWAY_EXAMPLES",
    formal: false,
    description:
      "Captured from the procurement HTTP application with temporary certificates and a TLS/protobuf test peer. No real Fabric blocks. role names replace Authorization headers; never use example txIds as ledger evidence.",
    cases,
  };
  const output = JSON.stringify(result, null, 2) + "\n";
  for (const session of f.sessions) assert.ok(!output.includes(session.token));
  if (process.env.WRITE_PROCUREMENT_EXAMPLES === "1") {
    mkdirSync(new URL("../examples/", import.meta.url), { recursive: true });
    writeFileSync(new URL("../examples/http.json", import.meta.url), output);
  } else {
    const delivered = JSON.parse(
      readFileSync(new URL("../examples/http.json", import.meta.url), "utf8"),
    );
    assert.equal(delivered.formal, false);
    assert.deepEqual(
      delivered.cases.map((c) => [c.name, c.response.status]),
      cases.map((c) => [c.name, c.response.status]),
    );
  }
});
