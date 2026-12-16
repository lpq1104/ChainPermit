import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import type { Principal } from "../config.js";
import {
  grantSchema,
  businessId,
  parseInput,
  type Grant,
} from "../domain/inputs.js";
import { AppError, unavailable } from "../errors.js";
import type { createLedgerBoundary } from "../ledger.js";
import {
  fingerprint,
  type Operation,
  type OperationRepository,
} from "../operations.js";
import type { InputRepository } from "../repositories/inputs.js";

const grantInput = z.strictObject({
  grantId: businessId,
  taskId: businessId,
  agentIdentity: z.string().min(1).max(4096),
  allowedSuppliers: z
    .array(businessId)
    .min(1)
    .max(20)
    .refine((ids) => new Set(ids).size === ids.length),
  allowedActions: z.tuple([z.literal("CREATE_ORDER")]),
  budgetLimit: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  policyVersion: z.literal("v1"),
});
type Ledger = ReturnType<typeof createLedgerBoundary>;
function pending(reply: FastifyReply, operation: Operation) {
  return reply.code(202).send({
    ok: false,
    error: {
      code: "COMMIT_TIMEOUT",
      message: "Transaction outcome is pending; query the original operation.",
      retryable: true,
    },
    transaction: {
      ...(operation.txId ? { txId: operation.txId } : {}),
      status: "UNKNOWN",
    },
    recovery: { operationId: operation.operationId },
  });
}
export function registerGrantRoutes(
  app: FastifyInstance,
  inputs: InputRepository,
  operations: OperationRepository,
  ledger: Ledger,
) {
  async function query(grantId: string, principal: Principal): Promise<Grant> {
    const task = inputs.getTaskByGrant(grantId, principal);
    const binding = inputs.taskBinding(task.taskId, principal);
    const raw =
      principal.role === "supervisor"
        ? await ledger.supervisor.evaluate(
            { ...principal, role: "supervisor" },
            "QueryGrant",
            { grantId },
          )
        : await ledger.agent.evaluate(
            { ...principal, role: "agent" },
            "QueryGrant",
            { grantId },
          );
    const result = grantSchema.safeParse(raw);
    if (
      !result.success ||
      result.data.grantId !== grantId ||
      result.data.taskId !== task.taskId ||
      result.data.budgetLimit !== task.budgetLimit ||
      result.data.principalId !== binding.ownerIdentity ||
      result.data.agentIdentity !== binding.agentIdentity
    )
      throw new AppError(
        "DEPENDENCY_UNAVAILABLE",
        "Grant response does not match the bound task.",
        true,
      );
    return result.data;
  }
  async function write(
    principal: Principal,
    action: "CreateGrant" | "RevokeGrant",
    grantId: string,
    payload: unknown,
    reply: FastifyReply,
  ) {
    if (ledger.mode !== "real" || !ledger.identities) return unavailable();
    const ownerIdentity = principal.canonicalIdentity;
    const begun = operations.begin({
      ownerIdentity,
      action,
      businessKey: grantId,
      parameterHash: fingerprint(payload),
      resourceType: "Grant",
      resourceId: grantId,
    });
    let operation = begun.operation;
    if (begun.replayed) {
      if (operation.status === "UNKNOWN" || operation.status === "PENDING") {
        if (operation.txId) {
          const status = await ledger.supervisor
            .checkCommit({ ...principal, role: "supervisor" }, operation.txId)
            .catch(() => ({
              status: "UNKNOWN" as const,
              txId: operation.txId!,
            }));
          if (status.status !== "UNKNOWN")
            operations.recordCommit(
              operation.operationId,
              ownerIdentity,
              status.status === "VALID" ? { ...status, data: null } : status,
            );
          operation = operations.getOwned(operation.operationId, ownerIdentity);
        }
        if (["PENDING", "UNKNOWN"].includes(operation.status))
          return pending(reply, operation);
      }
      if (operation.status === "VALID")
        return {
          ok: true,
          data: await query(grantId, principal),
          replayed: true,
          originalTxId: operation.txId,
        };
      return reply.code(409).send({
        ok: false,
        operationId: operation.operationId,
        error: {
          code: "COMMIT_INVALID",
          message:
            "Original transaction was invalid; reconcile before retrying.",
          retryable: false,
        },
        transaction: {
          txId: operation.txId,
          status: "INVALID",
          validationCode: operation.validationCode,
        },
      });
    }
    try {
      const result = await ledger.supervisor.submit(
        { ...principal, role: "supervisor" },
        action,
        payload,
        {
          beforeBroadcast(txId) {
            operations.attachTransaction(
              operation.operationId,
              ownerIdentity,
              txId,
            );
          },
        },
      );
      if (result.status === "UNKNOWN") {
        operations.markUnknown(operation.operationId, ownerIdentity);
        return pending(
          reply,
          operations.getOwned(operation.operationId, ownerIdentity),
        );
      }
      operations.recordCommit(operation.operationId, ownerIdentity, result);
      if (result.status === "INVALID")
        return reply.code(409).send({
          ok: false,
          operationId: operation.operationId,
          error: {
            code: "COMMIT_INVALID",
            message: "Transaction was invalid.",
            retryable: false,
          },
          transaction: {
            txId: result.txId,
            status: "INVALID",
            validationCode: result.validationCode,
          },
        });
      const checked = grantSchema.safeParse(result.data);
      if (!checked.success || checked.data.grantId !== grantId)
        throw new AppError(
          "INTERNAL_ERROR",
          "Committed result requires reconciliation; query the operation.",
        );
      return {
        ok: true,
        data: checked.data,
        operationId: operation.operationId,
        transaction: {
          txId: result.txId,
          status: "VALID",
          validationCode: "VALID",
        },
      };
    } catch (error) {
      const safe =
        error instanceof AppError
          ? error
          : new AppError("INTERNAL_ERROR", "Operation could not be completed.");
      const current = operations.getOwned(operation.operationId, ownerIdentity);
      if (!current.txId)
        operations.recordNotSubmittedFailure(
          operation.operationId,
          ownerIdentity,
          safe,
        );
      else if (["PENDING", "UNKNOWN"].includes(current.status)) {
        operations.markUnknown(operation.operationId, ownerIdentity);
        return pending(
          reply,
          operations.getOwned(operation.operationId, ownerIdentity),
        );
      }
      return reply.code(safe.statusCode).send({
        ok: false,
        operationId: operation.operationId,
        error: {
          code: safe.code,
          message: safe.message,
          retryable: safe.retryable,
        },
      });
    }
  }
  app.post(
    "/api/v1/grants",
    { config: { roles: ["supervisor"] } },
    async (request, reply) => {
      // Keep disconnected mock behavior explicit; no mock authorizations or txIds.
      if (ledger.mode !== "real" || !ledger.identities) return unavailable();
      const input = parseInput(grantInput, request.body);
      const principal = request.principal!;
      const task = inputs.getTask(input.taskId, principal);
      const binding = inputs.taskBinding(input.taskId, principal);
      if (
        input.grantId !== task.grantId ||
        input.budgetLimit !== task.budgetLimit ||
        input.agentIdentity !== binding.agentIdentity
      )
        throw new AppError(
          "PLAN_MISMATCH",
          "Grant does not match task and bound agent.",
        );
      if (
        input.allowedSuppliers.some(
          (id) => !ledger.identities!.supplierIds.includes(id),
        )
      )
        throw new AppError("INVALID_ARGUMENT", "Unknown supplier mapping.");
      return write(
        principal,
        "CreateGrant",
        input.grantId,
        { ...input, allowedSuppliers: [...input.allowedSuppliers].sort() },
        reply,
      );
    },
  );
  app.get<{ Params: { grantId: string } }>(
    "/api/v1/grants/:grantId",
    { config: { roles: ["supervisor", "agent"] } },
    async (request) => ({
      ok: true,
      data: await query(request.params.grantId, request.principal!),
    }),
  );
  app.post<{ Params: { grantId: string } }>(
    "/api/v1/grants/:grantId/revoke",
    { config: { roles: ["supervisor"] } },
    async (request, reply) => {
      if (ledger.mode !== "real" || !ledger.identities) return unavailable();
      parseInput(z.strictObject({}), request.body ?? {});
      inputs.getTaskByGrant(request.params.grantId, request.principal!);
      return write(
        request.principal!,
        "RevokeGrant",
        request.params.grantId,
        { grantId: request.params.grantId },
        reply,
      );
    },
  );
}
