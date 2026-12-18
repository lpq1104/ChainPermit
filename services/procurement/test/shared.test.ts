import { createHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { planDigest } from "../src/domain/inputs.js";
import {
  planHash,
  payloadHash,
  permitId,
  executionId,
  orderId,
} from "../src/generated/chainpermit.js";

test("procurement uses the current shared source and contract digest/ID vectors", () => {
  assert.equal(
    readFileSync("src/generated/chainpermit.ts", "utf8"),
    readFileSync("../../shared/chainpermit.ts", "utf8"),
  );
  const fixture = JSON.parse(
    readFileSync("../../shared/fixtures/procurement-v1.json", "utf8"),
  );
  assert.equal(planDigest, planHash);
  assert.equal(planDigest(fixture.planSnapshot), fixture.expected.planHash);
  const hash = (...values: unknown[]) =>
    createHash("sha256").update(JSON.stringify(values)).digest("hex");
  assert.equal(
    permitId("demo01_approval"),
    "p_" + hash("CP_PERMIT_V1", "demo01_approval"),
  );
  const p = {
    permitId: permitId("demo01_approval"),
    planHash: fixture.expected.planHash,
    supplierId: "supplier_01",
    amount: 190000,
    action: "CREATE_ORDER" as const,
  };
  assert.equal(
    payloadHash(p),
    hash(
      "CP_CONSUME_V1",
      p.permitId,
      p.planHash,
      p.supplierId,
      p.amount,
      p.action,
    ),
  );
  assert.match(
    orderId(executionId("test-identity", "request")),
    /^o_[0-9a-f]{64}$/,
  );
});
