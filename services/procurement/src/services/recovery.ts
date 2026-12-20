import type { Config, Principal } from "../config.js";
import type { createLedgerBoundary } from "../ledger.js";
import {
  fingerprint,
  type OperationRepository,
  type RecoveryRecord,
} from "../operations.js";
import { Transactions } from "./transactions.js";

// Only the stored signed transaction may be rebroadcast; never re-endorse or allocate IDs.
export class RecoveryCoordinator {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private running: Promise<void> | undefined;
  private readonly flights = new Map<string, Promise<void>>();
  private readonly transactions: Transactions;
  constructor(
    private readonly config: Config,
    private readonly ledger: ReturnType<typeof createLedgerBoundary>,
    private readonly operations: OperationRepository,
    private readonly repair: (
      record: RecoveryRecord,
      principal: Principal,
    ) => Promise<void>,
  ) {
    this.transactions = new Transactions(ledger, operations);
  }
  start() {
    if (
      this.config.mode !== "real" ||
      !this.ledger.identities ||
      this.timer ||
      this.stopped
    )
      return;
    const schedule = () => {
      if (this.stopped) return;
      this.timer = setTimeout(() => {
        this.timer = undefined;
        void this.tick().finally(schedule);
      }, this.config.recoveryIntervalMs);
      this.timer.unref();
    };
    schedule();
  }
  async tick(): Promise<void> {
    if (this.stopped) return;
    if (this.running) return this.running;
    this.running = (async () => {
      try {
        for (const record of this.operations.recoveryBatch(
          this.config.recoveryBatchSize,
        )) {
          if (this.stopped) break;
          await this.refresh(record);
        }
      } catch {
        /* No raw errors or stored inputs in logs; the next bounded pass can retry. */
      }
    })().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }
  async refreshOwned(operationId: string, principal: Principal) {
    const record = this.operations.recoveryRecord(
      operationId,
      principal.canonicalIdentity,
    );
    if (this.config.mode === "real" && !this.stopped)
      await this.refresh(record);
    return this.operations.getOwned(operationId, principal.canonicalIdentity);
  }
  private refresh(record: RecoveryRecord): Promise<void> {
    const id = record.operation.operationId;
    const active = this.flights.get(id);
    if (active) return active;
    const promise = this.reconcile(record).finally(() => {
      this.flights.delete(id);
    });
    this.flights.set(id, promise);
    return promise;
  }
  private async reconcile(record: RecoveryRecord) {
    const { operation, ownerIdentity } = record;
    if (record.notSubmitted) return;
    const principal = this.config.sessions.find(
      (session) => session.canonicalIdentity === ownerIdentity,
    );
    try {
      if (
        !principal ||
        (record.action === "ConsumePermitAndCreateOrder"
          ? principal.role !== "agent"
          : principal.role !== "supervisor")
      )
        throw new Error("signer unavailable");
      const current = await this.transactions.reconcile(operation, principal);
      if (current.status === "INVALID") {
        this.operations.recoveryChecked(
          current.operationId,
          ownerIdentity,
          false,
        );
        return;
      }
      if (current.status !== "VALID") {
        this.operations.recoveryChecked(
          current.operationId,
          ownerIdentity,
          false,
          current.txId
            ? "Original transaction remains pending; only its stored signed envelope may be rebroadcast."
            : "No original transaction ID; retain the request for operator reconciliation.",
        );
        return;
      }
      if (!record.syncPending) return;
      if (
        record.protocol !== 1 ||
        record.payload === undefined ||
        fingerprint(record.payload) !== record.parameterHash
      )
        throw new Error("unverified stored inputs");
      const payload = record.payload as Record<string, unknown>;
      const field = (
        {
          CreateGrant: "grantId",
          RevokeGrant: "grantId",
          ApprovePlan: "approvalId",
          IssuePermit: "approvalId",
          RevokePermit: "permitId",
          ConsumePermitAndCreateOrder: "requestId",
          RegisterEvidence: "evidenceId",
        } as const
      )[record.action];
      if (
        !payload ||
        typeof payload !== "object" ||
        payload[field] !== record.businessKey
      )
        throw new Error("business key mismatch");
      await this.repair({ ...record, operation: current }, principal);
      this.operations.recoveryChecked(current.operationId, ownerIdentity, true);
    } catch {
      this.operations.recoveryChecked(
        operation.operationId,
        ownerIdentity,
        false,
        "Recovery is pending: verify signer, original inputs and authoritative ledger associations.",
      );
    }
  }
  async stop() {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    await this.running;
    await Promise.allSettled([...this.flights.values()]);
  }
}
