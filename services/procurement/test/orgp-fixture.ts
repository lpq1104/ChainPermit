import { createHash, createPrivateKey } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  BasicConstraintsExtension,
  Extension,
  X509CertificateGenerator,
} from "@peculiar/x509";
import { certificateIdentity } from "../src/orgp.js";
import type { Session } from "../src/config.js";
import { fixture } from "./helpers.js";

export async function identityFixture(expiredClient = false) {
  const f = fixture();
  const write = (relative: string, content: string) => {
    const file = join(f.directory, relative);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
    return file;
  };
  const pair = () =>
    crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ]);
  const caKeys = await pair();
  const dates = {
    notBefore: new Date(Date.now() - 60000),
    notAfter: new Date(Date.now() + 3600000),
  };
  const signingAlgorithm = { name: "ECDSA", hash: "SHA-256" };
  const ca = await X509CertificateGenerator.createSelfSigned(
    {
      ...dates,
      signingAlgorithm,
      name: "CN=TemporaryOrgPCA",
      keys: caKeys,
      serialNumber: "01",
      extensions: [new BasicConstraintsExtension(true, 1, true)],
    },
    crypto,
  );
  write("network/ca.pem", ca.toString("pem"));
  const records = [];
  const sessions: Session[] = [];
  const configured: Record<string, unknown> = {};
  const certificates: Buffer[] = [];
  for (const [index, role] of (["supervisor", "agent"] as const).entries()) {
    const keys = await pair();
    const cert = await X509CertificateGenerator.create(
      {
        ...dates,
        ...(expiredClient
          ? {
              notBefore: new Date(Date.now() - 120000),
              notAfter: new Date(Date.now() - 60000),
            }
          : {}),
        signingAlgorithm,
        issuer: ca.subject,
        subject: `O=OrgP, OU=client, CN=${role}`,
        signingKey: caKeys.privateKey,
        publicKey: keys.publicKey,
        serialNumber: "0" + (index + 2),
        extensions: [
          new Extension(
            "1.2.3.4.5.6.7.8.1",
            false,
            new TextEncoder().encode(
              JSON.stringify({ attrs: { "cp.role": role } }),
            ),
          ),
        ],
      },
      crypto,
    );
    const pem = cert.toString("pem");
    certificates.push(Buffer.from(pem));
    const canonicalIdentity = certificateIdentity(
      Buffer.from(pem),
    ).canonicalIdentity;
    const certPath = `network/${role}/cert.pem`;
    const keyDir = `network/${role}/keys`;
    write(certPath, pem);
    const der = await crypto.subtle.exportKey("pkcs8", keys.privateKey);
    const privatePem = createPrivateKey({
      key: Buffer.from(der),
      format: "der",
      type: "pkcs8",
    })
      .export({ format: "pem", type: "pkcs8" })
      .toString();
    write(keyDir + "/key_sk", privatePem);
    records.push({
      alias: "orgp-" + role,
      org: "orgp",
      mspId: "OrgPMSP",
      role,
      canonicalIdentity,
      certificateAttributes: { "cp.role": role },
      certificateSha256: createHash("sha256").update(pem).digest("hex"),
      certificatePath: `${role}/cert.pem`,
      privateKeyDir: `${role}/keys`,
    });
    configured[role] = {
      alias: "orgp-" + role,
      mspId: "OrgPMSP",
      certPath,
      keyDir,
    };
    sessions.push({
      ...f.config.sessions[index]!,
      identityAlias: "orgp-" + role,
      canonicalIdentity,
      role,
    });
  }
  const registry = {
    schemaVersion: 1,
    channel: "chainpermit",
    identities: records,
  };
  const registryPath = write(
    "network/identities/identity-map.json",
    JSON.stringify(registry),
  );
  const profile = {
    schemaVersion: 1,
    pathBase: "repo-root",
    mspId: "OrgPMSP",
    channel: "chainpermit",
    chaincode: "chainpermit",
    peerEndpoint: "localhost:7051",
    peerHostAlias: "peer0.orgp.example.com",
    tlsCACertPath: "network/ca.pem",
    identities: configured,
  };
  const profilePath = write(
    "network/connections/orgp.json",
    JSON.stringify(profile),
  );
  return {
    ...f,
    write,
    sessions,
    registry,
    registryPath,
    profile,
    profilePath,
    certificates,
    ca,
    caKeys,
    dates,
    signingAlgorithm,
  };
}
