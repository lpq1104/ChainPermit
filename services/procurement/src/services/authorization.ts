import { createHash } from "node:crypto";
import type { FastifyReply } from "fastify";
import type { Config, Principal } from "../config.js";
import {
  approvalSchema,
  permitSchema,
  grantSchema,
  type PlanSnapshot,
  type Plan,
  type Approval,
  type Permit,
} from "../domain/inputs.js";
import { AppError, unavailable } from "../errors.js";
import type { createLedgerBoundary, Query } from "../ledger.js";
import { fingerprint, type OperationRepository } from "../operations.js";
import type { ApprovalRepository } from "../repositories/approvals.js";
import type { InputRepository } from "../repositories/inputs.js";
import { Transactions } from "./transactions.js";

export class AuthorizationService {
  private readonly transactions: Transactions;
  constructor(
    private readonly config: Config,
    private readonly ledger: ReturnType<typeof createLedgerBoundary>,
    private readonly inputs: InputRepository,
    private readonly approvals: ApprovalRepository,
    private readonly operations: OperationRepository,
  ) {
    this.transactions = new Transactions(ledger, operations);
  }
  private ready() {
    if (this.ledger.mode !== "real" || !this.ledger.identities)
      return unavailable();
  }
  async revalidateGrant(snapshot: PlanSnapshot, principal: Principal) {
    const task = this.inputs.getTask(snapshot.taskId, principal);
    const binding = this.inputs.taskBinding(task.taskId, principal);
    const parsed = grantSchema.safeParse(
      await this.read(principal, "QueryGrant", { grantId: snapshot.grantId }),
    );
    if (
      !parsed.success ||
      parsed.data.grantId !== task.grantId ||
      parsed.data.taskId !== task.taskId ||
      parsed.data.principalId !== binding.ownerIdentity ||
      parsed.data.agentIdentity !== binding.agentIdentity ||
      parsed.data.budgetLimit !== task.budgetLimit
    )
      throw new AppError(
        "DEPENDENCY_UNAVAILABLE",
        "Grant binding must be reconciled before retry.",
        true,
      );
    const grant = parsed.data;
    if (grant.status !== "Active")
      throw new AppError("GRANT_REVOKED", "Grant is revoked.");
    if (!grant.allowedSuppliers.includes(snapshot.supplierId))
      throw new AppError("PLAN_MISMATCH", "Supplier is outside Grant.");
    if (snapshot.amount > grant.budgetLimit - grant.budgetUsed)
      throw new AppError(
        "BUDGET_EXCEEDED",
        "Budget changed since invalid attempt.",
      );
    return grant;
  }
  private read(principal: Principal, method: Query, payload: unknown) {
    const query =
      principal.role === "supervisor"
        ? this.ledger.supervisor.evaluate(
            { ...principal, role: "supervisor" },
            method,
            payload,
          )
        : this.ledger.agent.evaluate(
            { ...principal, role: "agent" },
            method,
            payload,
          );
    return query.catch((error: unknown) => {
      if (error instanceof AppError && error.code === "FORBIDDEN")
        throw new AppError("NOT_FOUND", "Object not found.");
      throw error;
    });
  }
  private checkedApproval(
    raw: unknown,
    plan: Plan,
    approvalId: string,
    principal: Principal,
  ): Approval {
    const parsed = approvalSchema.safeParse(raw);
    const owner = this.inputs.taskBinding(
      plan.planSnapshot.taskId,
      principal,
    ).ownerIdentity;
    if (
      !parsed.success ||
      parsed.data.approvalId !== approvalId ||
      parsed.data.approverIdentity !== owner ||
      parsed.data.grantId !== plan.planSnapshot.grantId ||
      parsed.data.planHash !== plan.planHash ||
      fingerprint(parsed.data.planSnapshot) !==
        fingerprint(plan.planSnapshot) ||
      parsed.data.amount !== plan.planSnapshot.amount ||
      parsed.data.supplierId !== plan.planSnapshot.supplierId
    )
      throw new AppError(
        "DEPENDENCY_UNAVAILABLE",
        "Approval does not match stored plan.",
        true,
      );
    return parsed.data;
  }
  async approval(approvalId: string, principal: Principal): Promise<Approval> {
    const plan = this.approvals.planForApproval(approvalId, principal);
    return this.checkedApproval(
      await this.read(principal, "QueryApproval", { approvalId }),
      plan,
      approvalId,
      principal,
    );
  }
  async permit(permitId: string, principal: Principal): Promise<Permit> {
    const parsed = permitSchema.safeParse(
      await this.read(principal, "QueryPermit", { permitId }),
    );
    if (!parsed.success || parsed.data.permitId !== permitId)
      throw new AppError(
        "DEPENDENCY_UNAVAILABLE",
        "Invalid permit response.",
        true,
      );
    const permit = parsed.data;
    const approval = await this.approval(permit.approvalId, principal);
    const binding = this.inputs.taskBinding(
      approval.planSnapshot.taskId,
      principal,
    );
    const expected =
      "p_" +
      createHash("sha256")
        .update(JSON.stringify(["CP_PERMIT_V1", approval.approvalId]))
        .digest("hex");
    if (
      permitId !== expected ||
      approval.permitId !== permitId ||
      permit.agentIdentity !== binding.agentIdentity ||
      permit.grantId !== approval.grantId ||
      permit.planHash !== approval.planHash ||
      permit.amount !== approval.amount ||
      permit.supplierId !== approval.supplierId
    )
      throw new AppError(
        "DEPENDENCY_UNAVAILABLE",
        "Permit does not match approval.",
        true,
      );
    return permit;
  }
  async approvalPermit(approvalId: string, principal: Principal) {
    const approval = await this.approval(approvalId, principal);
    if (!approval.permitId)
      throw new AppError("NOT_FOUND", "Permit has not been issued.");
    return this.permit(approval.permitId, principal);
  }
  async plan(planId: string, principal: Principal): Promise<Plan> {
    const plan = this.inputs.getPlan(planId, principal);
    const link = this.approvals.link(planId, principal);
    if (!link || this.ledger.mode === "mock") return plan;
    const ownerIdentity = this.inputs.taskBinding(
      plan.planSnapshot.taskId,
      principal,
    ).ownerIdentity;
    const owner = this.config.sessions.find(
      (s) => s.canonicalIdentity === ownerIdentity && s.role === "supervisor",
    );
    if (!owner)
      throw new AppError(
        "DEPENDENCY_UNAVAILABLE",
        "Approval signer is unavailable.",
        true,
      );
    const operation = await this.transactions.reconcile(
      this.operations.getOwned(link.operationId, ownerIdentity),
      owner,
    );
    if (operation.status !== "VALID") {
      return {
        ...plan,
        status: "PendingApproval",
        ...(operation.status !== "INVALID"
          ? { operationId: operation.operationId }
          : {}),
      };
    }
    const approval = await this.approval(link.approvalId, principal);
    this.approvals.markApproved(planId);
    const result: Plan = {
      ...plan,
      status: "Approved",
      approvalId: approval.approvalId,
    };
    delete result.operationId;
    const issue = this.operations.latest(
      ownerIdentity,
      "IssuePermit",
      approval.approvalId,
    );
    let exposePermit = true;
    if (issue) {
      const checked = await this.transactions.reconcile(issue, owner);
      exposePermit = checked.status === "VALID";
      if (["UNKNOWN", "PENDING"].includes(checked.status))
        result.operationId = checked.operationId;
    }
    if (approval.permitId && exposePermit)
      result.permitId = (
        await this.permit(approval.permitId, principal)
      ).permitId;
    return result;
  }
  async approve(
    planId: string,
    approvalId: string,
    principal: Principal,
    reply: FastifyReply,
  ) {
    this.ready();
    const plan = this.inputs.getPlan(planId, principal);
    const payload = {
      approvalId,
      grantId: plan.planSnapshot.grantId,
      planSnapshot: plan.planSnapshot,
      planHash: plan.planHash,
    };
    const begun = await this.transactions.prepare(
      principal,
      {
        ownerIdentity: principal.canonicalIdentity,
        action: "ApprovePlan",
        businessKey: approvalId,
        parameterHash: fingerprint(payload),
        resourceType: "Approval",
        resourceId: approvalId,
      },
      payload,
      async () => {
        await this.revalidateGrant(plan.planSnapshot, principal);
      },
      (retryOf) =>
        this.approvals.reserve(planId, approvalId, principal, retryOf, true),
    );
    return this.transactions.run(
      principal,
      begun,
      reply,
      (beforeBroadcast) =>
        this.ledger.supervisor.submit(
          { ...principal, role: "supervisor" },
          "ApprovePlan",
          payload,
          { beforeBroadcast },
        ),
      async () => {
        await this.plan(planId, principal);
        return this.approval(approvalId, principal);
      },
      async (raw) => {
        const result = this.checkedApproval(raw, plan, approvalId, principal);
        await this.plan(planId, principal);
        return result;
      },
    );
  }
  async issue(approvalId: string, principal: Principal, reply: FastifyReply) {
    this.ready();
    const plan = this.approvals.planForApproval(approvalId, principal);
    await this.approval(approvalId, principal);
    const payload = { approvalId };
    const begun = await this.transactions.prepare(
      principal,
      {
        ownerIdentity: principal.canonicalIdentity,
        action: "IssuePermit",
        businessKey: approvalId,
        parameterHash: fingerprint(payload),
        resourceType: "Permit",
      },
      payload,
      async () => {
        const current = await this.approval(approvalId, principal);
        if (current.permitId) await this.permit(current.permitId, principal);
        else await this.revalidateGrant(current.planSnapshot, principal);
      },
    );
    return this.transactions.run(
      principal,
      begun,
      reply,
      (beforeBroadcast) =>
        this.ledger.supervisor.submit(
          { ...principal, role: "supervisor" },
          "IssuePermit",
          payload,
          { beforeBroadcast },
        ),
      async () => {
        await this.plan(plan.planId, principal);
        return this.approvalPermit(approvalId, principal);
      },
      async () => {
        await this.plan(plan.planId, principal);
        return this.approvalPermit(approvalId, principal);
      },
    );
  }
  async revoke(permitId: string, principal: Principal, reply: FastifyReply) {
    this.ready();
    await this.permit(permitId, principal);
    const payload = { permitId };
    const begun = await this.transactions.prepare(
      principal,
      {
        ownerIdentity: principal.canonicalIdentity,
        action: "RevokePermit",
        businessKey: permitId,
        parameterHash: fingerprint(payload),
        resourceType: "Permit",
        resourceId: permitId,
      },
      payload,
      async () => {
        const current = await this.permit(permitId, principal);
        if (current.status === "Consumed")
          throw new AppError(
            "INVALID_STATE",
            "Consumed permit cannot be revoked.",
          );
      },
    );
    return this.transactions.run(
      principal,
      begun,
      reply,
      (beforeBroadcast) =>
        this.ledger.supervisor.submit(
          { ...principal, role: "supervisor" },
          "RevokePermit",
          payload,
          { beforeBroadcast },
        ),
      () => this.permit(permitId, principal),
      () => this.permit(permitId, principal),
    );
  }
}
