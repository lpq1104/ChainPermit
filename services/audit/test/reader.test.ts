import assert from "node:assert/strict";
import { test } from "node:test";
import ledger from "../fixtures/ledger.json" with { type: "json" };
import { AuditError, type AuditPeer, type Query } from "../src/contract.ts";
import { mockPeer } from "../src/mock.ts";
import { AuditReader } from "../src/reader.ts";

const { orderId, evidenceId } = ledger.evidence;
const unavailable = { code: "DEPENDENCY_UNAVAILABLE" };
const missing = () => { throw new AuditError("NOT_FOUND"); };
type Stub = (args: Record<string, string | number>) => unknown;
function setup(handlers: Partial<Record<Query, Stub>> = {}) {
  const calls: string[] = [];
  const peer: AuditPeer = mockPeer();
  const reader = new AuditReader({
    peerAlias: "test-peer",
    close: () => peer.close(),
    async evaluate(method, input) {
      calls.push(method);
      const handle = handlers[method];
      return handle ? handle(input) : peer.evaluate(method, input);
    },
  });
  return { reader, calls };
}

test("B5 订单与五类对象从当前 peer 读取，使用实际调用返回的历史和来源", async () => {
  const { reader, calls } = setup();
  const receipt = await reader.audit(orderId);
  assert.equal(receipt.source.peerAlias, "test-peer");
  assert.equal(receipt.order.supplierConfirmation?.confirmTxId, ledger.order.supplierConfirmation.confirmTxId);
  assert.deepEqual(calls.sort(), ["QueryApproval", "QueryExecutionById", "QueryGrant", "QueryOrder",
    "QueryPermit", ...Array(5).fill("QueryHistory")].sort());
});

test("订单不存在时三个入口都停止，不扫描或返回其他订单", async () => {
  const { reader, calls } = setup();
  for (const run of [reader.audit("o_other"), reader.list("o_other"), reader.verify("o_other", evidenceId)]) {
    await assert.rejects(run, { code: "NOT_FOUND" });
  }
  assert.deepEqual(calls, Array(3).fill("QueryOrder"));
});

test("缺执行时仍从凭证追到审批，缺凭证时仍可从执行追溯", async () => {
  for (const method of ["QueryExecutionById", "QueryPermit"] as const) {
    const { reader } = setup({ [method]: missing });
    const data = await reader.audit(orderId);
    assert.equal(data.approval?.approvalId, ledger.approval.approvalId);
    assert.equal(data.grant?.grantId, ledger.grant.grantId);
    assert.deepEqual(data.missing, [method === "QueryPermit" ? "Permit" : "Execution"]);
    assert.equal(data.history.length, 5);
  }
});

test("两个审批线索同时缺失不猜编号，保留订单和可获得的历史", async () => {
  const { reader, calls } = setup({ QueryExecutionById: missing, QueryPermit: missing });
  const data = await reader.audit(orderId);
  assert.equal(data.approval, null);
  assert.equal(data.execution, null);
  assert.equal(data.permit, null);
  assert.equal(data.order.orderId, orderId);
  assert.deepEqual(data.missing, ["Approval", "Permit", "Execution", "history:Approval"]);
  assert.ok(!calls.includes("QueryApproval"));
});

test("删除历史保留 null 与原始顺序，空组记入 missing", async () => {
  const { reader } = setup({
    QueryHistory: ({ type }) => type === "Order"
      ? { items: [{ txId: "z", isDelete: false, value: ledger.order }, { txId: "a", isDelete: true, value: null }] }
      : { items: [] },
  });
  const data = await reader.audit(orderId);
  assert.deepEqual(data.history[0]?.items.map(v => v.txId), ["z", "a"]);
  assert.equal(data.history[0]?.items[1]?.value, null);
  assert.deepEqual(data.missing, ["history:Grant", "history:Approval", "history:Permit", "history:Execution"]);
});

test("拒绝串单、审批摘要不同、伪造关联、错配历史和裸 Execution", async () => {
  for (const handlers of [
    { QueryOrder: () => ({ ...ledger.order, orderId: "other" }) },
    { QueryExecutionById: () => ledger.execution },
    { QueryExecutionById: () => ({ execution: ledger.execution, order: ledger.previous.order }) },
    { QueryPermit: () => ({ ...ledger.permit, approvalId: "another" }) },
    { QueryApproval: () => ({ ...ledger.approval, planHash: "0".repeat(64) }) },
    { QueryGrant: () => ({ ...ledger.grant, taskId: "another" }) },
    { QueryHistory: () => ({ items: [{ txId: "tx", isDelete: false, value: { orderId: "other" } }] }) },
  ]) {
    await assert.rejects(setup(handlers).reader.audit(orderId), unavailable);
  }
});

test("订单存在而关联查询网络故障时不返回部分成功", async () => {
  const down = () => { throw new Error("UNAVAILABLE"); };
  await assert.rejects(setup({ QueryHistory: down }).reader.audit(orderId), unavailable);
  await assert.rejects(setup({ QueryGrant: down }).reader.audit(orderId), unavailable);
  await assert.rejects(setup({ QueryEvidence: down }).reader.verify(orderId, evidenceId), unavailable);
});

test("即使多个字段相互一致，仍独立复算计划和消费摘要", async () => {
  const altered = {
    ...ledger.order,
    planSnapshot: { ...ledger.order.planSnapshot, quoteVersion: "v2" },
  };
  await assert.rejects(setup({ QueryOrder: () => altered }).reader.list(orderId), unavailable);
  const mismatched = { execution: { ...ledger.execution, payloadHash: "f".repeat(64) }, order: ledger.order };
  await assert.rejects(setup({ QueryExecutionById: () => mismatched }).reader.audit(orderId), unavailable);
});

test("同类多份凭据逐项展示，不多报缺失的证据类型", async () => {
  const { reader } = setup({ ListEvidence: () => ({ items: [
    ledger.evidence, { ...ledger.evidence, evidenceId: "ev2" },
    { ...ledger.evidence, kind: "AGENT_TRACE", evidenceId: "ev3" },
    { ...ledger.evidence, kind: "EXECUTION_LOG", evidenceId: "ev4" },
  ] }) });
  const data = await reader.list(orderId);
  assert.equal(data.items.length, 4);
  assert.ok(data.items.every(v => v.result === "REGISTERED"));
  assert.equal(data.items[1]?.kind, "QUOTE_SNAPSHOT");
});

test("授权与历史可以先独立复查，无须订单或执行单查", async () => {
  const { reader, calls } = setup();
  const result = await reader.inspectGrant(ledger.grant.grantId);
  assert.equal(result.historyCount, 2);
  assert.equal(result.status, "Active");
  assert.deepEqual(calls, ["QueryGrant", "QueryHistory"]);
  await assert.rejects(reader.inspectGrant("bad/id"), { code: "INVALID_ARGUMENT" });
  await assert.rejects(reader.inspectGrant("g_unknown"), { code: "NOT_FOUND" });
});

test("证据单查 NOT_FOUND 要复核清单，链上索引矛盾和缺失关联不能算缺件", async () => {
  const { reader } = setup({ QueryEvidence: missing });
  await assert.rejects(reader.verify(orderId, evidenceId), unavailable);
  const broken = setup({ QueryEvidence: missing, ListEvidence: missing });
  await assert.rejects(broken.reader.list(orderId), unavailable);
  await assert.rejects(broken.reader.verify(orderId, "other"), unavailable);
});

test("三种均无登记各返回一条 MISSING，清单跨单和重复 ID 拒绝", async () => {
  const empty = setup({ ListEvidence: () => ({ items: [] }) });
  const data = await empty.reader.list(orderId);
  assert.equal(data.items.length, 3);
  assert.ok(data.items.every(v => v.result === "MISSING"));
  for (const items of [[{ ...ledger.evidence, orderId: "other" }], [ledger.evidence, ledger.evidence]]) {
    await assert.rejects(setup({ ListEvidence: () => ({ items }) }).reader.list(orderId), unavailable);
  }
});

test("核验只比较本次查询返回的摘要，并拒绝错配证据号与跨单", async () => {
  const changed = { ...ledger.evidence, sha256: "0".repeat(64) };
  const { reader } = setup({ QueryEvidence: () => changed });
  const data = await reader.verify(orderId, evidenceId, Buffer.from("x"));
  assert.equal(data.expectedHash, changed.sha256);
  assert.equal(data.result, "MISMATCH");
  await assert.rejects(reader.verify(orderId, "wrong"), unavailable);
  const foreign = setup({ QueryEvidence: () => ({ ...changed, orderId: "another" }) });
  await assert.rejects(foreign.reader.verify(orderId, evidenceId), { code: "NOT_FOUND" });
});

test("审计员权限错误不得被当作未登记，非法返回不对外泄露", async () => {
  const rejected = setup({ QueryEvidence: () => { throw new AuditError("FORBIDDEN"); } });
  await assert.rejects(rejected.reader.verify(orderId, evidenceId), { code: "FORBIDDEN" });
  for (const value of [null, {}, { ...ledger.evidence, sha256: "broken" }]) {
    await assert.rejects(setup({ QueryEvidence: () => value }).reader.verify(orderId, evidenceId), unavailable);
  }
});
