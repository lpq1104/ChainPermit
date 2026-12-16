import { createHash } from "node:crypto";
import type { FastifyReply } from "fastify";
import type { Principal } from "../config.js";
import {
  consumeSchema,
  executionPairSchema,
  orderSchema,
  grantSchema,
  parseInput,
  planDigest,
  type ConsumptionInput,
} from "../domain/inputs.js";
import { AppError, unavailable } from "../errors.js";
import type { createLedgerBoundary, Query } from "../ledger.js";
import { fingerprint, type OperationRepository } from "../operations.js";
import type { InputRepository } from "../repositories/inputs.js";
import type { AuthorizationService } from "./authorization.js";
import { Transactions } from "./transactions.js";

const digest = (...values: (string | number)[]) =>
  createHash("sha256").update(JSON.stringify(values)).digest("hex");
export class ExecutionService {
  private readonly transactions: Transactions;
  constructor(
    private readonly ledger: ReturnType<typeof createLedgerBoundary>,
    private readonly operations: OperationRepository,
    private readonly inputs: InputRepository,
    private readonly authorization: AuthorizationService,
  ) {
    this.transactions = new Transactions(ledger, operations);
  }
  private read(principal: Principal, method: Query, payload: unknown) {
    const query =
      principal.role === "agent"
        ? this.ledger.agent.evaluate(
            { ...principal, role: "agent" },
            method,
            payload,
          )
        : this.ledger.supervisor.evaluate(
            { ...principal, role: "supervisor" },
            method,
            payload,
          );
    return query.catch((error: unknown) => {
      if (error instanceof AppError && error.code === "FORBIDDEN")
        throw new AppError("NOT_FOUND", "Object not found.");
      throw error;
    });
  }
  private async checked(
    raw: unknown,
    principal: Principal,
    requestId?: string,
    executionId?: string,
  ) {
    const parsed = executionPairSchema.safeParse(raw);
    if (!parsed.success)
      throw new AppError(
        "DEPENDENCY_UNAVAILABLE",
        "Invalid execution response.",
        true,
      );
    const { execution: e, order: o } = parsed.data;
    const task = this.inputs.getTask(o.planSnapshot.taskId, principal);
    const binding = this.inputs.taskBinding(task.taskId, principal);
    const p = await this.authorization.permit(e.permitId, principal);
    const approval = await this.authorization.approval(p.approvalId, principal);
    const expectedExecution =
      "e_" + digest("CP_EXEC_V1", binding.agentIdentity, e.requestId);
    const expectedOrder = "o_" + digest("CP_ORDER_V1", expectedExecution);
    const payload = digest(
      "CP_CONSUME_V1",
      p.permitId,
      p.planHash,
      p.supplierId,
      p.amount,
      p.action,
    );
    if (
      (requestId && e.requestId !== requestId) ||
      (executionId && e.executionId !== executionId) ||
      e.executionId !== expectedExecution ||
      o.orderId !== expectedOrder ||
      e.orderId !== o.orderId ||
      o.executionId !== e.executionId ||
      e.callerIdentity !== binding.agentIdentity ||
      e.permitId !== o.permitId ||
      e.approvalId !== p.approvalId ||
      e.grantId !== p.grantId ||
      task.grantId !== e.grantId ||
      p.status !== "Consumed" ||
      p.executionId !== e.executionId ||
      e.payloadHash !== payload ||
      e.planHash !== p.planHash ||
      o.planHash !== p.planHash ||
      o.supplierId !== p.supplierId ||
      o.amount !== p.amount ||
      fingerprint(o.planSnapshot) !== fingerprint(approval.planSnapshot) ||
      planDigest(o.planSnapshot) !== o.planHash ||
      e.consumeTxId !== e.createTxId ||
      o.createTxId !== e.consumeTxId ||
      (o.status === "Confirmed") !== (o.supplierConfirmation !== null)
    )
      throw new AppError(
        "DEPENDENCY_UNAVAILABLE",
        "Execution and order associations do not agree.",
        true,
      );
    return parsed.data;
  }
  async byRequest(requestId: string, principal: Principal) {
    return this.checked(
      await this.read(principal, "QueryExecution", { requestId }),
      principal,
      requestId,
    );
  }
  async byId(executionId: string, principal: Principal) {
    return this.checked(
      await this.read(principal, "QueryExecutionById", { executionId }),
      principal,
      undefined,
      executionId,
    );
  }
  async order(orderId: string, principal: Principal) {
    const raw = orderSchema.safeParse(
      await this.read(principal, "QueryOrder", { orderId }),
    );
    if (!raw.success || raw.data.orderId !== orderId)
      throw new AppError(
        "DEPENDENCY_UNAVAILABLE",
        "Invalid order response.",
        true,
      );
    const pair = await this.byId(raw.data.executionId, principal);
    if (fingerprint(pair.order) !== fingerprint(raw.data))
      throw new AppError(
        "DEPENDENCY_UNAVAILABLE",
        "Order changed during query; query again.",
        true,
      );
    return pair.order;
  }
  private async full(input: ConsumptionInput, principal: Principal) {
    const pair = await this.byRequest(input.requestId, principal);
    const permit = await this.authorization.permit(input.permitId, principal);
    const rawGrant = grantSchema.safeParse(
      await this.read(principal, "QueryGrant", { grantId: permit.grantId }),
    );
    const binding = this.inputs.taskBinding(
      input.planSnapshot.taskId,
      principal,
    );
    if (
      !rawGrant.success ||
      rawGrant.data.grantId !== permit.grantId ||
      rawGrant.data.taskId !== input.planSnapshot.taskId ||
      rawGrant.data.principalId !== binding.ownerIdentity ||
      rawGrant.data.agentIdentity !== binding.agentIdentity ||
      pair.execution.permitId !== input.permitId ||
      pair.order.planHash !== input.planHash ||
      fingerprint(pair.order.planSnapshot) !==
        fingerprint(input.planSnapshot) ||
      rawGrant.data.budgetUsed < input.amount
    )
      throw new AppError(
        "DEPENDENCY_UNAVAILABLE",
        "Consumption result does not match original request.",
        true,
      );
    return { ...pair, permit, grant: rawGrant.data };
  }
  async recover(raw: unknown, principal: Principal) {
    return this.full(parseInput(consumeSchema, raw), principal);
  }
  async consume(raw: unknown, principal: Principal, reply: FastifyReply) {
    if (this.ledger.mode !== "real" || !this.ledger.identities)
      return unavailable();
    const input = parseInput(consumeSchema, raw);
    const parameterHash = fingerprint(input);
    const action = "ConsumePermitAndCreateOrder";
    this.operations.assertSameInput(
      principal.canonicalIdentity,
      action,
      input.requestId,
      parameterHash,
    );
    // Existing uncertain requests are reconciled before current-state checks.
    const previous = this.operations.latest(
      principal.canonicalIdentity,
      action,
      input.requestId,
    );
    if (!previous) {
      const permit = await this.authorization.permit(input.permitId, principal);
      const approval = await this.authorization.approval(
        permit.approvalId,
        principal,
      );
      if (
        input.planHash !== permit.planHash ||
        input.supplierId !== permit.supplierId ||
        input.amount !== permit.amount ||
        planDigest(input.planSnapshot) !== input.planHash ||
        fingerprint(input.planSnapshot) !== fingerprint(approval.planSnapshot)
      )
        throw new AppError(
          "PLAN_MISMATCH",
          "Consumption does not match approved snapshot.",
        );
    }
    const begun = await this.transactions.prepare(
      principal,
      {
        ownerIdentity: principal.canonicalIdentity,
        action,
        businessKey: input.requestId,
        parameterHash,
        requestId: input.requestId,
        resourceType: "Execution",
        resourceId:
          "e_" +
          digest("CP_EXEC_V1", principal.canonicalIdentity, input.requestId),
      },
      input,
      async () => {
        try {
          await this.full(input, principal);
          return;
        } catch (error) {
          if (!(error instanceof AppError) || error.code !== "NOT_FOUND")
            throw error;
        }
        const current = await this.authorization.permit(
          input.permitId,
          principal,
        );
        if (current.status === "Consumed")
          throw new AppError(
            "PERMIT_CONSUMED",
            "Permit was consumed by another request.",
          );
        if (current.status !== "Active")
          throw new AppError(
            "PERMIT_REVOKED",
            "Permit was revoked after invalid attempt.",
          );
        const approval = await this.authorization.approval(
          current.approvalId,
          principal,
        );
        if (
          fingerprint(approval.planSnapshot) !==
            fingerprint(input.planSnapshot) ||
          current.planHash !== input.planHash ||
          current.amount !== input.amount ||
          current.supplierId !== input.supplierId
        )
          throw new AppError(
            "PLAN_MISMATCH",
            "Original approved scope changed.",
          );
        await this.authorization.revalidateGrant(input.planSnapshot, principal);
      },
    );
    return this.transactions.run(
      principal,
      begun,
      reply,
      (beforeBroadcast) =>
        this.ledger.agent.submit(
          { ...principal, role: "agent" },
          action,
          input,
          { beforeBroadcast },
        ),
      () => this.full(input, principal),
      () => this.full(input, principal),
    );
  }
}
