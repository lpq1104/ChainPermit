// 只读回放 4 号的脱敏文件。QueryOrder 和 QueryApproval 来自供应商，其余来自审计员。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { test } from "node:test";
import { AuditError, evidenceSchema, executionSchema } from "../src/contract.ts";
import { verifyEvidence } from "../src/evidence.ts";
import { AuditReader } from "../src/reader.ts";

test("回放 04-consumption 的已确认订单，不补造日志没有的三类历史", async t => {
  const log = readFileSync(new URL("../../../chaincode/results/04-consumption.txt", import.meta.url), "utf8");
  const lines = log.split(/\r?\n/);
  const end = lines.findIndex(s => s.startsWith("PASS recovery, replay, confirmation, evidence "));
  assert.ok(end > 0);
  const orderId = lines[end]!.split(" ").at(-1)!;
  // 脱敏日志用 <alias> 替换了证书身份。仅在测试内按公开映射还原参与编号计算的字段。
  const map = new URL("../../../network/identities/identity-map.json", import.meta.url);
  const { identities }: { identities: { alias: string; canonicalIdentity: string }[] } =
    JSON.parse(readFileSync(map, "utf8"));
  const names = new Map(identities.map(v => ["<" + v.alias + ">", v.canonicalIdentity]));
  function decode(key: string, value: unknown) {
    const fields = ["callerIdentity", "principalId", "agentIdentity", "approverIdentity", "supplierIdentity", "registrantIdentity"];
    return fields.includes(key) && typeof value === "string" ? names.get(value) ?? value : value;
  }
  const reads = lines.slice(0, end).flatMap((s, i) => {
    const match = /^(auditor|supplier) (Query\w+|ListEvidence) (\{.*\})$/.exec(s);
    return match ? [{ role: match[1], method: match[2], args: JSON.parse(match[3]!), response: lines[i + 1]! }] : [];
  }).reverse(); // 同请求多次出现时取确认后的最后一次读数
  function lookup(method: string, args: object) {
    const role = ["QueryOrder", "QueryApproval"].includes(method) ? "supplier" : "auditor";
    return reads.find(r => r.role === role && r.method === method && isDeepStrictEqual(args, r.args));
  }
  const reader = new AuditReader({
    peerAlias: "offline-mixed-log",
    async evaluate(method, args) {
      const row = lookup(method, args);
      if (!row && method === "QueryHistory") throw new AuditError("NOT_FOUND");
      assert.ok(row, method);
      if (method === "QueryExecutionById") {
        const redacted = JSON.parse(row.response).execution;
        assert.ok(names.has(redacted.callerIdentity));
        assert.equal(executionSchema.safeParse(redacted).success, false);
      }
      return JSON.parse(row.response, decode);
    },
    close() {},
  });
  const data = await reader.audit(orderId);
  assert.deepEqual(data.missing, ["history:Grant", "history:Approval", "history:Permit"]);
  assert.equal(data.grant?.status, "Revoked");
  assert.equal(data.approval?.status, "Approved");
  assert.equal(data.permit?.status, "Consumed");
  assert.equal(data.order.status, "Confirmed");
  assert.equal(data.order.amount, 190000);
  assert.ok(data.execution);
  assert.deepEqual(data.history.map(g => [g.type, g.items.map(i => i.txId)]), [
    ["Execution", [data.execution.consumeTxId]],
    ["Order", [data.order.lastTxId, data.execution.consumeTxId]],
  ]);
  const list = await reader.list(orderId);
  // 该日志没有 QueryEvidence 回包。仅按 consume-smoke.cjs 的规则复算测试材料。
  const entry = evidenceSchema.parse(JSON.parse(lookup("ListEvidence", { orderId })!.response, decode).items[0]);
  assert.equal(entry.kind, "EXECUTION_LOG");
  assert.ok(list.items.some(v => v.result === "REGISTERED" && v.expectedHash === entry.sha256));
  const result = verifyEvidence(entry.evidenceId, entry, Buffer.from(data.execution.requestId));
  assert.equal(result.result, "MATCH");
  t.diagnostic("FABRIC_LOG_REPLAY_OK " + JSON.stringify({
    formal: false, source: "04-consumption.txt", amount: data.order.amount, missing: data.missing, sample: result.result,
  }));
});
