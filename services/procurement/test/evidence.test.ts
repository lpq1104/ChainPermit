import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { authorized } from "./procurement-fixture.js";
import { openStorage } from "../src/storage.js";
import { MAX_EVIDENCE_BYTES } from "../src/domain/evidence.js";

async function ordered(t: TestContext) {
  const f = await authorized(t);
  const consumed = await f.consume();
  assert.equal(consumed.statusCode, 200);
  const orderId = consumed.json().data.order.orderId as string;
  const bytes = Buffer.from([0, 255, 128, 13, 10, 65, 0]);
  const input = {
    evidenceId: "proof_01",
    kind: "EXECUTION_LOG",
    contentBase64: bytes.toString("base64"),
  };
  const upload = (
    payload: Record<string, unknown> = input,
    role = 0,
    order = orderId,
  ) => f.post(`/api/v1/orders/${order}/evidence`, payload, role);
  const download = (id = input.evidenceId, role = 0) =>
    f.service().app.inject({
      url: `/api/v1/evidence/${id}/content`,
      headers: f.headers(role),
    });
  return { ...f, orderId, bytes, input, upload, download };
}

test("evidence preserves original binary bytes, server digest, scoped downloads and concurrent idempotency", async (t) => {
  const f = await ordered(t);
  const count = f.state.submits.length;
  const results = await Promise.all([f.upload(), f.upload()]);
  for (const result of results)
    assert.ok([200, 202].includes(result.statusCode), result.body);
  assert.equal((await f.upload()).statusCode, 200);
  assert.equal(f.state.submits.length, count + 1);
  const sha256 = createHash("sha256").update(f.bytes).digest("hex");
  for (const role of [0, 1]) {
    const result = await f.download(f.input.evidenceId, role);
    assert.equal(result.statusCode, 200, result.body);
    assert.deepEqual(result.json().data, {
      evidenceId: f.input.evidenceId,
      contentBase64: f.input.contentBase64,
      sha256,
    });
    assert.deepEqual(
      Buffer.from(result.json().data.contentBase64, "base64"),
      f.bytes,
    );
  }
  for (const kind of ["QUOTE_SNAPSHOT", "AGENT_TRACE"]) {
    const evidenceId = "empty_" + kind;
    assert.equal(
      (await f.upload({ evidenceId, kind, contentBase64: "" })).statusCode,
      200,
    );
    assert.equal((await f.download(evidenceId)).json().data.contentBase64, "");
  }
});

test("evidence strictly rejects malformed Base64, untrusted digest, unknown fields and unauthorized uploads", async (t) => {
  const f = await ordered(t);
  const count = f.state.submits.length;
  for (const contentBase64 of [
    "a",
    "AA",
    "AB==",
    "AA=A",
    "A===",
    "YQ",
    "YQ==\n",
    "YQ-_",
    "YQ==extra",
    "@@@@",
  ]) {
    const response = await f.upload({ ...f.input, contentBase64 });
    assert.equal(response.statusCode, 400, contentBase64 + response.body);
  }
  for (const payload of [
    { ...f.input, sha256: "a".repeat(64) },
    { ...f.input, path: "../proof" },
    { ...f.input, kind: "other" },
    { evidenceId: "missing", kind: "AGENT_TRACE" },
  ])
    assert.equal((await f.upload(payload)).statusCode, 400);
  assert.equal((await f.upload(f.input, 1)).statusCode, 403);
  assert.equal(
    (
      await f.service().app.inject({
        method: "POST",
        url: `/api/v1/orders/${f.orderId}/evidence`,
        payload: f.input,
      })
    ).statusCode,
    401,
  );
  const db = openStorage(f.config.databasePath);
  try {
    assert.equal(
      db.prepare("SELECT count(*) n FROM evidence_files").get()!.n,
      0,
    );
  } finally {
    db.close();
  }
  assert.equal(f.state.submits.length, count);
});

test("evidence enforces decoded 5 MiB and HTTP 8 MiB limits including padding boundaries", async (t) => {
  const f = await ordered(t);
  const bytes = Buffer.alloc(MAX_EVIDENCE_BYTES, 255);
  const result = await f.upload({
    ...f.input,
    contentBase64: bytes.toString("base64"),
  });
  assert.equal(result.statusCode, 200, result.body);
  const downloaded = await f.download();
  assert.equal(downloaded.statusCode, 200);
  assert.deepEqual(
    Buffer.from(downloaded.json().data.contentBase64, "base64"),
    bytes,
  );
  assert.equal(
    (
      await f.upload({
        ...f.input,
        evidenceId: "oversized",
        contentBase64: Buffer.alloc(MAX_EVIDENCE_BYTES + 1).toString("base64"),
      })
    ).statusCode,
    413,
  );
  assert.equal(
    (await f.upload({ ...f.input, contentBase64: "A".repeat(8 * 1024 * 1024) }))
      .statusCode,
    413,
  );
});

test("evidence ID conflicts preserve original bytes and inaccessible resources remain hidden", async (t) => {
  const f = await ordered(t);
  assert.equal((await f.upload()).statusCode, 200);
  const count = f.state.submits.length;
  assert.equal(
    (await f.upload({ ...f.input, contentBase64: "YQ==" })).statusCode,
    409,
  );
  assert.equal(
    (await f.upload({ ...f.input, kind: "AGENT_TRACE" })).statusCode,
    409,
  );
  assert.equal(
    (
      await f.upload(
        { ...f.input, evidenceId: "missing_order" },
        0,
        "unknown_order",
      )
    ).statusCode,
    404,
  );
  assert.equal((await f.download("missing")).statusCode, 404);
  const query = f.state.query!;
  f.state.query = (method, input, identity) => {
    if (method === "QueryEvidence")
      throw new Error("CP_ERROR:FORBIDDEN:foreign evidence");
    return query(method, input, identity);
  };
  assert.equal((await f.download()).statusCode, 404);
  f.state.query = query;
  assert.equal(
    (await f.download()).json().data.contentBase64,
    f.input.contentBase64,
  );
  assert.equal(f.state.submits.length, count);
});

test("evidence bytes precede broadcast and UNKNOWN registration recovers after restart without resubmitting", async (t) => {
  const f = await ordered(t);
  const submit = f.state.onSubmit!;
  f.state.onSubmit = (txId) => {
    const db = openStorage(f.config.databasePath);
    try {
      const file = db
        .prepare("SELECT content FROM evidence_files WHERE evidence_id = ?")
        .get(f.input.evidenceId)!;
      assert.deepEqual(Buffer.from(file.content as Uint8Array), f.bytes);
      const op = db
        .prepare("SELECT input_json FROM operations WHERE tx_id = ?")
        .get(txId)!;
      assert.deepEqual(Object.keys(JSON.parse(String(op.input_json))).sort(), [
        "evidenceId",
        "kind",
        "orderId",
        "sha256",
      ]);
    } finally {
      db.close();
    }
    submit(txId);
  };
  f.state.fail = "submit";
  const pending = await f.upload();
  assert.equal(pending.statusCode, 202, pending.body);
  const id = pending.json().recovery.operationId as string;
  const count = f.state.submits.length;
  f.state.fail = "commit";
  assert.equal((await f.upload()).statusCode, 202);
  assert.equal(
    (await f.upload({ ...f.input, contentBase64: "Yg==" })).statusCode,
    409,
  );
  f.state.fail = "commit";
  await f.restart();
  f.state.fail = "";
  await f.service().recovery.tick();
  const record = f
    .service()
    .operations.recoveryRecord(id, f.sessions[0]!.canonicalIdentity);
  assert.equal(record.operation.status, "VALID");
  assert.equal(record.syncPending, false);
  assert.equal(f.state.submits.length, count);
  assert.equal(
    (await f.download()).json().data.contentBase64,
    f.input.contentBase64,
  );
});

test("evidence retains bytes on pre-submit failure and restricts INVALID retries to allowed conflicts", async (t) => {
  const f = await ordered(t);
  f.state.fail = "endorse";
  const failed = await f.upload();
  assert.equal(failed.statusCode, 503, failed.body);
  const db = openStorage(f.config.databasePath);
  try {
    assert.deepEqual(
      Buffer.from(
        db.prepare("SELECT content FROM evidence_files").get()!
          .content as Uint8Array,
      ),
      f.bytes,
    );
  } finally {
    db.close();
  }
  f.state.fail = "";
  f.state.code = 11;
  assert.equal((await f.upload()).statusCode, 409);
  const count = f.state.submits.length;
  await f.service().recovery.tick();
  assert.equal(f.state.submits.length, count);
  f.state.code = 0;
  assert.equal((await f.upload()).statusCode, 200);
  f.state.code = 10;
  const policy = { ...f.input, evidenceId: "policy_failure" };
  assert.equal((await f.upload(policy)).statusCode, 409);
  const afterPolicy = f.state.submits.length;
  f.state.code = 0;
  assert.equal((await f.upload(policy)).statusCode, 409);
  assert.equal(f.state.submits.length, afterPolicy);
});

test("evidence rejects local corruption and inconsistent ledger metadata; missing local bytes return 404", async (t) => {
  const f = await ordered(t);
  assert.equal((await f.upload()).statusCode, 200);
  const db = openStorage(f.config.databasePath);
  try {
    assert.throws(
      () =>
        db
          .prepare("UPDATE evidence_files SET content = ?")
          .run(Buffer.from("bad")),
      /immutable/,
    );
    db.exec("DROP TRIGGER evidence_files_immutable");
    db.prepare("UPDATE evidence_files SET content = ?").run(Buffer.from("bad"));
    assert.equal((await f.download()).statusCode, 503);
    assert.equal((await f.upload()).statusCode, 503);
    db.prepare("UPDATE evidence_files SET content = ?").run(f.bytes);
    const query = f.state.query!;
    f.state.query = (method, input, identity) => {
      const result = query(method, input, identity);
      return method === "QueryEvidence"
        ? { ...(result as object), sha256: "0".repeat(64) }
        : result;
    };
    assert.equal((await f.download()).statusCode, 503);
    f.state.query = query;
    db.exec("DELETE FROM evidence_files");
    assert.equal((await f.download()).statusCode, 404);
  } finally {
    db.close();
  }
});
