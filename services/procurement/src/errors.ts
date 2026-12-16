export type ErrorCode =
  | "INVALID_ARGUMENT"
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "IDENTITY_MISMATCH"
  | "NOT_FOUND"
  | "IDEMPOTENCY_CONFLICT"
  | "INVALID_STATE"
  | "PLAN_MISMATCH"
  | "GRANT_REVOKED"
  | "PERMIT_REVOKED"
  | "PERMIT_CONSUMED"
  | "BUDGET_EXCEEDED"
  | "PAYLOAD_TOO_LARGE"
  | "DEPENDENCY_UNAVAILABLE"
  | "INTERNAL_ERROR";

const statuses: Record<ErrorCode, number> = {
  INVALID_ARGUMENT: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  IDENTITY_MISMATCH: 403,
  NOT_FOUND: 404,
  IDEMPOTENCY_CONFLICT: 409,
  INVALID_STATE: 409,
  PLAN_MISMATCH: 409,
  GRANT_REVOKED: 409,
  PERMIT_REVOKED: 409,
  PERMIT_CONSUMED: 409,
  BUDGET_EXCEEDED: 409,
  PAYLOAD_TOO_LARGE: 413,
  DEPENDENCY_UNAVAILABLE: 503,
  INTERNAL_ERROR: 500,
};

export class AppError extends Error {
  readonly statusCode: number;
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.statusCode = statuses[code];
  }
}

export function unavailable(): never {
  throw new AppError(
    "DEPENDENCY_UNAVAILABLE",
    "This operation is not connected yet; no ledger transaction was submitted.",
    true,
  );
}
