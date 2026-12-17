import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { z } from "zod";
import { id, kinds, sourceSchema, statuses, type AuditError } from "./contract.ts";

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const listing = z.object({
  source: sourceSchema, orderId: id, items: z.array(z.discriminatedUnion("result", [
    z.looseObject({
      result: z.literal("REGISTERED"), kind: z.enum(kinds), evidenceId: id,
      expectedHash: z.string().regex(/^[a-f0-9]{64}$/), createTxId: z.string().min(1), registrantIdentity: z.string().min(1),
    }),
    z.looseObject({ result: z.literal("MISSING"), kind: z.enum(kinds), reason: z.literal("EVIDENCE_NOT_REGISTERED") }),
  ])),
});

async function main() {
  const [orderId, evidenceId, path] = z.tuple([id, id, z.string().min(1)]).parse(process.argv.slice(2));
  const stat = statSync(path);
  assert.ok(stat.isFile() && stat.size <= 5 * 1024 * 1024);
  const original = readFileSync(path);
  const changed = original.length ? Buffer.from(original) : Buffer.alloc(1);
  changed[0] = changed[0]! ^ 1;
  const expectedHash = hash(original);
  const mode = z.enum(["mock", "real"]).parse(process.env.SERVICE_MODE ?? "mock");
  const token = process.env.AUDITOR_TOKEN?.trim();
  assert.ok(token);
  const port = z.coerce.number().int().min(1).max(65535).parse(process.env.PORT ?? 3103);
  const base = "http://127.0.0.1:" + port + "/api/v1/audit";

  async function request(body?: object, error?: AuditError["code"]) {
    const response = await fetch(base + (body ? "/verify-evidence" : "/orders/" + orderId + "/evidence"), {
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      redirect: "error", signal: AbortSignal.timeout(30000),
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
    assert.equal(response.status, error ? statuses[error] : 200);
    const reply = await response.json();
    assert.equal(reply.meta.mode, mode);
    assert.equal(reply.ok, !error);
    if (error) assert.equal(reply.error.code, error);
    return reply.data;
  }

  const list = listing.parse(await request());
  assert.equal(list.orderId, orderId);
  assert.equal(list.source.peerAlias === "mock-orga", mode === "mock");
  const rows = list.items.filter(row => row.result === "REGISTERED" && row.evidenceId === evidenceId);
  const record = rows[0];
  assert.ok(rows.length === 1 && record?.result === "REGISTERED");
  assert.equal(record.expectedHash, expectedHash);
  const ids = { orderId, evidenceId };
  const input = { ...ids, contentBase64: original.toString("base64") };
  const matched = { evidenceId, expectedHash, result: "MATCH", actualHash: expectedHash };
  assert.deepEqual(await request(input), matched);
  assert.deepEqual(await request({ ...ids, contentBase64: changed.toString("base64") }),
    { evidenceId, expectedHash, result: "MISMATCH", actualHash: hash(changed) });
  assert.deepEqual(await request(ids),
    { evidenceId, expectedHash, result: "MISSING", reason: "CONTENT_NOT_PROVIDED" });
  const other = randomUUID();
  assert.deepEqual(await request({ ...input, evidenceId: other }),
    { evidenceId: other, result: "MISSING", reason: "EVIDENCE_NOT_REGISTERED", actualHash: expectedHash });
  await request({ ...ids, contentBase64: "!" }, "INVALID_ARGUMENT");
  await request({ ...input, expectedHash }, "INVALID_ARGUMENT");
  await request({ ...ids, contentBase64: Buffer.alloc(5 * 1024 * 1024 + 1).toString("base64") }, "PAYLOAD_TOO_LARGE");
  assert.deepEqual(await request(input), matched);
  const after = listing.parse(await request());
  assert.equal(after.orderId, orderId);
  assert.equal(after.source.peerAlias, list.source.peerAlias);
  assert.deepEqual(after.items, list.items);
  console.log("EVIDENCE_OK", JSON.stringify({
    mode, ...ids, peer: list.source.peerAlias, createTxId: record.createTxId, expectedHash,
    results: ["MATCH", "MISMATCH", "CONTENT_NOT_PROVIDED", "EVIDENCE_NOT_REGISTERED"],
    errors: [400, 400, 413], retry: "MATCH", unchanged: true,
  }));
}

main().catch(() => {
  console.error("EVIDENCE_FAILED 请检查本机审计服务、模式、会话、订单号、材料编号与原件");
  process.exitCode = 1;
});
