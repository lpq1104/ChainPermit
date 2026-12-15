import { createHash, createPrivateKey, X509Certificate } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { AuditError } from "./contract.ts";

const moduleDir = fileURLToPath(new URL("../", import.meta.url));
const org = z.literal("OrgAMSP");
const alias = z.literal("orga-auditor");
const profileSchema = z.object({
  schemaVersion: z.literal(1), pathBase: z.literal("repo-root"),
  mspId: org, channel: z.string().min(1), chaincode: z.string().min(1),
  peerEndpoint: z.string().regex(/^(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:]+\]):\d{1,5}$/),
  peerHostAlias: z.string().regex(/^[a-zA-Z0-9.-]+$/),
  tlsCACertPath: z.string().min(1),
  identities: z.object({ auditor: z.object({
    mspId: org, alias, certPath: z.string().min(1), keyDir: z.string().min(1),
  }) }),
});
const auditorSchema = z.object({
  alias, org: z.literal("orga"), mspId: org, role: z.literal("auditor"),
  canonicalIdentity: z.string().startsWith("x509::"),
  certificateAttributes: z.object({ "cp.role": z.literal("auditor") }),
  certificateSha256: z.string().regex(/^[a-f0-9]{64}$/),
  certificatePath: z.string(), privateKeyDir: z.string(),
});

function configError(reason: string): never {
  throw new AuditError("DEPENDENCY_UNAVAILABLE", reason);
}

export function readProfile(env: NodeJS.ProcessEnv) {
  try {
    const file = resolve(moduleDir, env.ORGA_CONNECTION_PROFILE || "../../network/connections/orga.json");
    const network = resolve(dirname(file), "..");
    const root = dirname(network);
    const profile = profileSchema.parse(JSON.parse(readFileSync(file, "utf8")));
    const auditor = profile.identities.auditor;
    const map = z.object({
      schemaVersion: z.literal(1), channel: z.literal(profile.channel),
      identities: z.array(z.looseObject({ alias: z.string() })),
    }).parse(JSON.parse(readFileSync(resolve(network, "identities/identity-map.json"), "utf8")));
    const matches = map.identities.filter(v => v.alias === auditor.alias);
    if (matches.length !== 1) configError("IDENTITY_MAP_MISMATCH");
    const identity = auditorSchema.parse(matches[0]);
    const port = Number(profile.peerEndpoint.split(":").at(-1));
    const timeout = Number(env.ORGA_TIMEOUT_MS ?? "5000");
    if (port < 1 || port > 65535 || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 60000
        || profile.peerHostAlias === "mock-orga"
        || profile.mspId !== (env.ORGA_MSP_ID ?? "OrgAMSP")
        || auditor.alias !== (env.ORGA_AUDITOR_ALIAS ?? "orga-auditor")
        || profile.channel !== (env.CHANNEL_NAME ?? "chainpermit")
        || profile.chaincode !== (env.CHAINCODE_NAME ?? "chainpermit")
        || profile.chaincode === "cpnetcheck") configError("PROFILE_MISMATCH");

    // 连接文件相对仓库根，身份映射中的路径相对 network。两者须指向同一份审计身份。
    const cert = resolve(root, auditor.certPath);
    const keys = resolve(root, auditor.keyDir);
    if (cert !== resolve(network, identity.certificatePath) ||
        keys !== resolve(network, identity.privateKeyDir)) configError("IDENTITY_PATH_MISMATCH");
    return { profile, identity, timeout, cert, keys, ca: resolve(root, profile.tlsCACertPath) };
  } catch (error) {
    if (error instanceof AuditError) throw error;
    configError("PROFILE_INVALID");
  }
}

export type Profile = ReturnType<typeof readProfile>;

export function credentialsFor(config: Profile) {
  try {
    const certificate = readFileSync(config.cert);
    if (createHash("sha256").update(certificate).digest("hex") !== config.identity.certificateSha256) {
      configError("CERT_DIGEST_MISMATCH");
    }
    const ca = readFileSync(config.ca);
    const client = new X509Certificate(certificate);
    const root = new X509Certificate(ca);
    const now = Date.now();
    if (!root.ca || client.ca || [root, client].some(cert =>
      now < Date.parse(cert.validFrom) || now > Date.parse(cert.validTo))) configError("CERT_INVALID");
    const keys = readdirSync(config.keys, { withFileTypes: true })
      .filter(f => f.isFile() && /(_sk|\.pem|\.key)$/i.test(f.name));
    if (keys.length !== 1) configError("KEY_COUNT_INVALID");
    const key = createPrivateKey(readFileSync(resolve(config.keys, keys[0]!.name)));
    if (!client.checkPrivateKey(key)) configError("KEY_MISMATCH");
    return { certificate, ca, key };
  } catch (error) {
    if (error instanceof AuditError) throw error;
    configError((error as NodeJS.ErrnoException).code === "ENOENT" ? "CREDENTIALS_MISSING" : "CREDENTIALS_INVALID");
  }
}
