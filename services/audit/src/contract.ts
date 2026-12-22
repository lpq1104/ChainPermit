import { createHash } from "node:crypto";
import { z } from "zod";

export const statuses = {
  INVALID_ARGUMENT: 400, UNAUTHENTICATED: 401, FORBIDDEN: 403, NOT_FOUND: 404,
  IDENTITY_MISMATCH: 403, INVALID_STATE: 409, PLAN_MISMATCH: 409,
  PAYLOAD_TOO_LARGE: 413, INTERNAL_ERROR: 500, DEPENDENCY_UNAVAILABLE: 503,
};

export class AuditError extends Error {
  constructor(readonly code: keyof typeof statuses, readonly diagnostic: string = code) {
    super(code);
  }
}

export function requireLedger(condition: unknown): asserts condition {
  if (!condition) throw new AuditError("DEPENDENCY_UNAVAILABLE", "INCONSISTENT_LEDGER_RESPONSE");
}

export const id = z.string().regex(/^[A-Za-z0-9_-]{1,96}$/);
const text = z.string().min(1);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const positive = z.int().positive();
const nonnegative = z.int().nonnegative();
const revision = { schemaVersion: z.literal(1), createTxId: text, lastTxId: text.optional() };
const plan = z.strictObject({
  schemaVersion: z.literal(1), taskId: id, grantId: id, quoteId: id, quoteVersion: id.max(64),
  supplierId: id, productId: id, quantity: positive, unitPrice: positive, amount: positive,
  deliveryDays: nonnegative, warrantyMonths: nonnegative,
}).refine(p => p.amount === p.quantity * p.unitPrice);

// B2.4 使用有序数组。文件摘要另取上传的原始字节。
export function digest(fields: unknown[]) {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

function planDigest(p: z.infer<typeof plan>) {
  return digest(["CP_PLAN_V1", p.schemaVersion, p.taskId, p.grantId, p.quoteId, p.quoteVersion,
    p.supplierId, p.productId, p.quantity, p.unitPrice, p.amount, p.deliveryDays, p.warrantyMonths]);
}

export const orderSchema = z.object({
  ...revision, orderId: id, executionId: id, permitId: id, supplierId: id,
  planSnapshot: plan, planHash: hash, amount: positive,
  status: z.enum(["Confirmed", "PendingSupplier"]),
  supplierConfirmation: z.object({ confirmationId: id, supplierIdentity: text, confirmTxId: text }).nullable(),
}).refine(o => (o.status === "Confirmed") === (o.supplierConfirmation !== null)
  && o.supplierId === o.planSnapshot.supplierId && o.amount === o.planSnapshot.amount
  && o.planHash === planDigest(o.planSnapshot)
  && o.orderId === "o_" + digest(["CP_ORDER_V1", o.executionId])
  && (!o.supplierConfirmation || (
    o.supplierConfirmation.confirmationId === "c_" + createHash("sha256").update(o.orderId).digest("hex")
    && o.supplierConfirmation.confirmTxId === o.lastTxId)));
export const executionSchema = z.object({
  ...revision, executionId: id, orderId: id, requestId: id, callerIdentity: text,
  payloadHash: hash, permitId: id, grantId: id, approvalId: id, planHash: hash, consumeTxId: text,
}).refine(e => e.executionId === "e_" + digest(["CP_EXEC_V1", e.callerIdentity, e.requestId])
  && e.createTxId === e.consumeTxId);
export const permitSchema = z.object({
  ...revision, permitId: id, approvalId: id, grantId: id, agentIdentity: text, supplierId: id,
  action: z.literal("CREATE_ORDER"), planHash: hash, amount: positive, executionId: z.union([id, z.literal("")]),
  status: z.enum(["Active", "Consumed", "Revoked"]),
}).refine(p => p.permitId === "p_" + digest(["CP_PERMIT_V1", p.approvalId]));
export const approvalSchema = z.object({
  ...revision, approvalId: id, grantId: id, planSnapshot: plan, planHash: hash,
  supplierId: id, amount: positive, approverIdentity: text, permitId: z.union([id, z.literal("")]),
  status: z.literal("Approved"),
});
export const grantSchema = z.object({
  ...revision, grantId: id, taskId: id, principalId: text, agentIdentity: text,
  allowedSuppliers: z.array(id), allowedActions: z.array(text), budgetLimit: positive,
  budgetUsed: nonnegative, policyVersion: z.literal("v1"), status: z.enum(["Active", "Revoked"]),
}).refine(g => g.budgetUsed <= g.budgetLimit);
export const kinds = ["QUOTE_SNAPSHOT", "AGENT_TRACE", "EXECUTION_LOG"] as const;
export const evidenceSchema = z.object({
  ...revision, evidenceId: id, orderId: id, kind: z.enum(kinds), sha256: hash, registrantIdentity: text,
});
export type Evidence = z.infer<typeof evidenceSchema>;

export const historySchema = z.object({
  items: z.array(z.discriminatedUnion("isDelete", [
    z.object({ txId: text, isDelete: z.literal(true), value: z.null() }),
    z.object({ txId: text, isDelete: z.literal(false), value: z.record(z.string(), z.unknown()) }),
  ])),
});

// A6 响应、团队闭环归档和离线快照使用同一套字段校验。
export const sourceSchema = z.object({
  org: z.literal("OrgA"), peerAlias: z.string().min(1), checkedAt: z.iso.datetime(),
});
export const auditSchema = z.object({
  order: orderSchema, source: sourceSchema, missing: z.array(z.string()),
  grant: grantSchema.nullable(), approval: approvalSchema.nullable(),
  execution: executionSchema.nullable(), permit: permitSchema.nullable(),
  history: z.array(historySchema.extend({ type: z.enum(["Grant", "Approval", "Permit", "Execution", "Order"]), id })),
});

export const queries = [
  "QueryOrder", "QueryExecutionById", "QueryPermit", "QueryApproval", "QueryGrant",
  "QueryHistory", "QueryEvidence", "ListEvidence", "ListRecords",
] as const;
export type Query = typeof queries[number];

export interface AuditPeer {
  inspect?(expected: import("./transaction.ts").ExpectedWrite): Promise<ReturnType<typeof import("./transaction.ts").verifyWrite>>;
  readonly peerAlias: string;
  evaluate(method: Query, input: Record<string, string | number>): Promise<unknown>;
  close(): void;
}
