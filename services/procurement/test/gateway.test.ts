import { gateway as protocol } from "@hyperledger/fabric-protos";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createLedgerBoundary } from "../src/ledger.js";
import { openStorage } from "../src/storage.js";
import { OperationRepository, fingerprint } from "../src/operations.js";
import { gatewayFixture } from "./gateway-fixture.js";
import { buildApp } from "../src/app.js";

test("SDK TLS queries verify both signers, restrict methods, and probe a live business chaincode", async (t) => {
  const f = await gatewayFixture(t);
  const ledger = createLedgerBoundary(f.config);
  t.after(() => {
    ledger.close();
    f.cleanup();
  });
  const supervisor = { ...f.sessions[0]!, role: "supervisor" as const };
  const agent = { ...f.sessions[1]!, role: "agent" as const };
  assert.equal((await ledger.probe()).status, "UP");
  assert.deepEqual(
    await ledger.supervisor.evaluate(supervisor, "QueryGrant", {
      grantId: "g",
    }),
    f.state.result,
  );
  assert.deepEqual(
    await ledger.agent.evaluate(agent, "QueryGrant", { grantId: "g" }),
    f.state.result,
  );
  await assert.rejects(
    ledger.agent.evaluate(
      { ...agent, canonicalIdentity: supervisor.canonicalIdentity },
      "QueryGrant",
      {},
    ),
    { code: "IDENTITY_MISMATCH" },
  );
  await assert.rejects(
    ledger.supervisor.evaluate(supervisor, "QueryExecution", {}),
    { code: "FORBIDDEN" },
  );
  f.state.fail = "evaluate";
  f.state.error = "CP_ERROR:NOT_FOUND:private object";
  await assert.rejects(ledger.agent.evaluate(agent, "QueryGrant", {}), {
    code: "NOT_FOUND",
    message: "Ledger rejected the request.",
  });
  assert.equal((await ledger.probe()).status, "DOWN");
  f.state.fail = "";
  f.state.whoRole = "supplier";
  assert.equal((await ledger.probe()).status, "DOWN");
  f.state.whoRole = "";
  assert.equal((await ledger.probe()).status, "UP");
  f.state.badJson = true;
  await assert.rejects(ledger.agent.evaluate(agent, "QueryGrant", {}), {
    code: "DEPENDENCY_UNAVAILABLE",
  });
  ledger.close();
  await assert.rejects(ledger.agent.evaluate(agent, "QueryGrant", {}), {
    code: "DEPENDENCY_UNAVAILABLE",
  });
});

test("SDK submission persists txId before broadcast and distinguishes VALID INVALID UNKNOWN without resubmit", async (t) => {
  const f = await gatewayFixture(t);
  const ledger = createLedgerBoundary(f.config);
  const db = openStorage(f.config.databasePath);
  const operations = new OperationRepository(db);
  t.after(() => {
    ledger.close();
    db.close();
    f.cleanup();
  });
  const principal = { ...f.sessions[0]!, role: "supervisor" as const };
  let round = 0;
  async function submit() {
    const operation = operations.begin({
      ownerIdentity: principal.canonicalIdentity,
      action: "CreateGrant",
      businessKey: "g_" + ++round,
      parameterHash: fingerprint({ round }),
    }).operation;
    f.state.onSubmit = (txId) =>
      assert.equal(
        operations.getOwned(operation.operationId, principal.canonicalIdentity)
          .txId,
        txId,
      );
    return ledger.supervisor.submit(
      principal,
      "CreateGrant",
      { grantId: "g" },
      {
        beforeBroadcast(txId) {
          operations.attachTransaction(
            operation.operationId,
            principal.canonicalIdentity,
            txId,
          );
        },
      },
    );
  }
  assert.equal((await submit()).status, "VALID");
  f.state.code = 11;
  const invalid = await submit();
  assert.equal(invalid.status, "INVALID");
  assert.ok(
    invalid.status === "INVALID" &&
      invalid.validationCode === "MVCC_READ_CONFLICT",
  );
  f.state.code = 0;
  f.state.fail = "submit";
  const lost = await submit();
  assert.equal(lost.status, "UNKNOWN");
  assert.equal(f.state.submits.length, 3);
  f.state.fail = "";
  assert.deepEqual(await ledger.supervisor.checkCommit(principal, lost.txId!), {
    status: "VALID",
    txId: lost.txId,
    validationCode: "VALID",
  });
  assert.equal(f.state.submits.length, 3);
  f.state.block = "commit";
  const timedOut = await submit();
  assert.equal(timedOut.status, "UNKNOWN");
  f.state.block = "";
  f.state.fail = "endorse";
  f.state.error = "CP_ERROR:BUDGET_EXCEEDED:private detail";
  await assert.rejects(submit(), { code: "BUDGET_EXCEEDED" });
  assert.equal(f.state.submits.length, 4);
  f.state.fail = "";
  await assert.rejects(
    ledger.supervisor.submit(
      principal,
      "CreateGrant",
      {},
      {
        beforeBroadcast() {
          throw new Error("disk failure");
        },
      },
    ),
    /disk failure/,
  );
  assert.equal(f.state.submits.length, 4);
  await assert.rejects(ledger.supervisor.checkCommit(principal, "bad"), {
    code: "INVALID_ARGUMENT",
  });
});

test("HTTP health checks the configured Gateway and returns DOWN on subsequent peer failure", async (t) => {
  const f = await gatewayFixture(t);
  const { app } = await buildApp(f.config);
  t.after(async () => {
    await app.close();
    f.cleanup();
  });
  assert.equal((await app.inject({ url: "/health" })).statusCode, 200);
  f.state.fail = "evaluate";
  const response = await app.inject({ url: "/health" });
  assert.equal(response.statusCode, 503);
  assert.equal(response.json().data.dependencies.fabric.status, "DOWN");
  assert.ok(!response.body.includes("private-query-failure"));
});

test("AC-08 rebroadcasts identical signed bytes and rejects wrong signer, ID and damaged envelope", async (t) => {
  const f = await gatewayFixture(t);
  let ledger = createLedgerBoundary(f.config);
  t.after(() => {
    ledger.close();
    f.cleanup();
  });
  const principal = { ...f.sessions[0]!, role: "supervisor" as const };
  const agent = { ...f.sessions[1]!, role: "agent" as const };
  let bytes: Uint8Array | undefined;
  f.state.requireAccepted = true;
  f.state.fail = "before-submit";
  const first = await ledger.supervisor.submit(
    principal,
    "CreateGrant",
    { grantId: "ac08" },
    {
      beforeBroadcast(_txId, prepared) {
        bytes = prepared;
      },
    },
  );
  assert.equal(first.status, "UNKNOWN");
  assert.ok(bytes);
  ledger.close();
  ledger = createLedgerBoundary(f.config);
  await assert.rejects(ledger.agent.resume!(agent, first.txId!, bytes), {
    code: "IDENTITY_MISMATCH",
  });
  await assert.rejects(
    ledger.supervisor.resume!(principal, "a".repeat(64), bytes),
    { code: "IDENTITY_MISMATCH" },
  );
  const damaged = protocol.PreparedTransaction.deserializeBinary(bytes);
  damaged.getEnvelope()!.setSignature(new Uint8Array(64));
  await assert.rejects(
    ledger.supervisor.resume!(
      principal,
      first.txId!,
      damaged.serializeBinary(),
    ),
    { code: "INVALID_STATE" },
  );
  const calls = f.state.calls.length;
  f.state.fail = "";
  const restored = await ledger.supervisor.resume!(
    principal,
    first.txId!,
    bytes,
  );
  assert.equal(restored.status, "VALID");
  assert.deepEqual(f.state.submits, [first.txId, first.txId]);
  assert.deepEqual(f.state.envelopes[0], f.state.envelopes[1]);
  assert.equal(f.state.calls.length, calls); // No proposal or new endorsement.
  assert.equal(
    (await ledger.supervisor.checkCommit(principal, first.txId!)).status,
    "VALID",
  );
});
