import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../src/app.js";
import { createLedgerBoundary } from "../src/ledger.js";
import { fingerprint } from "../src/operations.js";
import { fixture } from "./helpers.js";

test("mock health is explicit; credentials and raw internal errors are never returned", async () => {
  const f = fixture();
  const { app } = await buildApp(f.config);
  try {
    const health = await app.inject({ url: "/health" });
    assert.equal(health.statusCode, 200);
    assert.equal(health.json().meta.mode, "mock");
    assert.equal(health.json().data.dependencies.database.status, "UP");
    assert.equal(
      health.json().data.dependencies.fabric.status,
      "NOT_CONFIGURED",
    );
    assert.equal(health.headers["cache-control"], "no-store");
    const getBody = await app.inject({
      method: "GET",
      url: "/health",
      payload: "{}",
      headers: { "content-type": "application/json" },
    });
    assert.equal(getBody.statusCode, 400);

    for (const session of f.sessions)
      assert.ok(!health.body.includes(session.token));
    assert.equal(
      (await app.inject({ url: "/health?role=supervisor" })).statusCode,
      400,
    );
  } finally {
    await app.close();
    f.cleanup();
  }
});

test("supervisor and agent roles cannot cross write/signing boundaries or self-report identity", async () => {
  const f = fixture();
  const { app } = await buildApp(f.config);
  try {
    const calls = [
      {
        method: "POST" as const,
        url: "/api/v1/grants",
        headers: f.authorization(1),
      },
      {
        method: "POST" as const,
        url: "/api/v1/approvals",
        headers: f.authorization(1),
      },
      {
        method: "POST" as const,
        url: "/api/v1/approvals/a/permit",
        headers: f.authorization(1),
      },
      {
        method: "POST" as const,
        url: "/api/v1/executions",
        headers: f.authorization(0),
      },
    ];
    for (const call of calls)
      assert.equal((await app.inject(call)).statusCode, 403);
    assert.equal(
      (await app.inject({ url: "/api/v1/tasks/t" })).statusCode,
      401,
    );
    assert.equal(
      (
        await app.inject({
          url: "/api/v1/tasks/t",
          headers: { authorization: "Bearer invalid" },
        })
      ).statusCode,
      401,
    );
    assert.equal(
      (
        await app.inject({
          url: "/api/v1/tasks/t",
          headers: { ...f.authorization(1), "x-role": "supervisor" },
        })
      ).statusCode,
      400,
    );
    const ledger = createLedgerBoundary(f.config);
    assert.equal(ledger.supervisor.role, "supervisor");
    assert.equal(ledger.agent.role, "agent");
    const { token: _token, ...principal } = f.config.sessions[1]!;
    await assert.rejects(
      ledger.agent.submit(
        { ...principal, role: "agent" },
        "ConsumePermitAndCreateOrder",
        {},
        {
          beforeBroadcast() {
            throw new Error("Must not broadcast in mock mode.");
          },
        },
      ),
      /not connected/,
    );
    const stub = await app.inject({
      method: "POST",
      url: "/api/v1/grants",
      headers: f.authorization(0),
      payload: {},
    });
    assert.equal(stub.statusCode, 503);
    assert.equal(stub.json().error.code, "DEPENDENCY_UNAVAILABLE");
    assert.ok(!stub.body.includes('"VALID"'));
    assert.equal(stub.json().transaction, undefined);
  } finally {
    await app.close();
    f.cleanup();
  }
});

test("persistent operations remain private after restart and token rotation", async () => {
  const f = fixture();
  let service = await buildApp(f.config);
  try {
    const op = service.operations.begin({
      ownerIdentity: "mock:agent",
      action: "ConsumePermitAndCreateOrder",
      businessKey: "request_1",
      parameterHash: fingerprint({ permitId: "p" }),
      requestId: "request_1",
    }).operation;
    service.operations.attachTransaction(op.operationId, "mock:agent", "tx_1");
    await service.app.close();
    const config = structuredClone(f.config);
    const rotated = "a".repeat(64);
    config.sessions[1]!.token = rotated;
    service = await buildApp(config);
    const url = "/api/v1/operations/" + op.operationId;
    assert.equal(
      (await service.app.inject({ url, headers: f.authorization(1) }))
        .statusCode,
      401,
    );
    assert.equal(
      (await service.app.inject({ url, headers: f.authorization(0) }))
        .statusCode,
      404,
    );
    assert.equal(
      (await service.app.inject({ url, headers: f.authorization(2) }))
        .statusCode,
      404,
    );
    const recovered = await service.app.inject({
      url,
      headers: { authorization: "Bearer " + rotated },
    });
    assert.equal(recovered.statusCode, 200);
    assert.equal(recovered.json().data.status, "UNKNOWN");
    assert.equal(recovered.json().data.txId, "tx_1");
    assert.equal(recovered.json().transaction, undefined);
    assert.equal(
      (
        await service.app.inject({
          method: "POST",
          url,
          headers: f.authorization(0),
          payload: { status: "VALID" },
        })
      ).statusCode,
      404,
    );
  } finally {
    await service.app.close();
    f.cleanup();
  }
});

test("CORS preflight, malformed IDs/JSON and oversized bodies use contract responses", async () => {
  const f = fixture();
  const { app } = await buildApp(f.config);
  try {
    const preflight = await app.inject({
      method: "OPTIONS",
      url: "/api/v1/tasks",
      headers: {
        origin: "http://localhost:5173",
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization,content-type",
      },
    });
    assert.equal(preflight.statusCode, 204);
    assert.equal(
      preflight.headers["access-control-allow-origin"],
      "http://localhost:5173",
    );
    const blocked = await app.inject({
      url: "/health",
      headers: { origin: "http://other.invalid" },
    });
    assert.equal(blocked.headers["access-control-allow-origin"], undefined);
    assert.equal(
      (
        await app.inject({
          url: "/api/v1/tasks/bad%20id",
          headers: f.authorization(0),
        })
      ).statusCode,
      400,
    );
    const malformed = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: { ...f.authorization(0), "content-type": "application/json" },
      payload: "{broken",
    });
    assert.equal(malformed.statusCode, 400);
    assert.equal(malformed.json().error.code, "INVALID_ARGUMENT");
    const oversized = await app.inject({
      method: "POST",
      url: "/api/v1/tasks",
      headers: f.authorization(0),
      payload: { value: "x".repeat(1024 * 1024) },
    });
    assert.equal(oversized.statusCode, 413);
    assert.equal(oversized.json().error.code, "PAYLOAD_TOO_LARGE");
    assert.equal(oversized.json().meta.mode, "mock");
  } finally {
    await app.close();
    f.cleanup();
  }
});

test("real mode without a Gateway never reports readiness or accepts a write", async () => {
  const f = fixture();
  const config = structuredClone(f.config);
  config.mode = "real";
  for (const session of config.sessions)
    session.canonicalIdentity = "x509::" + session.identityAlias;
  const { app } = await buildApp(config);
  try {
    const health = await app.inject({ url: "/health" });
    assert.equal(health.statusCode, 503);
    assert.equal(health.json().data.mode, "real");
    assert.equal(
      health.json().data.dependencies.fabric.status,
      "NOT_CONFIGURED",
    );
    assert.equal(health.json().meta, undefined);
    const write = await app.inject({
      method: "POST",
      url: "/api/v1/grants",
      headers: f.authorization(0),
      payload: {},
    });
    assert.equal(write.statusCode, 503);
    assert.equal(write.json().transaction, undefined);
  } finally {
    await app.close();
    f.cleanup();
  }
});
