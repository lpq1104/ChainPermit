import {
  createHash,
  createPrivateKey,
  createPublicKey,
  X509Certificate,
} from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Certificate } from "@fidm/x509";
import { createRequire } from "node:module";
import { z } from "zod";
import type { Principal, Role, Session } from "./config.js";
import { AppError } from "./errors.js";

const path = z.string().min(1);
const identitySchema = z.object({
  alias: z.string().min(1),
  mspId: z.literal("OrgPMSP"),
  certPath: path,
  keyDir: path,
});
const profileSchema = z.object({
  schemaVersion: z.literal(1),
  pathBase: z.literal("repo-root"),
  mspId: z.literal("OrgPMSP"),
  channel: z.literal("chainpermit"),
  chaincode: z.literal("chainpermit"),
  peerEndpoint: z
    .string()
    .regex(/^(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:]+\]):\d{1,5}$/),
  peerHostAlias: z.string().regex(/^[a-zA-Z0-9.-]+$/),
  tlsCACertPath: path,
  identities: z.object({ supervisor: identitySchema, agent: identitySchema }),
});
const mappedSchema = z.object({
  alias: z.string(),
  org: z.literal("orgp"),
  mspId: z.literal("OrgPMSP"),
  role: z.enum(["supervisor", "agent"]),
  canonicalIdentity: z.string().startsWith("x509::"),
  certificateAttributes: z.object({
    "cp.role": z.enum(["supervisor", "agent"]),
  }),
  certificateSha256: z.string().regex(/^[a-f0-9]{64}$/),
  certificatePath: path,
  privateKeyDir: path,
});

export class OrgPConfigurationError extends Error {
  constructor(readonly diagnostic: string) {
    super(diagnostic);
  }
}
function requireConfig(ok: unknown, diagnostic: string): asserts ok {
  if (!ok) throw new OrgPConfigurationError(diagnostic);
}

// Same DN ordering and slash escaping as fabric-shim ClientIdentity.getID().
export function certificateIdentity(bytes: Buffer) {
  const cert = Certificate.fromPEM(bytes);
  const dn = (name: typeof cert.subject) =>
    name.attributes
      .map((a) => `/${a.shortName}=${String(a.value).replace("/", "\\/")}`)
      .join("");
  const extension = cert.extensions.find((e) => e.oid === "1.2.3.4.5.6.7.8.1");
  const attrs = z
    .object({ attrs: z.record(z.string(), z.string()) })
    .parse(JSON.parse(extension?.value.toString() ?? "{}"));
  return {
    canonicalIdentity: `x509::${dn(cert.subject)}::${dn(cert.issuer)}`,
    role: attrs.attrs["cp.role"],
    supplierId: attrs.attrs["cp.supplierId"] ?? "",
  };
}

// Reads only the two OrgP identities referenced by the profile. No network I/O.
export function loadOrgP(profilePath: string, sessions: readonly Session[]) {
  try {
    // Keep the mock HTTP process free of the real Gateway SDK startup cost.
    const { signers } = createRequire(import.meta.url)(
      "@hyperledger/fabric-gateway",
    ) as typeof import("@hyperledger/fabric-gateway");
    const network = resolve(dirname(profilePath), "..");
    const root = dirname(network);
    const profile = profileSchema.parse(
      JSON.parse(readFileSync(profilePath, "utf8")),
    );
    const port = Number(profile.peerEndpoint.split(":").at(-1));
    requireConfig(port > 0 && port <= 65535, "PROFILE_INVALID");
    const registry = z
      .object({
        schemaVersion: z.literal(1),
        channel: z.literal(profile.channel),
        identities: z.array(z.looseObject({ alias: z.string() })),
      })
      .parse(
        JSON.parse(
          readFileSync(
            resolve(network, "identities/identity-map.json"),
            "utf8",
          ),
        ),
      );
    const tlsRoot = readFileSync(resolve(root, profile.tlsCACertPath));
    const tls = new X509Certificate(tlsRoot);
    const current = Date.now();
    const validNow = (cert: X509Certificate) =>
      current >= Date.parse(cert.validFrom) &&
      current <= Date.parse(cert.validTo);
    requireConfig(tls.ca && validNow(tls), "TLS_CA_INVALID");

    const bindings = (["supervisor", "agent"] as const).map((role) => {
      const configured = profile.identities[role];
      const entries = registry.identities.filter(
        (i) => i.alias === configured.alias,
      );
      requireConfig(entries.length === 1, "IDENTITY_MAP_MISMATCH");
      const mapped = mappedSchema.parse(entries[0]);
      requireConfig(
        mapped.role === role &&
          mapped.certificateAttributes["cp.role"] === role,
        "IDENTITY_MAP_MISMATCH",
      );
      const certPath = resolve(root, configured.certPath);
      const keyDir = resolve(root, configured.keyDir);
      requireConfig(
        certPath === resolve(network, mapped.certificatePath) &&
          keyDir === resolve(network, mapped.privateKeyDir),
        "IDENTITY_PATH_MISMATCH",
      );
      const certificate = readFileSync(certPath);
      requireConfig(
        createHash("sha256").update(certificate).digest("hex") ===
          mapped.certificateSha256,
        "CERT_DIGEST_MISMATCH",
      );
      const cert = new X509Certificate(certificate);
      requireConfig(!cert.ca && validNow(cert), "CERT_INVALID");
      const actual = certificateIdentity(certificate);
      requireConfig(
        actual.canonicalIdentity === mapped.canonicalIdentity &&
          actual.role === role &&
          actual.supplierId === "",
        "CERT_IDENTITY_MISMATCH",
      );
      const files = readdirSync(keyDir, { withFileTypes: true }).filter(
        (entry) => entry.isFile() && /(_sk|\.pem|\.key)$/i.test(entry.name),
      );
      requireConfig(files.length === 1, "KEY_COUNT_INVALID");
      const key = createPrivateKey(
        readFileSync(resolve(keyDir, files[0]!.name)),
      );
      requireConfig(cert.checkPrivateKey(key), "KEY_MISMATCH");
      const signer = signers.newPrivateKeySigner(key);
      return {
        role,
        alias: configured.alias,
        canonicalIdentity: mapped.canonicalIdentity,
        certificate,
        signer,
        publicKey: createPublicKey(key)
          .export({ type: "spki", format: "der" })
          .toString("hex"),
      };
    });
    requireConfig(
      bindings[0]!.alias !== bindings[1]!.alias &&
        bindings[0]!.canonicalIdentity !== bindings[1]!.canonicalIdentity &&
        bindings[0]!.publicKey !== bindings[1]!.publicKey,
      "IDENTITIES_NOT_ISOLATED",
    );
    const match = (p: Principal) =>
      bindings.find(
        (b) =>
          p.organization === "OrgP" &&
          p.role === b.role &&
          p.identityAlias === b.alias &&
          p.canonicalIdentity === b.canonicalIdentity,
      );
    requireConfig(
      sessions.length >= 2 &&
        sessions.every(match) &&
        bindings.every((b) =>
          sessions.some((s) => s.role === b.role && match(s)),
        ),
      "SESSION_IDENTITY_MISMATCH",
    );
    return {
      supplierIds: registry.identities
        .filter((item) => item.role === "supplier")
        .map(
          (item) =>
            z
              .object({
                org: z.literal("orgs"),
                mspId: z.literal("OrgSMSP"),
                supplierId: z.string().regex(/^[A-Za-z0-9_-]{1,96}$/),
              })
              .parse(item).supplierId,
        ),
      connection: Object.freeze({
        mspId: profile.mspId,
        channel: profile.channel,
        chaincode: profile.chaincode,
        peerEndpoint: profile.peerEndpoint,
        peerHostAlias: profile.peerHostAlias,
      }),
      tlsRoot: Buffer.from(tlsRoot),
      forPrincipal(principal: Principal, requiredRole: Role) {
        const binding = match(principal);
        if (!binding || binding.role !== requiredRole)
          throw new AppError(
            "IDENTITY_MISMATCH",
            "Signing identity does not match session.",
          );
        return {
          identity: {
            mspId: profile.mspId,
            credentials: Buffer.from(binding.certificate),
          },
          signer: binding.signer,
        };
      },
    };
  } catch (error) {
    if (error instanceof OrgPConfigurationError) throw error;
    throw new OrgPConfigurationError(
      (error as NodeJS.ErrnoException).code === "ENOENT"
        ? "CREDENTIALS_MISSING"
        : "ORGP_CONFIGURATION_INVALID",
    );
  }
}
