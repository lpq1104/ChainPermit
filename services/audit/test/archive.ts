import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { auditSchema, id } from "../src/contract.ts";
import { confirmedTrace } from "../src/confirmed.ts";

const tx = z.string().regex(/^[a-f0-9]{64}$/);
const resultSchema = z.object({
  caseId: z.literal("CP-LOOP-001"), runId: id, mode: z.literal("real"), passed: z.literal(true),
  businessIds: z.record(z.string(), id), budgetUsed: z.literal(190000),
  commit: z.object({ status: z.literal("VALID"), local: z.literal(false), txId: tx }),
  txIds: z.object({ createGrant: tx, approve: tx, issuePermit: tx, consume: tx, confirm: tx }),
});
const response = z.object({
  status: z.literal(200),
  json: z.object({
    ok: z.literal(true), data: z.record(z.string(), z.unknown()),
    transaction: z.object({ txId: tx, status: z.literal("VALID"), validationCode: z.literal("VALID") }).optional(),
    meta: z.object({ mode: z.literal("real") }).optional(),
  }),
});

export function readArchive(dir: string) {
  const read = (name: string): unknown =>
    JSON.parse(readFileSync(join(dir, name + ".json"), "utf8").replace(/^\uFEFF/, ""));
  if (existsSync(join(dir, "failure.json"))) throw new Error("FAILED_RUN");
  return { result: read("result"), calls: read("response"), checks: read("checks") };
}

// 仅复核 9 号 run-loop.js 的单次、单订单样例。多订单授权的通用判断仍由 confirmedTrace 负责。
export function verifyArchive(input: ReturnType<typeof readArchive>) {
  const { txIds: t, commit, businessIds, budgetUsed, runId } = resultSchema.parse(input.result);
  const checks = z.array(z.object({ name: z.string().min(1), ok: z.literal(true) })).min(30).parse(input.checks);
  assert.equal(new Set(checks.map(c => c.name)).size, checks.length);
  const calls = z.record(z.string(), response).parse(input.calls);
  const entry = (key: string) => {
    const call = calls[key];
    assert.ok(call, key);
    return call.json;
  };
  for (const name of ["procurement", "supplier", "audit"]) assert.equal(entry("health_" + name).data.mode, "real");
  assert.equal(entry("audit").meta?.mode, "real");
  const data = auditSchema.parse(entry("audit").data);
  assert.equal(data.source.peerAlias, "peer0.orga.example.com");
  assert.ok(confirmedTrace(data));
  const { grant, approval, permit, execution, order } = data;
  assert.ok(grant && approval && permit && execution && order.supplierConfirmation);
  assert.deepEqual(businessIds, {
    taskId: grant.taskId, grantId: grant.grantId, planId: entry("plan").data.planId,
    approvalId: approval.approvalId, requestId: execution.requestId, permitId: permit.permitId,
    executionId: execution.executionId, orderId: order.orderId, confirmationId: order.supplierConfirmation.confirmationId,
  });
  assert.equal(grant.taskId, runId + "_task");
  assert.equal(entry("task").data.taskId, grant.taskId);
  assert.equal(entry("task").data.grantId, grant.grantId);
  assert.equal(entry("task").data.budgetLimit, grant.budgetLimit);
  assert.deepEqual(entry("plan").data.planSnapshot, order.planSnapshot);
  assert.equal(entry("plan").data.planHash, order.planHash);
  assert.equal(entry("grant").data.budgetUsed, 0);
  assert.equal(grant.budgetUsed, budgetUsed);
  assert.equal(order.amount, budgetUsed);
  assert.deepEqual(entry("issue2").data, entry("issue1").data);
  assert.deepEqual(entry("replay").data, entry("consume").data);
  assert.deepEqual(entry("grantAfter").data, grant);
  assert.equal(commit.txId, t.consume);
  assert.equal(new Set(Object.values(t)).size, 5);
  for (const [name, expected] of Object.entries({
    grant: t.createGrant, approval: t.approve, issue1: t.issuePermit, consume: t.consume, confirm: t.confirm,
  })) assert.equal(entry(name).transaction?.txId, expected, name);

  // 逐笔比对五类历史与写入响应，不依赖 peer 返回的先后次序。
  const consumed = entry("consume").data;
  assert.equal(entry("issue1").data.status, "Active");
  z.object({ orderId: z.literal(order.orderId), status: z.literal("PendingSupplier") }).parse(consumed.order);
  const revisions: Record<string, Record<string, unknown>> = {
    Grant: { [t.createGrant]: entry("grant").data, [t.consume]: consumed.grant },
    Approval: { [t.approve]: entry("approval").data, [t.issuePermit]: approval },
    Permit: { [t.issuePermit]: entry("issue1").data, [t.consume]: consumed.permit },
    Execution: { [t.consume]: consumed.execution },
    Order: { [t.consume]: consumed.order, [t.confirm]: entry("confirm").data },
  };
  for (const { type, items } of data.history) {
    assert.deepEqual(Object.fromEntries(items.map(i => [i.txId, i.value])), revisions[type], type);
  }
  return { runId, orderId: order.orderId, peer: data.source.peerAlias, budgetUsed, checks: checks.length,
    transactions: Object.keys(t).length, revisions: data.history.reduce((sum, h) => sum + h.items.length, 0) };
}
