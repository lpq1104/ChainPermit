import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { z } from "zod";
import { AppError } from "./errors.js";
import type { CommitResult } from "./ledger.js";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,96}$/);
const beginSchema = z.strictObject({
  ownerIdentity: z.string().min(1),
  action: z.enum([
    "CreateGrant",
    "RevokeGrant",
    "ApprovePlan",
    "IssuePermit",
    "RevokePermit",
    "ConsumePermitAndCreateOrder",
    "RegisterEvidence",
  ]),
  businessKey: id,
  parameterHash: z.string().regex(/^[a-f0-9]{64}$/),
  resourceType: z
    .enum(["Grant", "Approval", "Permit", "Execution", "Order", "Evidence"])
    .optional(),
  resourceId: id.optional(),
  requestId: id.optional(),
  payload: z.unknown().optional(),
});
export type BeginOperation = z.infer<typeof beginSchema>;
export interface Operation {
  operationId: string;
  status: "PENDING" | "UNKNOWN" | "VALID" | "INVALID";
  createdAt: string;
  updatedAt: string;
  txId?: string;
  validationCode?: string;
  resourceType?: string;
  resourceId?: string;
  requestId?: string;
  error?: { code: string; message: string; retryable: boolean };
}
export interface RecoveryRecord {
  operation: Operation;
  ownerIdentity: string;
  action: BeginOperation["action"];
  businessKey: string;
  parameterHash: string;
  payload: unknown;
  protocol: number;
  syncPending: boolean;
  notSubmitted: boolean;
  preparedTransaction?: Uint8Array | undefined;
}
export const retryableValidationCodes = new Set([
  "MVCC_READ_CONFLICT",
  "PHANTOM_READ_CONFLICT",
]);

type Row = Record<string, SQLOutputValue>;
function output(row: Row): Operation {
  const value: Operation = {
    operationId: String(row.operation_id),
    status: row.status as Operation["status"],
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
  const names = {
    tx_id: "txId",
    validation_code: "validationCode",
    resource_type: "resourceType",
    resource_id: "resourceId",
    request_id: "requestId",
  } as const;
  for (const [column, field] of Object.entries(names)) {
    if (typeof row[column] === "string") value[field] = row[column];
  }
  if (typeof row.error_json === "string")
    value.error = JSON.parse(row.error_json) as NonNullable<Operation["error"]>;
  return value;
}

// Hash canonical, already validated request input, never credentials.
// This is an operation input fingerprint, NOT planHash/payloadHash.
export function fingerprint(input: unknown): string {
  function canonical(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonical);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, child]) => [key, canonical(child)]),
      );
    }
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isSafeInteger(value))
    )
      return value;
    throw new AppError(
      "INVALID_ARGUMENT",
      "Operation input must be validated JSON.",
    );
  }
  return createHash("sha256")
    .update(JSON.stringify(canonical(input)))
    .digest("hex");
}

export class OperationRepository {
  constructor(private readonly db: DatabaseSync) {}

  begin(
    raw: BeginOperation,
    // Synchronous local SQL only; never send a transaction or perform network I/O here.
    beforeCommit?: (operation: Operation) => void,
    retryOf?: string,
  ): { operation: Operation; replayed: boolean } {
    const parsed = beginSchema.safeParse(raw);
    if (!parsed.success)
      throw new AppError("INVALID_ARGUMENT", "Invalid operation metadata.");
    const input = parsed.data;
    if (
      input.payload !== undefined &&
      fingerprint(input.payload) !== input.parameterHash
    )
      throw new AppError(
        "INVALID_ARGUMENT",
        "Operation payload fingerprint mismatch.",
      );
    this.db.exec("BEGIN IMMEDIATE");
    let committed = false;
    try {
      const previous = this.db
        .prepare(
          `SELECT * FROM operations
        WHERE owner_identity=? AND action=? AND business_key=? ORDER BY rowid DESC`,
        )
        .all(input.ownerIdentity, input.action, input.businessKey);
      if (previous.some((row) => row.parameter_hash !== input.parameterHash)) {
        throw new AppError(
          "IDEMPOTENCY_CONFLICT",
          "Original operation input differs.",
        );
      }
      const active = previous.find((row) => row.status !== "INVALID");
      if (active) {
        // Only a durably recorded, definitely-not-broadcast failure may be
        // retried by an explicit same-input call. Never infer this from 404.
        if (active.not_submitted === 1 && active.tx_id === null) {
          this.db
            .prepare(
              `UPDATE operations SET status='PENDING',not_submitted=0,error_json=NULL,updated_at=? WHERE operation_id=?`,
            )
            .run(new Date().toISOString(), String(active.operation_id));
          const operation = this.getOwned(
            String(active.operation_id),
            input.ownerIdentity,
          );
          beforeCommit?.(operation);
          this.db.exec("COMMIT");
          committed = true;
          return { operation, replayed: false };
        }
        beforeCommit?.(output(active));
        this.db.exec("COMMIT");
        committed = true;
        return { operation: output(active), replayed: true };
      }
      const last = previous[0];
      if (
        last &&
        (last.operation_id !== retryOf ||
          last.status !== "INVALID" ||
          !retryableValidationCodes.has(String(last.validation_code)))
      )
        throw new AppError(
          "INVALID_STATE",
          "Reconcile the invalid attempt before retrying.",
        );
      const operationId = "op_" + randomUUID().replaceAll("-", "_");
      const now = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO operations(operation_id,owner_identity,action,business_key,
        parameter_hash,status,resource_type,resource_id,request_id,created_at,updated_at,input_json,submission_protocol)
        VALUES(?,?,?,?,?,'PENDING',?,?,?,?,?,?,?)`,
        )
        .run(
          operationId,
          input.ownerIdentity,
          input.action,
          input.businessKey,
          input.parameterHash,
          input.resourceType ?? null,
          input.resourceId ?? null,
          input.requestId ?? null,
          now,
          now,
          input.payload === undefined ? null : JSON.stringify(input.payload),
          input.payload === undefined ? 0 : 1,
        );
      beforeCommit?.(this.getOwned(operationId, input.ownerIdentity));
      this.db.exec("COMMIT");
      committed = true;
      return {
        operation: this.getOwned(operationId, input.ownerIdentity),
        replayed: false,
      };
    } catch (error) {
      if (!committed) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getOwned(operationId: string, ownerIdentity: string): Operation {
    const row = this.db
      .prepare(
        "SELECT * FROM operations WHERE operation_id=? AND owner_identity=?",
      )
      .get(operationId, ownerIdentity);
    if (!row) throw new AppError("NOT_FOUND", "Operation not found.");
    return output(row);
  }
  assertSameInput(
    ownerIdentity: string,
    action: string,
    businessKey: string,
    parameterHash: string,
  ): void {
    const rows = this.db
      .prepare(
        "SELECT parameter_hash FROM operations WHERE owner_identity=? AND action=? AND business_key=?",
      )
      .all(ownerIdentity, action, businessKey);
    if (rows.some((row) => row.parameter_hash !== parameterHash))
      throw new AppError(
        "IDEMPOTENCY_CONFLICT",
        "Original operation input differs.",
      );
  }
  latest(
    ownerIdentity: string,
    action: string,
    businessKey: string,
  ): Operation | undefined {
    const row = this.db
      .prepare(
        "SELECT * FROM operations WHERE owner_identity=? AND action=? AND business_key=? ORDER BY rowid DESC LIMIT 1",
      )
      .get(ownerIdentity, action, businessKey);
    return row ? output(row) : undefined;
  }

  attachTransaction(
    operationId: string,
    ownerIdentity: string,
    txId: string,
    preparedTransaction?: Uint8Array,
  ): void {
    if (!txId.trim())
      throw new AppError("INVALID_ARGUMENT", "Missing transaction ID.");
    const result = this.db
      .prepare(
        `UPDATE operations SET tx_id=?,prepared_transaction=COALESCE(prepared_transaction,?),updated_at=?
      WHERE operation_id=? AND owner_identity=? AND status IN ('PENDING','UNKNOWN')
      AND (tx_id IS NULL OR tx_id=?)
      AND (prepared_transaction IS NULL OR prepared_transaction IS ?)`,
      )
      .run(
        txId,
        preparedTransaction ?? null,
        new Date().toISOString(),
        operationId,
        ownerIdentity,
        txId,
        preparedTransaction ?? null,
      );
    if (!result.changes)
      throw new AppError(
        "INVALID_STATE",
        "Cannot replace transaction or final state.",
      );
  }

  markUnknown(operationId: string, ownerIdentity: string): void {
    const result = this.db
      .prepare(
        `UPDATE operations SET status='UNKNOWN',updated_at=?
      WHERE operation_id=? AND owner_identity=? AND status IN ('PENDING','UNKNOWN')`,
      )
      .run(new Date().toISOString(), operationId, ownerIdentity);
    if (!result.changes)
      throw new AppError(
        "INVALID_STATE",
        "Cannot change final operation state.",
      );
  }

  recordNotSubmittedFailure(
    operationId: string,
    ownerIdentity: string,
    error: AppError,
  ): void {
    const changed = this.db
      .prepare(
        `UPDATE operations SET status='PENDING',not_submitted=1,
      error_json=?,updated_at=? WHERE operation_id=? AND owner_identity=? AND tx_id IS NULL
      AND status IN ('PENDING','UNKNOWN')`,
      )
      .run(
        JSON.stringify({
          code: error.code,
          message: error.message,
          retryable: error.retryable,
        }),
        new Date().toISOString(),
        operationId,
        ownerIdentity,
      );
    if (!changed.changes)
      throw new AppError(
        "INVALID_STATE",
        "Cannot mark a broadcast transaction as not submitted.",
      );
  }

  // Internal Gateway observer. No HTTP endpoint accepts
  // commit status, validationCode or txId from the caller.
  recordCommit(
    operationId: string,
    ownerIdentity: string,
    result: Exclude<CommitResult, { status: "UNKNOWN" }>,
  ): void {
    if (
      !result.txId.trim() ||
      (result.status === "VALID" && result.validationCode !== "VALID") ||
      (result.status === "INVALID" &&
        (!result.validationCode || result.validationCode === "VALID"))
    ) {
      throw new AppError("INVALID_ARGUMENT", "Invalid commit observation.");
    }
    const changed = this.db
      .prepare(
        `UPDATE operations SET status=?,validation_code=?,updated_at=?
      WHERE operation_id=? AND owner_identity=? AND tx_id=? AND status IN ('PENDING','UNKNOWN')`,
      )
      .run(
        result.status,
        result.validationCode,
        new Date().toISOString(),
        operationId,
        ownerIdentity,
        result.txId,
      );
    if (!changed.changes) {
      const current = this.getOwned(operationId, ownerIdentity);
      if (
        current.txId === result.txId &&
        current.status === result.status &&
        current.validationCode === result.validationCode
      )
        return;
      throw new AppError(
        "INVALID_STATE",
        "Commit does not match the pending transaction.",
      );
    }
  }

  recoverInterrupted(): number {
    // A protocol-1 row without txId could not have passed the durable broadcast
    // gate. This method is called only at startup, after exclusive DB ownership.
    const safe = this.db
      .prepare(
        `SELECT * FROM operations WHERE status IN ('PENDING','UNKNOWN')
      AND tx_id IS NULL AND submission_protocol=1 AND not_submitted=0`,
      )
      .all();
    for (const row of safe) {
      try {
        if (
          typeof row.input_json !== "string" ||
          fingerprint(JSON.parse(row.input_json)) !== row.parameter_hash
        )
          continue;
        this.recordNotSubmittedFailure(
          String(row.operation_id),
          String(row.owner_identity),
          new AppError(
            "DEPENDENCY_UNAVAILABLE",
            "Interrupted before broadcast; retry the original input explicitly.",
            true,
          ),
        );
      } catch {
        /* Unverified rows remain uncertain; never infer safety from missing IDs. */
      }
    }
    return Number(
      this.db
        .prepare(
          `UPDATE operations SET status='UNKNOWN',updated_at=? WHERE status='PENDING' AND not_submitted=0`,
        )
        .run(new Date().toISOString()).changes,
    );
  }

  recoveryRecord(operationId: string, ownerIdentity: string): RecoveryRecord {
    this.getOwned(operationId, ownerIdentity);
    const row = this.db
      .prepare(
        "SELECT * FROM operations WHERE operation_id=? AND owner_identity=?",
      )
      .get(operationId, ownerIdentity)!;
    return {
      operation: output(row),
      ownerIdentity: String(row.owner_identity),
      action: row.action as BeginOperation["action"],
      businessKey: String(row.business_key),
      parameterHash: String(row.parameter_hash),
      payload:
        typeof row.input_json === "string"
          ? (JSON.parse(row.input_json) as unknown)
          : undefined,
      protocol: Number(row.submission_protocol),
      syncPending: row.sync_pending === 1,
      notSubmitted: row.not_submitted === 1,
      preparedTransaction:
        row.prepared_transaction instanceof Uint8Array
          ? row.prepared_transaction
          : undefined,
    };
  }
  recoveryBatch(limit: number): RecoveryRecord[] {
    const rows = this.db
      .prepare(
        `SELECT operation_id,owner_identity FROM operations
      WHERE status='UNKNOWN' OR (status='VALID' AND sync_pending=1)
      ORDER BY COALESCE(recovery_checked_at,''),created_at,rowid LIMIT ?`,
      )
      .all(limit);
    return rows.map((row) =>
      this.recoveryRecord(String(row.operation_id), String(row.owner_identity)),
    );
  }
  recoveryChecked(
    operationId: string,
    ownerIdentity: string,
    done: boolean,
    message?: string,
  ): void {
    this.db
      .prepare(
        `UPDATE operations SET recovery_checked_at=?,sync_pending=CASE WHEN ?=1 AND status='VALID' THEN 0 ELSE sync_pending END,
      error_json=? WHERE operation_id=? AND owner_identity=?`,
      )
      .run(
        new Date().toISOString(),
        done ? 1 : 0,
        message
          ? JSON.stringify({
              code: "DEPENDENCY_UNAVAILABLE",
              message,
              retryable: true,
            })
          : null,
        operationId,
        ownerIdentity,
      );
  }

  listUnresolved(): Operation[] {
    return this.db
      .prepare(
        `SELECT * FROM operations WHERE status IN ('PENDING','UNKNOWN') ORDER BY created_at`,
      )
      .all()
      .map(output);
  }
}
