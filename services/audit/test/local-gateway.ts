// 局域回环测试专用。证书只在当前进程和临时目录使用，绝不加载个人 .env。
import "reflect-metadata";
import assert from "node:assert/strict";
import { createHash, createPrivateKey, randomBytes, verify } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { TestContext } from "node:test";
import * as grpc from "@grpc/grpc-js";
import { gateway, peer } from "@hyperledger/fabric-protos";
import { BasicConstraintsExtension, SubjectAlternativeNameExtension, X509CertificateGenerator } from "@peculiar/x509";
import { AuditError, type AuditPeer, type Query } from "../src/contract.ts";
import { createAuditServer } from "../src/server.ts";
import { mockPeer } from "../src/mock.ts";

const alias = "peer.test.invalid";
const identity = "x509::CN=orga-auditor::CN=TestCA";
const signingAlgorithm = { name: "ECDSA", hash: "SHA-256" };
const keyPair = () => crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);

async function privatePem(key: CryptoKey) {
  const bytes = await crypto.subtle.exportKey("pkcs8", key);
  return Buffer.from(createPrivateKey({ key: Buffer.from(bytes), format: "der", type: "pkcs8" })
    .export({ format: "pem", type: "pkcs8" }));
}

async function temporaryCertificates() {
  const [root, server, auditor] = await Promise.all([keyPair(), keyPair(), keyPair()]);
  const params = { signingAlgorithm, notBefore: new Date(Date.now() - 60000), notAfter: new Date(Date.now() + 3600000) };
  const ca = await X509CertificateGenerator.createSelfSigned({
    ...params, name: "CN=TestCA", keys: root, serialNumber: "01",
    extensions: [new BasicConstraintsExtension(true, 1, true)],
  }, crypto);
  const signed = { ...params, issuer: ca.subject, signingKey: root.privateKey };
  const tls = await X509CertificateGenerator.create({
    ...signed, subject: "CN=" + alias, publicKey: server.publicKey, serialNumber: "02",
    extensions: [new SubjectAlternativeNameExtension([{ type: "dns", value: alias }])],
  }, crypto);
  const user = await X509CertificateGenerator.create({
    ...signed, subject: "CN=orga-auditor", publicKey: auditor.publicKey, serialNumber: "03",
  }, crypto);
  return {
    ca: ca.toString("pem"), tls: Buffer.from(tls.toString("pem")), user: user.toString("pem"),
    userKey: await privatePem(auditor.privateKey), serverKey: await privatePem(server.privateKey),
  };
}

export async function localGateway(t: TestContext, backend: AuditPeer = mockPeer()) {
  const certificates = await temporaryCertificates();
  const root = mkdtempSync(join(tmpdir(), "cp-audit-test-"));
  const server = new grpc.Server();
  t.after(() => {
    server.forceShutdown();
    if (dirname(root) === resolve(tmpdir())) rmSync(root, { recursive: true, force: true });
  });
  function write(name: string, data: string | Buffer) {
    const path = join(root, "network", name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data, { mode: 0o600 });
    return path;
  }
  const calls: string[] = [];
  const state = { role: "auditor", fail: "", block: "", broken: "" };
  const evaluate: grpc.handleUnaryCall<gateway.EvaluateRequest, gateway.EvaluateResponse> = async (call, callback) => {
    try {
      const request = call.request;
      assert.equal(request.getChannelId(), "chainpermit");
      assert.deepEqual(request.getTargetOrganizationsList(), ["OrgAMSP"]);
      const signed = request.getProposedTransaction()!;
      const raw = signed.getProposalBytes_asU8();
      assert.ok(verify("sha256", raw, certificates.user, signed.getSignature_asU8()));
      const proposal = peer.Proposal.deserializeBinary(raw);
      const payload = peer.ChaincodeProposalPayload.deserializeBinary(proposal.getPayload_asU8());
      const spec = peer.ChaincodeInvocationSpec.deserializeBinary(payload.getInput_asU8()).getChaincodeSpec()!;
      const args = spec.getInput()!.getArgsList_asU8().map(v => Buffer.from(v).toString());
      const method = args[0]!;
      calls.push(method);
      const who = method === "WhoAmI";
      assert.equal(spec.getChaincodeId()!.getName(), who ? "cpnetcheck" : "chainpermit");
      assert.equal(args.length, who ? 1 : 2);
      if (state.block === method) return; // 由客户端的 deadline 截止
      if (state.fail === method) {
        callback({ code: grpc.status.UNAVAILABLE, message: "private-diagnostic" });
        return;
      }
      const value = who ? { id: identity, mspId: "OrgAMSP", cpRole: state.role }
        : await backend.evaluate(method as Query, JSON.parse(args[1]!));
      const result = new peer.Response();
      result.setStatus(200);
      result.setPayload(Buffer.from(state.broken === method ? "bad-json" : JSON.stringify(value)));
      const response = new gateway.EvaluateResponse();
      response.setResult(result);
      callback(null, response);
    } catch (error) {
      if (error instanceof AuditError) {
        callback({ code: grpc.status.UNKNOWN, message: "CP_ERROR:" + error.code + ":no record" });
      } else {
        callback({ code: grpc.status.INTERNAL, message: "invalid proposal" });
      }
    }
  };
  server.addService(gateway.GatewayService, { evaluate });
  const credentials = grpc.ServerCredentials.createSsl(null, [
    { cert_chain: certificates.tls, private_key: certificates.serverKey },
  ]);
  const port = await new Promise<number>((ok, fail) => {
    server.bindAsync("127.0.0.1:0", credentials, (error, bound) => error ? fail(error) : ok(bound));
  });
  const auditor = {
    mspId: "OrgAMSP", alias: "orga-auditor", certPath: "network/test/user.pem", keyDir: "network/test/keys",
  };
  const profile = {
    schemaVersion: 1, channel: "chainpermit", chaincode: "chainpermit", pathBase: "repo-root",
    mspId: "OrgAMSP", peerHostAlias: alias, peerEndpoint: "127.0.0.1:" + port,
    tlsCACertPath: "network/test/ca.crt", identities: { auditor },
  };
  const env = {
    SERVICE_MODE: "real",
    ORGA_CONNECTION_PROFILE: write("connections/orga.json", JSON.stringify(profile)),
    ORGA_TIMEOUT_MS: "3500",
  };
  write("identities/identity-map.json", JSON.stringify({
    schemaVersion: 1, channel: "chainpermit", identities: [{
      alias: auditor.alias, org: "orga", mspId: "OrgAMSP", role: "auditor",
      canonicalIdentity: identity, certificateAttributes: { "cp.role": "auditor" },
      certificatePath: "test/user.pem", privateKeyDir: "test/keys",
      certificateSha256: createHash("sha256").update(certificates.user).digest("hex"),
    }],
  }));
  write("test/user.pem", certificates.user);
  write("test/keys/auditor_sk", certificates.userKey);
  write("test/ca.crt", certificates.ca);
  return { env, calls, state, profile, write, wrongKey: certificates.serverKey, server };
}

export async function auditHttp(t: TestContext, env: NodeJS.ProcessEnv) {
  const token = randomBytes(32).toString("hex");
  const server = createAuditServer({ ...env, AUDITOR_TOKEN: token });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  async function request(path: string, status: number, body?: object, authorized = true) {
    const response = await fetch(base + path, {
      method: body ? "POST" : "GET",
      headers: { "content-type": "application/json", ...authorized && { authorization: "Bearer " + token } },
      ...(body && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(10000),
    });
    const raw = await response.text();
    assert.equal(response.status, status, path + " " + raw.slice(0, 100));
    assert.ok(!raw.includes(token));
    assert.doesNotMatch(raw, /private-diagnostic|mock-orga|PRIVATE KEY|stack/);
    const data = JSON.parse(raw);
    assert.equal(data.meta.mode, "real");
    assert.equal(data.ok, status === 200);
    return data;
  }
  return request;
}
