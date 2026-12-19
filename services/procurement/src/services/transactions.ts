import type { FastifyReply } from "fastify";
import type { Principal } from "../config.js";
import { AppError } from "../errors.js";
import type { createLedgerBoundary, CommitResult } from "../ledger.js";
import {
  retryableValidationCodes,
  type BeginOperation,
  type OperationRepository,
  type Operation,
} from "../operations.js";

export class Transactions {
  constructor(
    private readonly ledger: ReturnType<typeof createLedgerBoundary>,
    private readonly operations: OperationRepository,
  ) {}
  async prepare(
    principal: Principal,
    input: BeginOperation,
    payload: unknown,
    validateRetry: () => Promise<void>,
    reserve?: (retryOf?: string) => { operation: Operation; replayed: boolean },
  ) {
    if (principal.canonicalIdentity !== input.ownerIdentity)
      throw new AppError("IDENTITY_MISMATCH", "Operation signer mismatch.");
    this.operations.assertSameInput(
      principal.canonicalIdentity,
      input.action,
      input.businessKey,
      input.parameterHash,
    );
    const latest = this.operations.latest(
      principal.canonicalIdentity,
      input.action,
      input.businessKey,
    );
    let retryOf: string | undefined;
    if (latest?.status === "INVALID") {
      if (
        !latest.validationCode ||
        !retryableValidationCodes.has(latest.validationCode)
      )
        throw new AppError(
          "INVALID_STATE",
          "This validation failure is not eligible for a new attempt.",
        );
      await validateRetry();
      retryOf = latest.operationId;
    }
    return reserve
      ? reserve(retryOf)
      : this.operations.begin({ ...input, payload }, undefined, retryOf);
  }
  async reconcile(
    operation: Operation,
    principal: Principal,
  ): Promise<Operation> {
    if (["PENDING", "UNKNOWN"].includes(operation.status) && operation.txId) {
      let status = await (
        principal.role === "supervisor"
          ? this.ledger.supervisor.checkCommit(
              { ...principal, role: "supervisor" },
              operation.txId,
            )
          : this.ledger.agent.checkCommit(
              { ...principal, role: "agent" },
              operation.txId,
            )
      ).catch(() => ({ status: "UNKNOWN" as const, txId: operation.txId! }));
      const record = this.operations.recoveryRecord(
        operation.operationId,
        principal.canonicalIdentity,
      );
      if (
        status.status === "UNKNOWN" &&
        "rebroadcast" in status &&
        status.rebroadcast &&
        record.preparedTransaction
      ) {
        const bytes = record.preparedTransaction;
        const resumed =
          principal.role === "supervisor"
            ? this.ledger.supervisor.resume?.(
                { ...principal, role: "supervisor" },
                operation.txId,
                bytes,
              )
            : this.ledger.agent.resume?.(
                { ...principal, role: "agent" },
                operation.txId,
                bytes,
              );
        if (resumed)
          status = await resumed.catch(() => ({
            status: "UNKNOWN" as const,
            txId: operation.txId!,
          }));
      }
      if (status.status !== "UNKNOWN")
        this.operations.recordCommit(
          operation.operationId,
          principal.canonicalIdentity,
          status.status === "VALID" ? { ...status, data: null } : status,
        );
    }
    return this.operations.getOwned(
      operation.operationId,
      principal.canonicalIdentity,
    );
  }
  async run<T>(
    principal: Principal,
    begun: { operation: Operation; replayed: boolean },
    reply: FastifyReply,
    submit: (
      beforeBroadcast: (txId: string, preparedTransaction?: Uint8Array) => void,
    ) => Promise<CommitResult>,
    read: () => Promise<T>,
    accept: (data: unknown) => Promise<T> | T,
  ) {
    let operation = begun.operation;
    const owner = principal.canonicalIdentity;
    const pending = () =>
      reply.code(202).send({
        ok: false,
        error: {
          code: "COMMIT_TIMEOUT",
          message:
            "Original transaction is pending; do not create a new request.",
          retryable: true,
        },
        transaction: {
          status: "UNKNOWN",
          ...(operation.txId ? { txId: operation.txId } : {}),
        },
        recovery: {
          operationId: operation.operationId,
          ...(operation.requestId ? { requestId: operation.requestId } : {}),
        },
      });
    const invalid = () =>
      reply.code(409).send({
        ok: false,
        operationId: operation.operationId,
        error: {
          code: "COMMIT_INVALID",
          message: "Transaction was invalid; reconcile before another attempt.",
          retryable: false,
        },
        transaction: {
          status: "INVALID",
          txId: operation.txId,
          validationCode: operation.validationCode,
        },
      });
    if (begun.replayed) {
      operation = await this.reconcile(operation, principal);
      if (operation.status === "VALID")
        return {
          ok: true,
          data: await read(),
          replayed: true,
          originalTxId: operation.txId,
        };
      return operation.status === "INVALID" ? invalid() : pending();
    }
    try {
      const result = await submit((txId, preparedTransaction) =>
        this.operations.attachTransaction(
          operation.operationId,
          owner,
          txId,
          preparedTransaction,
        ),
      );
      if (result.status === "UNKNOWN") {
        try {
          this.operations.markUnknown(operation.operationId, owner);
        } catch (error) {
          if (
            !["VALID", "INVALID"].includes(
              this.operations.getOwned(operation.operationId, owner).status,
            )
          )
            throw error;
        }
        operation = this.operations.getOwned(operation.operationId, owner);
        if (operation.status === "VALID")
          return {
            ok: true,
            data: await read(),
            replayed: true,
            originalTxId: operation.txId,
          };
        if (operation.status === "INVALID") return invalid();
        return pending();
      }
      this.operations.recordCommit(operation.operationId, owner, result);
      operation = this.operations.getOwned(operation.operationId, owner);
      if (result.status === "INVALID") return invalid();
      const data = await accept(result.data);
      return {
        ok: true,
        data,
        operationId: operation.operationId,
        transaction: {
          txId: result.txId,
          status: "VALID",
          validationCode: "VALID",
        },
      };
    } catch (error) {
      let safe =
        error instanceof AppError
          ? error
          : new AppError(
              "INTERNAL_ERROR",
              "Operation requires reconciliation.",
            );
      operation = this.operations.getOwned(operation.operationId, owner);
      if (operation.status === "VALID")
        safe = new AppError(
          "INTERNAL_ERROR",
          "Transaction is valid; query the original resource to repair its local association.",
        );
      if (!operation.txId)
        this.operations.recordNotSubmittedFailure(
          operation.operationId,
          owner,
          safe,
        );
      else if (["PENDING", "UNKNOWN"].includes(operation.status)) {
        this.operations.markUnknown(operation.operationId, owner);
        return pending();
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
}
