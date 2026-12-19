import { verify } from "node:crypto";
import { createRequire } from "node:module";
import type { Gateway, Status } from "@hyperledger/fabric-gateway";
import { z } from "zod";
import type { Principal, Role, Session } from "./config.js";
import { AppError, type ErrorCode } from "./errors.js";
import type { loadOrgP } from "./orgp.js";
import type {
  CommitObservation,
  CommitResult,
  Dependency,
  LedgerPort,
  Query,
} from "./ledger.js";

const businessErrors = new Set<ErrorCode>([
  "INVALID_ARGUMENT",
  "FORBIDDEN",
  "IDENTITY_MISMATCH",
  "NOT_FOUND",
  "IDEMPOTENCY_CONFLICT",
  "INVALID_STATE",
  "PLAN_MISMATCH",
  "GRANT_REVOKED",
  "PERMIT_REVOKED",
  "PERMIT_CONSUMED",
  "BUDGET_EXCEEDED",
]);
export function gatewayError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  const failure = error as {
    message?: string;
    details?: { message?: string }[];
  } | null;
  const messages = [
    failure?.message,
    ...(Array.isArray(failure?.details)
      ? failure.details.map((d) => d?.message)
      : []),
  ];
  for (const message of messages) {
    const code = message?.match(/\bCP_ERROR:([A-Z_]+):/)?.[1] as
      ErrorCode | undefined;
    if (code && businessErrors.has(code))
      return new AppError(code, "Ledger rejected the request.");
  }
  return new AppError(
    "DEPENDENCY_UNAVAILABLE",
    "Fabric Gateway request failed.",
    true,
  );
}
function decode(bytes: Uint8Array): unknown {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}
function observation(status: Status, txId: string): CommitObservation {
  const { peer } = createRequire(import.meta.url)(
    "@hyperledger/fabric-protos",
  ) as typeof import("@hyperledger/fabric-protos");
  if (status.transactionId !== txId || !Number.isInteger(status.code))
    return { status: "UNKNOWN", txId };
  if (status.code === 0 && status.successful)
    return { status: "VALID", txId, validationCode: "VALID" };
  if (status.code === 0 || status.successful)
    return { status: "UNKNOWN", txId };
  if (status.code === 254)
    return { status: "UNKNOWN", txId, rebroadcast: true };
  return {
    status: "INVALID",
    txId,
    validationCode:
      Object.entries(peer.TxValidationCode).find(
        ([, code]) => code === status.code,
      )?.[0] ?? `CODE_${status.code}`,
  };
}
const queries = new Set<Query>([
  "QueryGrant",
  "QueryApproval",
  "QueryPermit",
  "QueryOrder",
  "QueryExecution",
  "QueryExecutionById",
  "QueryEvidence",
]);
const supervisorWrites = new Set([
  "CreateGrant",
  "RevokeGrant",
  "ApprovePlan",
  "IssuePermit",
  "RevokePermit",
  "RegisterEvidence",
]);

export function connectOrgP(
  identities: ReturnType<typeof loadOrgP>,
  sessions: readonly Session[],
  timeout: number,
) {
  // No TLS/protobuf/SDK modules are loaded for the disconnected mock path.
  const require = createRequire(import.meta.url);
  const { Client, credentials } =
    require("@grpc/grpc-js") as typeof import("@grpc/grpc-js");
  const { connect } =
    require("@hyperledger/fabric-gateway") as typeof import("@hyperledger/fabric-gateway");
  const {
    gateway: proto,
    msp,
    common,
  } = require("@hyperledger/fabric-protos") as typeof import("@hyperledger/fabric-protos");
  const connection = identities.connection;
  const client = new Client(
    connection.peerEndpoint,
    credentials.createSsl(identities.tlsRoot),
    {
      "grpc.ssl_target_name_override": connection.peerHostAlias,
    },
  );
  const connections = new Map<
    string,
    { gateway: Gateway; verify?: Promise<void> }
  >();
  let dependency: Dependency = {
    status: "DOWN",
    message: "GATEWAY_NOT_CHECKED",
  };
  let closed = false;
  function bound(principal: Principal, role: Role) {
    if (closed)
      throw new AppError("DEPENDENCY_UNAVAILABLE", "Gateway is closed.", true);
    const signing = identities.forPrincipal(principal, role);
    let entry = connections.get(principal.canonicalIdentity);
    if (!entry) {
      const deadline = () => ({ deadline: Date.now() + timeout });
      entry = {
        gateway: connect({
          client,
          ...signing,
          evaluateOptions: deadline,
          endorseOptions: deadline,
          submitOptions: deadline,
          commitStatusOptions: deadline,
        }),
      };
      connections.set(principal.canonicalIdentity, entry);
    }
    return entry;
  }
  async function verifyIdentity(principal: Principal, role: Role) {
    const entry = bound(principal, role);
    entry.verify ??= (async () => {
      const bytes = await entry.gateway
        .getNetwork(connection.channel)
        .getContract("cpnetcheck")
        .evaluate("WhoAmI", { endorsingOrganizations: [connection.mspId] });
      const who = z
        .object({
          mspId: z.literal(connection.mspId),
          id: z.literal(principal.canonicalIdentity),
          cpRole: z.literal(role),
        })
        .safeParse(decode(bytes));
      if (!who.success)
        throw new AppError(
          "IDENTITY_MISMATCH",
          "Gateway identity verification failed.",
        );
    })().catch((error: unknown) => {
      delete entry.verify;
      throw gatewayError(error);
    });
    await entry.verify;
    return entry.gateway;
  }
  function port<R extends Role>(role: R): LedgerPort<R> {
    return {
      role,
      async evaluate(principal, method, payload) {
        try {
          if (
            !queries.has(method) ||
            (method === "QueryExecution" && role !== "agent")
          )
            throw new AppError(
              "FORBIDDEN",
              "Query is not allowed for this role.",
            );
          const gateway = await verifyIdentity(principal, role);
          const bytes = await gateway
            .getNetwork(connection.channel)
            .getContract(connection.chaincode)
            .evaluate(method, {
              arguments: [JSON.stringify(payload)],
              endorsingOrganizations: [connection.mspId],
            });
          return decode(bytes);
        } catch (error) {
          throw gatewayError(error);
        }
      },
      async submit(principal, method, payload, hooks): Promise<CommitResult> {
        let txId: string;
        let transaction;
        try {
          if (
            !(role === "supervisor"
              ? supervisorWrites.has(method)
              : method === "ConsumePermitAndCreateOrder")
          )
            throw new AppError(
              "FORBIDDEN",
              "Transaction is not allowed for this role.",
            );
          const gateway = await verifyIdentity(principal, role);
          const proposal = gateway
            .getNetwork(connection.channel)
            .getContract(connection.chaincode)
            .newProposal(method, {
              arguments: [JSON.stringify(payload)],
              endorsingOrganizations: ["OrgPMSP", "OrgSMSP"],
            });
          txId = proposal.getTransactionId();
          transaction = await proposal.endorse();
          if (transaction.getTransactionId() !== txId)
            throw new Error("Transaction identity mismatch.");
          // Decode before broadcasting so malformed proposal output cannot become a false success.
          decode(transaction.getResult());
        } catch (error) {
          throw gatewayError(error);
        }
        // Failure to persist must prevent broadcast. Do not convert this failure to UNKNOWN.
        // Persist the signed envelope before any broadcast for exact-transaction recovery.
        const signature = await identities
          .forPrincipal(principal, role)
          .signer(transaction.getDigest());
        transaction = bound(principal, role).gateway.newSignedTransaction(
          transaction.getBytes(),
          signature,
        );
        await hooks.beforeBroadcast(txId, transaction.getBytes());
        try {
          const submitted = await transaction.submit();
          const status = observation(await submitted.getStatus(), txId);
          return status.status === "VALID"
            ? { ...status, data: decode(transaction.getResult()) }
            : status;
        } catch {
          return { status: "UNKNOWN", txId };
        }
      },
      async resume(principal, txId, preparedTransaction) {
        const gateway = await verifyIdentity(principal, role);
        const prepared =
          proto.PreparedTransaction.deserializeBinary(preparedTransaction);
        const envelope = prepared.getEnvelope();
        if (!envelope || !envelope.getSignature_asU8().length)
          throw new AppError(
            "INVALID_STATE",
            "Missing original signed transaction.",
          );
        const payload = common.Payload.deserializeBinary(
          envelope.getPayload_asU8(),
        );
        const header = payload.getHeader();
        if (!header)
          throw new AppError("INVALID_STATE", "Missing transaction header.");
        const channel = common.ChannelHeader.deserializeBinary(
          header.getChannelHeader_asU8(),
        );
        const signatureHeader = common.SignatureHeader.deserializeBinary(
          header.getSignatureHeader_asU8(),
        );
        const creator = msp.SerializedIdentity.deserializeBinary(
          signatureHeader.getCreator_asU8(),
        );
        const identity = gateway.getIdentity();
        if (
          prepared.getTransactionId() !== txId ||
          channel.getTxId() !== txId ||
          channel.getChannelId() !== connection.channel ||
          creator.getMspid() !== identity.mspId ||
          !Buffer.from(creator.getIdBytes_asU8()).equals(
            Buffer.from(identity.credentials),
          )
        )
          throw new AppError(
            "IDENTITY_MISMATCH",
            "Stored transaction binding mismatch.",
          );
        if (
          !verify(
            "sha256",
            envelope.getPayload_asU8(),
            Buffer.from(identity.credentials),
            envelope.getSignature_asU8(),
          )
        )
          throw new AppError(
            "INVALID_STATE",
            "Stored transaction signature is invalid.",
          );
        const transaction = gateway.newTransaction(preparedTransaction);
        try {
          const submitted = await transaction.submit();
          return observation(await submitted.getStatus(), txId);
        } catch {
          return this.checkCommit(principal, txId);
        }
      },
      async checkCommit(principal, txId) {
        if (!/^[a-f0-9]{64}$/.test(txId))
          throw new AppError("INVALID_ARGUMENT", "Invalid transaction ID.");
        const gateway = await verifyIdentity(principal, role);
        const identity = gateway.getIdentity();
        const serialized = new msp.SerializedIdentity();
        serialized.setMspid(identity.mspId);
        serialized.setIdBytes(identity.credentials);
        const request = new proto.CommitStatusRequest();
        request.setChannelId(connection.channel);
        request.setTransactionId(txId);
        request.setIdentity(serialized.serializeBinary());
        const signed = new proto.SignedCommitStatusRequest();
        signed.setRequest(request.serializeBinary());
        try {
          return observation(
            await gateway
              .newCommit(signed.serializeBinary())
              .getStatus({ deadline: Date.now() + Math.min(timeout, 1000) }),
            txId,
          );
        } catch (error) {
          // A commit-service outage is not an absent transaction. Wait for query recovery.
          const code = (error as { code?: number }).code;
          return {
            status: "UNKNOWN",
            txId,
            ...([4, 5].includes(code ?? -1) ? { rebroadcast: true } : {}),
          };
        }
      },
    };
  }
  return {
    supervisor: port("supervisor"),
    agent: port("agent"),
    health: () => ({ ...dependency }),
    async probe(): Promise<Dependency> {
      try {
        for (const principal of sessions) {
          const entry = bound(principal, principal.role);
          delete entry.verify; // Every health probe must recheck the peer, not a cached success.
          const gateway = await verifyIdentity(principal, principal.role);
          const result = decode(
            await gateway
              .getNetwork(connection.channel)
              .getContract(connection.chaincode)
              .evaluate("ListRecords", {
                arguments: [JSON.stringify({ type: "Grant", limit: 1 })],
                endorsingOrganizations: [connection.mspId],
              }),
          );
          z.object({ items: z.array(z.unknown()), bookmark: z.string() }).parse(
            result,
          );
        }
        dependency = { status: "UP" };
      } catch {
        dependency = { status: "DOWN", message: "GATEWAY_PROBE_FAILED" };
      }
      return { ...dependency };
    },
    close() {
      if (closed) return;
      closed = true;
      for (const entry of connections.values()) entry.gateway.close();
      connections.clear();
      client.close();
      dependency = { status: "DOWN", message: "GATEWAY_CLOSED" };
    },
  };
}
