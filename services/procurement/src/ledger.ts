import type { Config, Principal, Role } from "./config.js";
import { unavailable } from "./errors.js";

type Query =
  | "QueryGrant"
  | "QueryApproval"
  | "QueryPermit"
  | "QueryOrder"
  | "QueryExecution"
  | "QueryExecutionById"
  | "QueryEvidence";
type SupervisorWrite =
  | "CreateGrant"
  | "RevokeGrant"
  | "ApprovePlan"
  | "IssuePermit"
  | "RevokePermit"
  | "RegisterEvidence";
type AgentWrite = "ConsumePermitAndCreateOrder";

export type CommitResult =
  | { status: "VALID"; txId: string; validationCode: "VALID"; data: unknown }
  | { status: "INVALID"; txId: string; validationCode: string }
  | { status: "UNKNOWN"; txId?: string };

export interface LedgerPort<R extends Role> {
  readonly role: R;
  evaluate(
    identity: Principal & { role: R },
    method: Query,
    payload: unknown,
  ): Promise<unknown>;
  submit(
    identity: Principal & { role: R },
    method: R extends "supervisor" ? SupervisorWrite : AgentWrite,
    payload: unknown,
  ): Promise<CommitResult>;
}

export interface Dependency {
  status: "UP" | "DOWN" | "NOT_CONFIGURED";
  message?: string;
}

// Each port has a distinct role. Phase 3 will bind it to the corresponding
// OrgP certificate/signer. No SQLite-backed counterfeit ledger is provided.
function disconnectedPort<R extends Role>(role: R): LedgerPort<R> {
  return {
    role,
    async evaluate() {
      return unavailable();
    },
    async submit() {
      return unavailable();
    },
  };
}

export function createLedgerBoundary(config: Pick<Config, "mode">) {
  return {
    mode: config.mode,
    supervisor: disconnectedPort("supervisor"),
    agent: disconnectedPort("agent"),
    health(): Dependency {
      return {
        status: "NOT_CONFIGURED",
        message:
          config.mode === "mock"
            ? "Mock boundary only; ledger operations intentionally disabled."
            : "Real Fabric Gateway and certificate signers are not integrated yet.",
      };
    },
  };
}
