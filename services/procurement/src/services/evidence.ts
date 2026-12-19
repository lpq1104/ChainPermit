import type { FastifyReply } from "fastify";
import type { Principal } from "../config.js";
import { parseInput } from "../domain/inputs.js";
import {
  bytesHash,
  decodeEvidence,
  evidenceInputSchema,
  evidenceSchema,
  uploadSchema,
  type EvidenceInput,
} from "../domain/evidence.js";
import { AppError, unavailable } from "../errors.js";
import type { createLedgerBoundary } from "../ledger.js";
import { fingerprint, type OperationRepository } from "../operations.js";
import type { EvidenceRepository } from "../repositories/evidence.js";
import type { InputRepository } from "../repositories/inputs.js";
import type { ExecutionService } from "./executions.js";
import { Transactions } from "./transactions.js";

export class EvidenceService {
  private readonly transactions: Transactions;
  constructor(
    private readonly ledger: ReturnType<typeof createLedgerBoundary>,
    private readonly operations: OperationRepository,
    private readonly files: EvidenceRepository,
    private readonly inputs: InputRepository,
    private readonly executions: ExecutionService,
  ) {
    this.transactions = new Transactions(ledger, operations);
  }
  private async authorizedFile(evidenceId: string, principal: Principal) {
    const file = this.files.find(evidenceId);
    const order = await this.executions.order(file.orderId, principal);
    const binding = this.inputs.taskBinding(
      order.planSnapshot.taskId,
      principal,
    );
    if (file.ownerIdentity !== binding.ownerIdentity)
      throw new AppError("NOT_FOUND", "Evidence content not found.");
    return this.files.verified(evidenceId);
  }
  private async registered(input: EvidenceInput, principal: Principal) {
    let raw: unknown;
    try {
      raw =
        principal.role === "supervisor"
          ? await this.ledger.supervisor.evaluate(
              { ...principal, role: "supervisor" },
              "QueryEvidence",
              { evidenceId: input.evidenceId },
            )
          : await this.ledger.agent.evaluate(
              { ...principal, role: "agent" },
              "QueryEvidence",
              { evidenceId: input.evidenceId },
            );
    } catch (error) {
      if (error instanceof AppError && error.code === "FORBIDDEN")
        throw new AppError("NOT_FOUND", "Evidence not found.");
      throw error;
    }
    const result = evidenceSchema.safeParse(raw);
    const file = await this.authorizedFile(input.evidenceId, principal);
    if (
      !result.success ||
      result.data.registrantIdentity !== file.ownerIdentity ||
      fingerprint({
        evidenceId: result.data.evidenceId,
        orderId: result.data.orderId,
        kind: result.data.kind,
        sha256: result.data.sha256,
      }) !== fingerprint(input) ||
      file.orderId !== input.orderId ||
      file.kind !== input.kind ||
      file.sha256 !== input.sha256
    )
      throw new AppError(
        "DEPENDENCY_UNAVAILABLE",
        "Evidence bytes and ledger registration do not agree.",
        true,
      );
    return result.data;
  }
  async recover(raw: unknown, principal: Principal) {
    return this.registered(parseInput(evidenceInputSchema, raw), principal);
  }
  async download(evidenceId: string, principal: Principal) {
    const file = await this.authorizedFile(evidenceId, principal);
    await this.registered(
      {
        evidenceId,
        orderId: file.orderId,
        kind: file.kind,
        sha256: file.sha256,
      },
      principal,
    );
    return {
      evidenceId,
      contentBase64: file.content.toString("base64"),
      sha256: file.sha256,
    };
  }
  async upload(
    orderId: string,
    raw: unknown,
    principal: Principal,
    reply: FastifyReply,
  ) {
    if (this.ledger.mode !== "real" || !this.ledger.identities)
      return unavailable();
    const upload = parseInput(uploadSchema, raw);
    const content = decodeEvidence(upload.contentBase64);
    const order = await this.executions.order(orderId, principal);
    const ownerIdentity = this.inputs.taskBinding(
      order.planSnapshot.taskId,
      principal,
    ).ownerIdentity;
    if (
      principal.role !== "supervisor" ||
      principal.canonicalIdentity !== ownerIdentity
    )
      throw new AppError(
        "FORBIDDEN",
        "Only the owning supervisor can register evidence.",
      );
    const payload = {
      evidenceId: upload.evidenceId,
      orderId,
      kind: upload.kind,
      sha256: bytesHash(content),
    };
    const parameterHash = fingerprint(payload);
    this.operations.assertSameInput(
      ownerIdentity,
      "RegisterEvidence",
      payload.evidenceId,
      parameterHash,
    );
    this.files.save(payload, ownerIdentity, content);
    const begun = await this.transactions.prepare(
      principal,
      {
        ownerIdentity,
        action: "RegisterEvidence",
        businessKey: payload.evidenceId,
        parameterHash,
        resourceType: "Evidence",
        resourceId: payload.evidenceId,
      },
      payload,
      async () => {
        await this.authorizedFile(payload.evidenceId, principal);
        try {
          await this.registered(payload, principal);
        } catch (error) {
          if (!(error instanceof AppError) || error.code !== "NOT_FOUND")
            throw error;
        }
      },
    );
    return this.transactions.run(
      principal,
      begun,
      reply,
      (beforeBroadcast) =>
        this.ledger.supervisor.submit(
          { ...principal, role: "supervisor" },
          "RegisterEvidence",
          payload,
          {
            beforeBroadcast: async (txId, preparedTransaction) => {
              // Persisted bytes must still pass integrity checks immediately before broadcast.
              await this.authorizedFile(payload.evidenceId, principal);
              beforeBroadcast(txId, preparedTransaction);
            },
          },
        ),
      () => this.registered(payload, principal),
      () => this.registered(payload, principal),
    );
  }
}
