// 可选的跨模块验收。只使用 3 号的内存账本，不启动 Fabric 或修改业务状态。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { AuditReader } from "../src/reader.ts";
import { AuditError } from "../src/contract.ts";
import { translateGatewayError } from "../src/orga.ts";

const require = createRequire(import.meta.url);
const root = resolve(process.argv[2] ?? "../..");
const { Ledger, grant } = require(resolve(root, "chaincode/test/ledger.cjs"));
const ledger = new Ledger();
const { orderId } = await ledger.consumed();
const raw = readFileSync(new URL("../fixtures/original/quote.json", import.meta.url));
const entry = {
  orderId, evidenceId: "audit_auth_quote", kind: "QUOTE_SNAPSHOT",
  sha256: createHash("sha256").update(raw).digest("hex"),
};
await assert.rejects(ledger.call("RegisterEvidence", entry, "auditor"), /CP_ERROR:FORBIDDEN:/);
await ledger.call("RegisterEvidence", entry, "supplier");
const calls = new Set<string>();

async function evaluate(method: string, args: object) {
  calls.add(method);
  try {
    return await ledger.call(method, args, "auditor");
  } catch (error) {
    throw translateGatewayError(error);
  }
}

const reader = new AuditReader({
  peerAlias: "authorization-in-memory",
  async evaluate(method, args) {
    // 授权侧暂未导出 4 号的单查入口。仅在本测试以 3 号 ListRecords 组装两种返回。
    if (method === "QueryOrder" || method === "QueryExecutionById") {
      const { items: [order] } = await evaluate("ListRecords", { type: "Order", limit: 1 });
      if (method === "QueryOrder") {
        if (order?.orderId !== args.orderId) throw new AuditError("NOT_FOUND");
        return order;
      }
      const { items: [execution] } = await evaluate("ListRecords", { type: "Execution", limit: 1 });
      if (execution?.executionId !== args.executionId) throw new AuditError("NOT_FOUND");
      return { execution, order };
    }
    return evaluate(method, args);
  },
  close() {},
});

await reader.probe();
const grantCheck = await reader.inspectGrant(grant.grantId);
assert.equal(grantCheck.status, "Active");
assert.ok(grantCheck.historyCount > 0);
const data = await reader.audit(orderId);
assert.equal(data.order.status, "PendingSupplier");
assert.equal(data.order.amount, 190000);
assert.equal(data.grant?.budgetUsed, 190000);
assert.equal(data.permit?.status, "Consumed");
assert.ok(data.execution && data.approval);
assert.deepEqual(data.missing, ["history:Execution", "history:Order"]);
const list = await reader.list(orderId);
assert.equal(list.items[0]?.result, "REGISTERED");
assert.equal((await reader.verify(orderId, entry.evidenceId, raw)).result, "MATCH");
assert.equal((await reader.verify(orderId, entry.evidenceId, Buffer.concat([raw, Buffer.from("\n")]))).result, "MISMATCH");
assert.equal((await reader.verify(orderId, entry.evidenceId)).reason, "CONTENT_NOT_PROVIDED");
assert.equal((await reader.verify(orderId, "not_registered", raw)).reason, "EVIDENCE_NOT_REGISTERED");
assert.equal(calls.size, 7);
console.log("AUTHORIZATION_MEMORY_OK", JSON.stringify({
  methods: [...calls].sort(), missing: data.missing, formal: false,
  simulated: ["QueryOrder", "QueryExecutionById"],
}));
