import { requireRole } from "../auth.js";
import type { Principal } from "../config.js";
import {
  grantSchema,
  normalizePlan,
  parseInput,
  planDigest,
  planInputSchema,
  quoteSchema,
  type Grant,
  type Quote,
} from "../domain/inputs.js";
import { AppError } from "../errors.js";
import type { InputRepository } from "../repositories/inputs.js";

export interface PlanSources {
  getGrant(grantId: string, identity: Principal): Promise<Grant>;
  getQuote(quoteId: string, version: string): Promise<Quote>;
}
export class PlanService {
  constructor(
    private readonly inputs: InputRepository,
    private readonly sources: PlanSources,
  ) {}
  async submit(raw: unknown, identity: Principal) {
    requireRole(identity, ["agent"]);
    const input = normalizePlan(parseInput(planInputSchema, raw));
    const previous = this.inputs.existingPlan(input, identity);
    if (previous) return { data: previous, replayed: true };
    const p = input.planSnapshot;
    const task = this.inputs.getTask(p.taskId, identity);
    const binding = this.inputs.taskBinding(p.taskId, identity);
    if (
      p.grantId !== task.grantId ||
      p.productId !== task.productId ||
      p.quantity !== task.quantity ||
      p.amount > task.budgetLimit ||
      p.deliveryDays > task.maxDeliveryDays ||
      p.warrantyMonths < task.minWarrantyMonths ||
      planDigest(p) !== input.planHash
    ) {
      throw new AppError(
        "PLAN_MISMATCH",
        "Plan does not match the task or digest.",
      );
    }
    const grantResult = grantSchema.safeParse(
      await this.sources.getGrant(p.grantId, identity),
    );
    if (!grantResult.success)
      throw new AppError(
        "DEPENDENCY_UNAVAILABLE",
        "Invalid Grant response.",
        true,
      );
    const grant = grantResult.data;
    if (
      grant.grantId !== task.grantId ||
      grant.taskId !== task.taskId ||
      grant.principalId !== binding.ownerIdentity ||
      grant.agentIdentity !== binding.agentIdentity ||
      grant.budgetLimit !== task.budgetLimit ||
      !grant.allowedSuppliers.includes(p.supplierId)
    ) {
      throw new AppError("PLAN_MISMATCH", "Plan does not match its Grant.");
    }
    if (grant.status === "Revoked")
      throw new AppError("GRANT_REVOKED", "Grant is revoked.");
    // Validation only. No budget is reserved or spent off-chain.
    if (p.amount > grant.budgetLimit - grant.budgetUsed)
      throw new AppError(
        "BUDGET_EXCEEDED",
        "Insufficient currently visible budget.",
      );
    for (const ref of input.quoteRefs) {
      const result = quoteSchema.safeParse(
        await this.sources.getQuote(ref.quoteId, ref.quoteVersion),
      );
      if (
        !result.success ||
        result.data.quoteId !== ref.quoteId ||
        result.data.quoteVersion !== ref.quoteVersion
      ) {
        throw new AppError(
          "DEPENDENCY_UNAVAILABLE",
          "Invalid versioned quote response.",
          true,
        );
      }
      if (task.preference==="AI_REVIEW" && (result.data.inquiryId!==task.taskId ||
          (ref.quoteId===p.quoteId && !result.data.chosen)))
        throw new AppError("PLAN_MISMATCH", "Quote does not match the supervisor selection.");
      if (ref.quoteId === p.quoteId && ref.quoteVersion === p.quoteVersion) {
        for (const key of [
          "supplierId",
          "productId",
          "quantity",
          "unitPrice",
          "amount",
          "deliveryDays",
          "warrantyMonths",
        ] as const) {
          if (result.data[key] !== p[key])
            throw new AppError(
              "PLAN_MISMATCH",
              "Snapshot differs from the original quote.",
            );
        }
      }
    }
    return this.inputs.savePlan(input, identity);
  }
}
