import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { approvalSchema, executionSchema, grantSchema, id, orderSchema, permitSchema } from "./contract.ts";

const source = z.object({
  org: z.literal("OrgA"), peerAlias: z.string().min(1), checkedAt: z.iso.datetime(),
});
const snapshot = z.object({
  schemaVersion: z.literal(1), captureId: z.uuid(), meta: z.object({ mode: z.enum(["real", "mock"]) }),
  data: z.object({
    order: orderSchema, source, missing: z.array(z.string()),
    grant: grantSchema.nullable(), approval: approvalSchema.nullable(),
    execution: executionSchema.nullable(), permit: permitSchema.nullable(),
    history: z.array(z.object({ type: z.string(), id, items: z.array(z.unknown()).min(1) })),
  }),
  evidence: z.object({ orderId: id, source, items: z.array(z.unknown()) }),
  verification: z.looseObject({ evidenceId: id, result: z.enum(["MATCH", "MISMATCH", "MISSING"]) }).optional(),
});

function read(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
}

function load(path: string) {
  const capture = snapshot.parse(read(path));
  const { data, evidence, meta } = capture;
  if (data.order.orderId !== evidence.orderId || data.source.peerAlias !== evidence.source.peerAlias
      || (meta.mode === "mock") !== (data.source.peerAlias === "mock-orga")) throw new Error();
  return capture;
}

// 离线对照外部提交的采购端 A4 响应。外部内容只用于找差异，绝不作为审计来源。
function comparePurchase(a: string, b: string) {
  const left = load(a);
  const envelope = z.object({
    ok: z.literal(true), data: z.looseObject({ orderId: id }),
    meta: z.object({ mode: z.enum(["real", "mock"]) }).optional(),
  }).parse(read(b));
  const order: Record<string, unknown> = left.data.order;
  const candidate = envelope.data;
  if (candidate.orderId !== order.orderId || (envelope.meta?.mode ?? "real") !== left.meta.mode) {
    throw new Error();
  }
  const fields = new Set([...Object.keys(order), ...Object.keys(candidate)]);
  const changed = [...fields].filter(field => !isDeepStrictEqual(order[field], candidate[field])).sort();
  console.log(JSON.stringify({
    mode: left.meta.mode, orderId: order.orderId, changed, same: !changed.length,
  }));
  if (changed.length) process.exitCode = 1;
}

function compare() {
  const [a, b, option, ...extra] = process.argv.slice(2);
  if (!a || !b || extra.length) throw new Error();
  if (option === "--purchase") return comparePurchase(a, b);
  if (option !== undefined) throw new Error();
  const left = load(a);
  const right = load(b);
  if (left.captureId === right.captureId || left.meta.mode !== right.meta.mode
      || left.data.source.peerAlias !== right.data.source.peerAlias
      || left.data.order.orderId !== right.data.order.orderId) throw new Error();

  const changed: string[] = [];
  for (const field of ["order", "execution", "permit", "approval", "grant", "missing", "history"] as const) {
    if (!isDeepStrictEqual(left.data[field], right.data[field])) changed.push(field);
  }
  if (!isDeepStrictEqual(left.evidence.items, right.evidence.items)) changed.push("evidence");
  if (!isDeepStrictEqual(left.verification, right.verification)) changed.push("verification");
  const incomplete = [left, right].some(v =>
    v.data.missing.length || v.data.history.length !== 5 || !v.data.execution || !v.data.approval
      || !v.data.grant || !v.data.permit
      || ["Grant", "Approval", "Permit", "Execution", "Order"].some(type =>
        !v.data.history.some(group => group.type === type)));
  console.log(JSON.stringify({
    mode: left.meta.mode, peer: left.data.source.peerAlias, orderId: left.data.order.orderId,
    before: left.data.source.checkedAt, after: right.data.source.checkedAt,
    changed, incomplete, same: !changed.length,
  }));
  if (changed.length || incomplete) process.exitCode = 1;
}
try {
  compare();
} catch {
  console.error("COMPARE_FAILED 请核对文件、模式和订单。比较两份快照时还须同节点、不同采集编号。");
  process.exitCode = 1;
}
