import type { DatabaseSync } from "node:sqlite";
import type { Principal } from "../config.js";
import { requireRole } from "../auth.js";
import { businessId, parseInput } from "../domain/inputs.js";
import { AppError } from "../errors.js";
import { fingerprint, type OperationRepository } from "../operations.js";
import type { InputRepository } from "./inputs.js";

// A reservation is never an approval or a Fabric commit.
export class ApprovalRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly inputs: InputRepository,
    private readonly operations: OperationRepository,
  ) {}
  link(planId: string, principal: Principal) {
    this.inputs.getPlan(planId, principal);
    const row = this.db
      .prepare(
        "SELECT approval_id,operation_id FROM approval_links WHERE plan_id=?",
      )
      .get(planId);
    return row
      ? {
          approvalId: String(row.approval_id),
          operationId: String(row.operation_id),
        }
      : undefined;
  }
  planForApproval(approvalId: string, principal: Principal) {
    const row = this.db
      .prepare("SELECT plan_id FROM approval_links WHERE approval_id=?")
      .get(approvalId);
    if (!row) throw new AppError("NOT_FOUND", "Approval not found.");
    return this.inputs.getPlan(String(row.plan_id), principal);
  }
  markApproved(planId: string) {
    this.db
      .prepare("UPDATE plans SET status='Approved' WHERE plan_id=?")
      .run(planId);
  }

  reserve(
    planId: string,
    approvalId: string,
    principal: Principal,
    retryOf?: string,
    storePayload = false,
  ) {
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
        ...(storePayload ? { payload } : {}),
      },
      (operation) => {
        this.inputs.getPlan(planId, principal);
        const existing = this.db
          .prepare(
            "SELECT * FROM approval_links WHERE plan_id=? OR approval_id=?",
          )
          .all(planId, approvalId);
        if (
          retryOf &&
          existing.length === 1 &&
          existing[0]!.plan_id === planId &&
          existing[0]!.approval_id === approvalId &&
          existing[0]!.operation_id === retryOf
        ) {
          this.db
            .prepare(
              "UPDATE approval_links SET operation_id=? WHERE plan_id=? AND approval_id=? AND operation_id=?",
            )
            .run(operation.operationId, planId, approvalId, retryOf);
          return;
        }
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
      retryOf,
    );
  }
}
