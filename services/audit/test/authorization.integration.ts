import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { queries } from "../src/contract.ts";
import { confirmedTrace } from "../src/confirmed.ts";
import { auditHttp, localGateway } from "./local-gateway.ts";
import { chaincodeLedger, raw, sha, supplierIdentity } from "./chaincode-ledger.ts";

const changed = readFileSync(new URL("../fixtures/changed/quote.json", import.meta.url));

test("3+4+7 直接查询五类对象和九条历史，按同一消费交易核对预算、凭证、执行与订单", async () => {
  const { reader, calls, issue } = chaincodeLedger();
  const flow = await issue();
  await reader.probe();
  assert.equal((await reader.inspectGrant(flow.grantId)).historyCount, 1);
  const first = await flow.consume();
  const pending = await reader.audit(flow.orderId);
  assert.equal(pending.order.status, "PendingSupplier");
  assert.equal(pending.order.supplierConfirmation, null);
  assert.equal(confirmedTrace(pending), false);
  assert.deepEqual(pending.missing, []);
  const confirmed = await flow.confirm();
  const data = await reader.audit(flow.orderId);
  assert.equal(confirmedTrace(data), true);
  assert.deepEqual(data.missing, []);
  assert.deepEqual(data.order, confirmed);
  assert.equal(data.order.status, "Confirmed");
  assert.equal(data.order.amount, 190000);
  assert.equal(data.order.supplierConfirmation?.supplierIdentity, supplierIdentity);
  assert.equal(data.grant?.budgetUsed, 190000);
  assert.equal(data.approval?.status, "Approved");
  assert.equal(data.permit?.status, "Consumed");
  assert.deepEqual(data.execution, first.execution);
  const consumeTx = first.execution.consumeTxId;
  assert.deepEqual(data.history.map(group => [group.type, group.id, group.items.map(i => i.txId)]), [
    ["Grant", flow.grantId, [consumeTx, data.grant?.createTxId]],
    ["Approval", flow.approvalId, [data.permit?.createTxId, data.approval?.createTxId]],
    ["Permit", flow.permitId, [consumeTx, data.permit?.createTxId]],
    ["Execution", flow.executionId, [consumeTx]],
    ["Order", flow.orderId, [confirmed.lastTxId, consumeTx]],
  ]);
  assert.deepEqual(data.history.map(g => g.items[0]?.value),
    [data.grant, data.approval, data.permit, data.execution, data.order]);
  assert.deepEqual(data.history[4]?.items[1]?.value, pending.order);
  assert.equal(calls.filter(name => name === "ListRecords").length, 1); // 仅健康探测
  for (const name of ["QueryOrder", "QueryExecutionById"]) assert.equal(calls.filter(m => m === name).length, 2);
});

test("撤销授权后可追溯原单，重放、冲突请求和二次消费都不产生额外写入", async () => {
  const { ledger, reader, issue } = chaincodeLedger();
  const flow = await issue();
  const first = await flow.consume();
  await ledger.call("RevokeGrant", { grantId: flow.grantId }, "supervisor");
  const confirmed = await flow.confirm();
  const before = await reader.audit(flow.orderId);
  assert.equal(before.grant?.status, "Revoked");
  assert.equal(before.grant?.budgetUsed, 190000);
  assert.equal(before.history[0]?.items.length, 3);
  assert.equal(confirmedTrace(before), true);
  assert.deepEqual(before.missing, []);
  assert.deepEqual((await flow.consume()).execution, first.execution);
  assert.deepEqual(await flow.confirm(), confirmed);
  await assert.rejects(flow.consume({ amount: 1 }), /CP_ERROR:IDEMPOTENCY_CONFLICT:/);
  await assert.rejects(flow.consume({ requestId: "another" }), /CP_ERROR:PERMIT_CONSUMED:/);
  await assert.rejects(ledger.call("RevokePermit", { permitId: flow.permitId }, "supervisor"), /CP_ERROR:INVALID_STATE:/);
  const after = await reader.audit(flow.orderId);
  assert.deepEqual(after.history, before.history);
  assert.deepEqual(after.order, before.order);
  assert.deepEqual(after.grant, before.grant);
});

test("消费前撤销授权或凭证，均无订单、无执行、无预算占用", async () => {
  for (const type of ["Grant", "Permit"]) {
    const { ledger, reader, issue } = chaincodeLedger();
    const flow = await issue();
    const isGrant = type === "Grant";
    await ledger.call("Revoke" + type, isGrant ? { grantId: flow.grantId } : { permitId: flow.permitId }, "supervisor");
    await assert.rejects(flow.consume(), isGrant ? /CP_ERROR:GRANT_REVOKED:/ : /CP_ERROR:PERMIT_REVOKED:/);
    await assert.rejects(reader.audit(flow.orderId), { code: "NOT_FOUND" });
    await assert.rejects(ledger.call("QueryExecutionById", { executionId: flow.executionId }, "auditor"), /CP_ERROR:NOT_FOUND:/);
    assert.equal((await ledger.call("QueryGrant", { grantId: flow.grantId }, "auditor")).budgetUsed, 0);
  }
});

test("审计身份不能写业务，三类材料由供应商或主管登记，同编号冲突不覆盖原件", async () => {
  const { ledger, reader, issue } = chaincodeLedger();
  const flow = await issue();
  await assert.rejects(ledger.call("ConsumePermitAndCreateOrder", flow.input, "auditor"), /CP_ERROR:FORBIDDEN:/);
  await flow.consume();
  await assert.rejects(ledger.call("ConfirmOrder", flow.confirmation, "auditor"), /CP_ERROR:FORBIDDEN:/);
  await flow.confirm();
  const { orderId, entry } = flow;
  await assert.rejects(ledger.call("RegisterEvidence", entry, "auditor"), /CP_ERROR:FORBIDDEN:/);
  const empty = await reader.list(orderId);
  assert.deepEqual(empty.items.map(i => i.result), ["MISSING", "MISSING", "MISSING"]);
  const original = await ledger.call("RegisterEvidence", entry, "supplier");
  assert.deepEqual(await ledger.call("RegisterEvidence", entry, "supplier"), original);
  await assert.rejects(ledger.call("RegisterEvidence", { ...entry, sha256: sha(changed) }, "supplier"),
    /CP_ERROR:IDEMPOTENCY_CONFLICT:/);
  for (const [kind, bytes] of [["AGENT_TRACE", Buffer.alloc(0)], ["EXECUTION_LOG", Buffer.from([0, 255, 13, 10])]] as const) {
    await ledger.call("RegisterEvidence", { orderId, evidenceId: kind, kind, sha256: sha(bytes) }, "supervisor");
    assert.equal((await reader.verify(orderId, kind, bytes)).result, "MATCH");
  }
  assert.equal((await reader.verify(orderId, entry.evidenceId, raw)).result, "MATCH");
  const { items } = await reader.list(orderId);
  assert.deepEqual(items.map(v => v.kind).sort(), ["AGENT_TRACE", "EXECUTION_LOG", "QUOTE_SNAPSHOT"]);
  assert.ok(items.every(v => v.result === "REGISTERED"));
});

test("HTTP 经签名 Gateway 调用合并链码，双订单隔离、三态核验与故障恢复", async t => {
  const { peer, issue, ledger, calls } = chaincodeLedger();
  const a = await issue("_a");
  const b = await issue("_b");
  for (const f of [a, b]) {
    await f.consume();
    await f.confirm();
  }
  await ledger.call("RegisterEvidence", b.entry, "supplier");
  const { env, state } = await localGateway(t, peer);
  const request = await auditHttp(t, env);
  const orders = "/api/v1/audit/orders/";
  const verify = "/api/v1/audit/verify-evidence";
  const target = { orderId: b.orderId, evidenceId: b.entry.evidenceId };
  const upload = { ...target, contentBase64: raw.toString("base64") };
  await request(orders + b.orderId, 401, undefined, false);
  assert.deepEqual(calls, []);
  await request("/health", 200);
  for (const f of [b, a]) {
    const { data } = await request(orders + f.orderId, 200);
    assert.equal(data.order.orderId, f.orderId);
    assert.equal(data.execution.executionId, f.executionId);
    assert.equal(data.approval.approvalId, f.approvalId);
    assert.equal(data.grant.grantId, f.grantId);
    assert.deepEqual(data.missing, []);
    assert.equal(data.history.length, 5);
    assert.equal(data.source.peerAlias, "peer.test.invalid");
  }
  assert.equal((await request(orders + b.orderId + "/evidence", 200)).data.items[0].result, "REGISTERED");
  assert.deepEqual((await request(verify, 200, upload)).data, {
    evidenceId: target.evidenceId, result: "MATCH", expectedHash: sha(raw), actualHash: sha(raw),
  });
  const diff = (await request(verify, 200, { ...target, contentBase64: changed.toString("base64") })).data;
  assert.equal(diff.result, "MISMATCH");
  assert.equal(diff.expectedHash, sha(raw));
  assert.equal(diff.actualHash, sha(changed));
  assert.equal((await request(verify, 200, target)).data.reason, "CONTENT_NOT_PROVIDED");
  assert.equal((await request(verify, 200, { ...upload, evidenceId: "none" })).data.reason, "EVIDENCE_NOT_REGISTERED");
  const cross = await request(verify, 404, { ...upload, orderId: a.orderId });
  assert.equal(cross.error.code, "NOT_FOUND");
  assert.ok(!JSON.stringify(cross).includes(sha(raw)));
  await request(verify, 400, { ...target, contentBase64: "**" });
  await request(verify, 400, { ...upload, expectedHash: sha(raw) });
  state.fail = "QueryEvidence";
  assert.equal((await request(verify, 503, upload)).error.code, "DEPENDENCY_UNAVAILABLE");
  state.fail = "";
  assert.equal((await request(verify, 200, upload)).data.result, "MATCH");
  assert.deepEqual([...new Set(calls)].sort(), [...queries].sort());
  assert.equal(calls.filter(v => v === "ListRecords").length, 1);
  t.diagnostic("CHAINCODE_MEMORY_OK " + JSON.stringify({
    methods: [...new Set(calls)].sort(), histories: 5, missing: [], formal: false, ledger: "memory",
  }));
});
