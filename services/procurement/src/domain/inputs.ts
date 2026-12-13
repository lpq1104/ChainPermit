import { createHash } from "node:crypto";
import { z } from "zod";
import { AppError } from "../errors.js";

export const businessId = z.string().regex(/^[A-Za-z0-9_-]{1,96}$/);
const integer = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const positive = integer.min(1);
const text = (min: number, max: number) =>
  z
    .string()
    .refine(
      (value) =>
        Array.from(value).length >= min &&
        Array.from(value).length <= max &&
        (min === 0 || value.trim().length > 0),
    );
export const taskInputSchema = z.strictObject({
  taskId: businessId,
  grantId: businessId,
  requirementText: text(1, 4000),
  productId: businessId,
  quantity: positive,
  budgetLimit: positive,
  maxDeliveryDays: integer,
  minWarrantyMonths: integer,
  preference: z.literal("FASTEST_DELIVERY"),
});
const version = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const quoteFields = {
  quoteId: businessId,
  quoteVersion: version,
  supplierId: businessId,
  productId: businessId,
  quantity: positive,
  unitPrice: positive,
  amount: positive,
  deliveryDays: integer,
  warrantyMonths: integer,
};
const safeAmount = (value: {
  quantity: number;
  unitPrice: number;
  amount: number;
}) => {
  if (
    ![value.quantity, value.unitPrice, value.amount].every(
      (n) => Number.isSafeInteger(n) && n > 0,
    )
  )
    return false;
  // Exact integer division avoids a rounded floating-point overflow guard.
  return (
    BigInt(value.quantity) <=
      BigInt(Number.MAX_SAFE_INTEGER) / BigInt(value.unitPrice) &&
    value.amount === value.quantity * value.unitPrice
  );
};
export const quoteSchema = z
  .strictObject({ ...quoteFields, description: text(0, 4000) })
  .refine(safeAmount);
export const snapshotSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    taskId: businessId,
    grantId: businessId,
    ...quoteFields,
  })
  .refine(safeAmount);
export const planInputSchema = z
  .strictObject({
    planId: businessId,
    planSnapshot: snapshotSchema,
    planHash: z.string().regex(/^[a-f0-9]{64}$/),
    rationale: text(1, 4000),
    quoteRefs: z
      .array(z.strictObject({ quoteId: businessId, quoteVersion: version }))
      .min(1)
      .max(20),
  })
  .superRefine((value, ctx) => {
    const refs = value.quoteRefs.map((ref) =>
      JSON.stringify([ref.quoteId, ref.quoteVersion]),
    );
    if (new Set(refs).size !== refs.length)
      ctx.addIssue({ code: "custom", message: "Duplicate quote references." });
    if (
      !refs.includes(
        JSON.stringify([
          value.planSnapshot.quoteId,
          value.planSnapshot.quoteVersion,
        ]),
      )
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Selected quote reference is required.",
      });
    }
  });
export const grantSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    grantId: businessId,
    taskId: businessId,
    principalId: z.string().min(1),
    agentIdentity: z.string().min(1),
    allowedSuppliers: z.array(businessId).min(1).max(20),
    allowedActions: z.array(z.literal("CREATE_ORDER")).length(1),
    budgetLimit: positive,
    budgetUsed: integer,
    policyVersion: z.literal("v1"),
    status: z.enum(["Active", "Revoked"]),
    createTxId: z.string().min(1),
    lastTxId: z.string().min(1).optional(),
  })
  .refine(
    (grant) =>
      grant.budgetUsed <= grant.budgetLimit &&
      new Set(grant.allowedSuppliers).size === grant.allowedSuppliers.length,
  );

export type TaskInput = z.infer<typeof taskInputSchema>;
export type Task = TaskInput & { schemaVersion: 1; createdAt: string };
export type PlanInput = z.infer<typeof planInputSchema>;
export type Plan = PlanInput & {
  schemaVersion: 1;
  status: "PendingApproval" | "Approved";
  createdAt: string;
  operationId?: string;
  approvalId?: string;
  permitId?: string;
};
export type PlanSnapshot = z.infer<typeof snapshotSchema>;
export type Grant = z.infer<typeof grantSchema>;
export type Quote = z.infer<typeof quoteSchema>;

export function parseInput<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success)
    throw new AppError(
      "INVALID_ARGUMENT",
      "Invalid or unknown input fields, number range or references.",
    );
  return result.data;
}
export function normalizePlan(input: PlanInput): PlanInput {
  return {
    ...input,
    quoteRefs: [...input.quoteRefs].sort((a, b) => {
      const left = [a.quoteId, a.quoteVersion];
      const right = [b.quoteId, b.quoteVersion];
      for (let i = 0; i < 2; i++) {
        if (left[i]! < right[i]!) return -1;
        if (left[i]! > right[i]!) return 1;
      }
      return 0;
    }),
  };
}

// Compatibility seam until member 3 delivers the shared function. Do not use
// the generic operation fingerprint here. Fixture parity is a mandatory test.
export function planDigest(p: PlanSnapshot): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "CP_PLAN_V1",
        p.schemaVersion,
        p.taskId,
        p.grantId,
        p.quoteId,
        p.quoteVersion,
        p.supplierId,
        p.productId,
        p.quantity,
        p.unitPrice,
        p.amount,
        p.deliveryDays,
        p.warrantyMonths,
      ]),
      "utf8",
    )
    .digest("hex");
}
