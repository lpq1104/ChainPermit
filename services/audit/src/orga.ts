import { Client, credentials, status } from "@grpc/grpc-js";
import { connect, signers } from "@hyperledger/fabric-gateway";
import { z } from "zod";
import { AuditError, queries, statuses, type AuditPeer, type Query } from "./contract.ts";
import { credentialsFor, type Profile } from "./profile.ts";
import { verifyWrite } from "./transaction.ts";

// 只有链码显式的业务错误可以变成 4xx。网络异常（包括 gRPC NOT_FOUND）不是缺件。
export function translateGatewayError(error: unknown): AuditError {
  if (error instanceof AuditError) return error;
  const failure = error as { code?: number; message?: string; details?: { message: string }[] };
  if (failure?.code === status.DEADLINE_EXCEEDED) return new AuditError("DEPENDENCY_UNAVAILABLE", "QUERY_TIMEOUT");
  if (failure?.code === status.UNAVAILABLE) return new AuditError("DEPENDENCY_UNAVAILABLE", "PEER_UNAVAILABLE");
  const details = Array.isArray(failure?.details) ? failure.details.map(d => d.message) : [];
  const messages = [failure?.message, ...details];
  for (const msg of messages) {
    // 授权侧单独部署时没有订单单查入口。请求参数合法，待业务链码就绪。
    if (msg?.includes("CP_ERROR:INVALID_ARGUMENT:expected transaction and one JSON argument")) {
      return new AuditError("DEPENDENCY_UNAVAILABLE", "METHOD_NOT_DEPLOYED");
    }
    const code = msg?.match(/\bCP_ERROR:([A-Z_]+):/)?.[1];
    if (code && Object.hasOwn(statuses, code)) {
      return new AuditError(code as keyof typeof statuses);
    }
  }
  return new AuditError("DEPENDENCY_UNAVAILABLE", "GATEWAY_QUERY_FAILED");
}

export function connectOrgA(config: Profile) {
  const { profile, identity, timeout } = config;
  const { ca, certificate, key } = credentialsFor(config);
  const client = new Client(profile.peerEndpoint, credentials.createSsl(ca), {
    "grpc.ssl_target_name_override": profile.peerHostAlias,
  });
  try {
    const gateway = connect({
      client,
      identity: { mspId: profile.mspId, credentials: certificate },
      signer: signers.newPrivateKeySigner(key),
      evaluateOptions: () => ({ deadline: Date.now() + timeout }),
    });
    const network = gateway.getNetwork(profile.channel);
    const business = network.getContract(profile.chaincode);
    const transactions = new Map<string, Uint8Array>();
    const check = network.getContract("cpnetcheck");
    let verified: Promise<void> | undefined;
    async function read(contract: typeof business, method: string, args: string[]) {
      try {
        // Gateway SDK 将此字段写入 EvaluateRequest.target_organizations。
        const bytes = await contract.evaluate(method, {
          arguments: args, endorsingOrganizations: [profile.mspId],
        });
        return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
      } catch (error) {
        throw translateGatewayError(error);
      }
    }
    async function verifyIdentity() {
      const who = await read(check, "WhoAmI", []);
      const ok = z.object({
        mspId: z.literal(profile.mspId), id: z.literal(identity.canonicalIdentity),
        cpRole: z.literal("auditor"),
      }).safeParse(who);
      if (!ok.success) throw new AuditError("DEPENDENCY_UNAVAILABLE", "WHOAMI_MISMATCH");
    }
    function checkIdentity() {
      return verified ??= verifyIdentity().catch(error => {
        verified = undefined;
        // 身份检查失败永远不能转换为订单不存在。
        throw new AuditError("DEPENDENCY_UNAVAILABLE", error instanceof AuditError ? error.diagnostic : "WHOAMI_FAILED");
      });
    }
    const peer: AuditPeer & { checkIdentity: () => Promise<void> } = {
      peerAlias: profile.peerHostAlias,
      checkIdentity,
      async inspect(expected) {
        await checkIdentity();
        const raw = transactions.get(expected.txId) ?? await network.getContract("qscc").evaluate("GetTransactionByID", {
          arguments: [profile.channel, expected.txId], endorsingOrganizations: [profile.mspId],
        });
        const result = verifyWrite(raw, profile.channel, profile.chaincode, expected);
        if (transactions.size >= 512) transactions.delete(transactions.keys().next().value!);
        transactions.set(expected.txId, raw);
        return result;
      },
      async evaluate(method: Query, input) {
        if (!queries.includes(method)) throw new AuditError("FORBIDDEN");
        await checkIdentity();
        return read(business, method, [JSON.stringify(input)]);
      },
      close() {
        gateway.close();
        client.close();
      },
    };
    return peer;
  } catch (error) {
    client.close();
    throw translateGatewayError(error);
  }
}
