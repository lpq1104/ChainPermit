import { Transactions } from "../services/transactions.js";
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
import { fingerprint, type OperationRepository } from "../operations.js";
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
  const transactions = new Transactions(ledger, operations);
  async function write(
    principal: Principal,
    action: "CreateGrant" | "RevokeGrant",
    grantId: string,
    payload: unknown,
    reply: FastifyReply,
  ) {
    if (ledger.mode !== "real" || !ledger.identities) return unavailable();
    const begun = await transactions.prepare(
      principal,
      {
        ownerIdentity: principal.canonicalIdentity,
        action,
        businessKey: grantId,
        parameterHash: fingerprint(payload),
        resourceType: "Grant",
        resourceId: grantId,
      },
      payload,
      async () => {
        try {
          const current = await query(grantId, principal);
          if (action === "CreateGrant") {
            const original = payload as Record<string, unknown>;
            const immutable = Object.fromEntries(
              Object.keys(original).map((key) => [
                key,
                Reflect.get(current, key),
              ]),
            );
            if (fingerprint(immutable) !== fingerprint(original))
              throw new AppError(
                "IDEMPOTENCY_CONFLICT",
                "Existing Grant differs from original input.",
              );
          }
        } catch (error) {
          if (
            action === "CreateGrant" &&
            error instanceof AppError &&
            error.code === "NOT_FOUND"
          )
            return;
          throw error;
        }
      },
    );
    return transactions.run(
      principal,
      begun,
      reply,
      (beforeBroadcast) =>
        ledger.supervisor.submit(
          { ...principal, role: "supervisor" },
          action,
          payload,
          { beforeBroadcast },
        ),
      () => query(grantId, principal),
      (raw) => {
        const checked = grantSchema.safeParse(raw);
        if (!checked.success || checked.data.grantId !== grantId)
          throw new AppError(
            "INTERNAL_ERROR",
            "Committed Grant requires reconciliation.",
          );
        return checked.data;
      },
    );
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
