import type { DatabaseSync } from "node:sqlite";
import type { Principal } from "../config.js";
import { requireRole } from "../auth.js";
import { businessId, parseInput } from "../domain/inputs.js";
import { AppError } from "../errors.js";
import { fingerprint, type OperationRepository } from "../operations.js";
import type { InputRepository } from "./inputs.js";

// Internal reservation only: not an approval, not a Fabric commit. HTTP approval
// stays disconnected until a real Gateway can submit and reconcile this record.
export class ApprovalRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly inputs: InputRepository,
    private readonly operations: OperationRepository,
  ) {}

  reserve(planId: string, approvalId: string, principal: Principal) {
    requireRole(principal, ["supervisor"]);
    parseInput(businessId, planId);
    parseInput(businessId, approvalId);
    const plan = this.inputs.getPlan(planId, principal);
    const payload = {
      approvalId,
      grantId: plan.planSnapshot.grantId,
      planSnapshot: plan.planSnapshot,
      planHash: plan.planHash,
    };
    return this.operations.begin(
      {
        ownerIdentity: principal.canonicalIdentity,
        action: "ApprovePlan",
        businessKey: approvalId,
        parameterHash: fingerprint(payload),
        resourceType: "Approval",
        resourceId: approvalId,
      },
      (operation) => {
        this.inputs.getPlan(planId, principal);
        const existing = this.db
          .prepare(
            "SELECT * FROM approval_links WHERE plan_id=? OR approval_id=?",
          )
          .all(planId, approvalId);
        if (
          existing.some(
            (row) =>
              row.plan_id !== planId ||
              row.approval_id !== approvalId ||
              row.operation_id !== operation.operationId,
          )
        ) {
          throw new AppError(
            "IDEMPOTENCY_CONFLICT",
            "Plan or approval is already reserved.",
          );
        }
        if (!existing.length)
          this.db
            .prepare("INSERT INTO approval_links VALUES(?,?,?)")
            .run(planId, approvalId, operation.operationId);
      },
    );
  }
}
