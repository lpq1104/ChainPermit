import type { Config, Principal, Role } from "./config.js";
import { unavailable } from "./errors.js";
import { loadOrgP, OrgPConfigurationError } from "./orgp.js";
import { connectOrgP } from "./gateway.js";

export type Query =
  | "QueryGrant"
  | "QueryApproval"
  | "QueryPermit"
  | "QueryOrder"
  | "QueryExecution"
  | "QueryExecutionById"
  | "QueryEvidence";
export type SupervisorWrite =
  | "CreateGrant"
  | "RevokeGrant"
  | "ApprovePlan"
  | "IssuePermit"
  | "RevokePermit"
  | "RegisterEvidence";
export type AgentWrite = "ConsumePermitAndCreateOrder";
export type CommitObservation =
  | { status: "VALID"; txId: string; validationCode: "VALID" }
  | { status: "INVALID"; txId: string; validationCode: string }
  | { status: "UNKNOWN"; txId: string; rebroadcast?: boolean };
export interface SubmitHooks {
  // Must durably bind this txId to the existing Operation before broadcast.
  beforeBroadcast(
    txId: string,
    preparedTransaction?: Uint8Array,
  ): void | Promise<void>;
}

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
    hooks: SubmitHooks,
  ): Promise<CommitResult>;
  resume?(
    identity: Principal & { role: R },
    txId: string,
    preparedTransaction: Uint8Array,
  ): Promise<CommitObservation>;
  checkCommit(
    identity: Principal & { role: R },
    txId: string,
  ): Promise<CommitObservation>;
}

export interface Dependency {
  status: "UP" | "DOWN" | "NOT_CONFIGURED";
  message?: string;
}

// The disconnected path is retained only for explicit mock/unconfigured mode.
function disconnectedPort<R extends Role>(role: R): LedgerPort<R> {
  return {
    role,
    async evaluate() {
      return unavailable();
    },
    async submit() {
      return unavailable();
    },
    async checkCommit() {
      return unavailable();
    },
  };
}

export function createLedgerBoundary(
  config: Pick<
    Config,
    "mode" | "sessions" | "orgpConnectionProfile" | "commitWaitMs"
  >,
) {
  let identities: ReturnType<typeof loadOrgP> | undefined;
  let diagnostic: string | undefined;
  let connected: ReturnType<typeof connectOrgP> | undefined;
  if (config.mode === "real" && config.orgpConnectionProfile) {
    try {
      identities = loadOrgP(config.orgpConnectionProfile, config.sessions);
      connected = connectOrgP(identities, config.sessions, config.commitWaitMs);
    } catch (error) {
      diagnostic =
        error instanceof OrgPConfigurationError
          ? error.diagnostic
          : "ORGP_CONFIGURATION_INVALID";
    }
  }
  return {
    mode: config.mode,
    identities,
    supervisor: connected?.supervisor ?? disconnectedPort("supervisor"),
    agent: connected?.agent ?? disconnectedPort("agent"),
    async probe(): Promise<Dependency> {
      return connected ? connected.probe() : this.health();
    },
    close() {
      connected?.close();
    },
    health(): Dependency {
      if (diagnostic) return { status: "DOWN", message: diagnostic };
      if (connected) return connected.health();
      return {
        status: "NOT_CONFIGURED",
        message:
          config.mode === "mock"
            ? "Mock boundary only; ledger operations intentionally disabled."
            : identities
              ? "OrgP signing identities verified locally; Gateway is not connected."
              : "Set ORGP_CONNECTION_PROFILE to configure OrgP signing identities.",
      };
    },
  };
}
