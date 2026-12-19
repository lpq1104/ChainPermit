// Real SDK + TLS/protobuf test peer; no Fabric blocks or real identities.
import assert from "node:assert/strict";
import { createPrivateKey, verify } from "node:crypto";
import { writeFileSync } from "node:fs";
import type { TestContext } from "node:test";
import * as grpc from "@grpc/grpc-js";
import { common, gateway, msp, peer } from "@hyperledger/fabric-protos";
import {
  SubjectAlternativeNameExtension,
  X509CertificateGenerator,
} from "@peculiar/x509";
import { identityFixture } from "./orgp-fixture.js";
import { loadConfig } from "../src/config.js";

export async function gatewayFixture(t: TestContext) {
  const f = await identityFixture();
  const keys = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const tls = await X509CertificateGenerator.create(
    {
      ...f.dates,
      signingAlgorithm: f.signingAlgorithm,
      issuer: f.ca.subject,
      subject: "CN=peer0.orgp.example.com",
      publicKey: keys.publicKey,
      signingKey: f.caKeys.privateKey,
      serialNumber: "10",
      extensions: [
        new SubjectAlternativeNameExtension([
          { type: "dns", value: "peer0.orgp.example.com" },
        ]),
      ],
    },
    crypto,
  );
  const privateKey = createPrivateKey({
    key: Buffer.from(await crypto.subtle.exportKey("pkcs8", keys.privateKey)),
    format: "der",
    type: "pkcs8",
  }).export({ format: "pem", type: "pkcs8" });
  const server = new grpc.Server();
  const state = {
    result: { value: "test-only" } as unknown,
    query: undefined as
      | undefined
      | ((
          method: string,
          input: Record<string, unknown>,
          identity: string,
        ) => unknown),
    onSubmit: undefined as undefined | ((txId: string) => void),
    onEndorse: undefined as
      | undefined
      | ((
          method: string,
          input: Record<string, unknown>,
          txId: string,
          identity: string,
        ) => void),
    code: 0,
    block: "",
    fail: "",
    error: "",
    whoRole: "",
    badJson: false,
    submits: [] as string[],
    envelopes: [] as Uint8Array[],
    accepted: new Set<string>(),
    requireAccepted: false,
    calls: [] as { method: string; role: string; input: unknown }[],
  };
  function signer(
    serialized: Uint8Array,
    bytes: Uint8Array,
    signature: Uint8Array,
  ) {
    const identity = msp.SerializedIdentity.deserializeBinary(serialized);
    assert.equal(identity.getMspid(), "OrgPMSP");
    const cert = Buffer.from(identity.getIdBytes_asU8());
    const index = f.certificates.findIndex((candidate) =>
      candidate.equals(cert),
    );
    assert.ok(index >= 0);
    assert.ok(verify("sha256", bytes, cert, signature));
    return f.sessions[index]!;
  }
  function proposal(signed: peer.SignedProposal) {
    const bytes = signed.getProposalBytes_asU8();
    const raw = peer.Proposal.deserializeBinary(bytes);
    const header = common.Header.deserializeBinary(raw.getHeader_asU8());
    const signatureHeader = common.SignatureHeader.deserializeBinary(
      header.getSignatureHeader_asU8(),
    );
    const principal = signer(
      signatureHeader.getCreator_asU8(),
      bytes,
      signed.getSignature_asU8(),
    );
    const payload = peer.ChaincodeProposalPayload.deserializeBinary(
      raw.getPayload_asU8(),
    );
    const spec = peer.ChaincodeInvocationSpec.deserializeBinary(
      payload.getInput_asU8(),
    ).getChaincodeSpec()!;
    const args = spec
      .getInput()!
      .getArgsList_asU8()
      .map((value) => Buffer.from(value).toString());
    const method = args[0]!;
    assert.equal(
      spec.getChaincodeId()!.getName(),
      method === "WhoAmI" ? "cpnetcheck" : "chainpermit",
    );
    assert.equal(args.length, method === "WhoAmI" ? 1 : 2);
    const input = args[1]
      ? (JSON.parse(args[1]) as Record<string, unknown>)
      : {};
    state.calls.push({ method, role: principal.role, input });
    return { header, method, input, principal };
  }
  const evaluate: grpc.handleUnaryCall<
    gateway.EvaluateRequest,
    gateway.EvaluateResponse
  > = (call, callback) => {
    try {
      assert.equal(call.request.getChannelId(), "chainpermit");
      assert.deepEqual(call.request.getTargetOrganizationsList(), ["OrgPMSP"]);
      const p = proposal(call.request.getProposedTransaction()!);
      if (state.block === "evaluate") return;
      if (state.fail === "evaluate")
        throw new Error(state.error || "private-query-failure");
      const value =
        p.method === "WhoAmI"
          ? {
              mspId: "OrgPMSP",
              id: p.principal.canonicalIdentity,
              cpRole: state.whoRole || p.principal.role,
            }
          : p.method === "ListRecords"
            ? { items: [], bookmark: "" }
            : state.query
              ? state.query(p.method, p.input, p.principal.canonicalIdentity)
              : state.result;
      const result = new peer.Response();
      result.setStatus(200);
      result.setPayload(
        Buffer.from(
          state.badJson && p.method !== "WhoAmI"
            ? "bad-json"
            : JSON.stringify(value),
        ),
      );
      const response = new gateway.EvaluateResponse();
      response.setResult(result);
      callback(null, response);
    } catch (error) {
      callback({ code: grpc.status.UNKNOWN, message: String(error) });
    }
  };
  const endorse: grpc.handleUnaryCall<
    gateway.EndorseRequest,
    gateway.EndorseResponse
  > = (call, callback) => {
    try {
      assert.deepEqual(call.request.getEndorsingOrganizationsList(), [
        "OrgPMSP",
        "OrgSMSP",
      ]);
      const p = proposal(call.request.getProposedTransaction()!);
      if (state.block === "endorse") return;
      if (state.fail === "endorse")
        throw new Error(state.error || "private-endorsement-failure");
      state.onEndorse?.(
        p.method,
        p.input,
        call.request.getTransactionId(),
        p.principal.canonicalIdentity,
      );
      const response = new peer.Response();
      response.setStatus(200);
      response.setPayload(Buffer.from(JSON.stringify(state.result)));
      const chaincodeAction = new peer.ChaincodeAction();
      chaincodeAction.setResponse(response);
      const responsePayload = new peer.ProposalResponsePayload();
      responsePayload.setExtension$(chaincodeAction.serializeBinary());
      const endorsed = new peer.ChaincodeEndorsedAction();
      endorsed.setProposalResponsePayload(responsePayload.serializeBinary());
      const actionPayload = new peer.ChaincodeActionPayload();
      actionPayload.setAction(endorsed);
      const action = new peer.TransactionAction();
      action.setPayload(actionPayload.serializeBinary());
      const transaction = new peer.Transaction();
      transaction.setActionsList([action]);
      const payload = new common.Payload();
      payload.setHeader(p.header);
      payload.setData(transaction.serializeBinary());
      const envelope = new common.Envelope();
      envelope.setPayload(payload.serializeBinary());
      const result = new gateway.EndorseResponse();
      result.setPreparedTransaction(envelope);
      callback(null, result);
    } catch (error) {
      callback({ code: grpc.status.UNKNOWN, message: String(error) });
    }
  };
  const submit: grpc.handleUnaryCall<
    gateway.SubmitRequest,
    gateway.SubmitResponse
  > = (call, callback) => {
    try {
      const envelope = call.request.getPreparedTransaction()!;
      const payload = common.Payload.deserializeBinary(
        envelope.getPayload_asU8(),
      );
      const header = common.SignatureHeader.deserializeBinary(
        payload.getHeader()!.getSignatureHeader_asU8(),
      );
      signer(
        header.getCreator_asU8(),
        envelope.getPayload_asU8(),
        envelope.getSignature_asU8(),
      );
      const txId = call.request.getTransactionId();
      state.submits.push(txId);
      state.envelopes.push(envelope.serializeBinary());
      if (state.fail === "before-submit") {
        callback({
          code: grpc.status.UNAVAILABLE,
          message: "orderer unavailable before accept",
        });
        return;
      }
      state.accepted.add(txId);
      state.onSubmit?.(txId); // Test asserts durable persistence before any broadcast.
      if (state.block === "submit") return;
      if (state.fail === "submit") {
        callback({
          code: grpc.status.UNAVAILABLE,
          message: "response lost after accept",
        });
        return;
      }
      callback(null, new gateway.SubmitResponse());
    } catch (error) {
      callback({ code: grpc.status.UNKNOWN, message: String(error) });
    }
  };
  const commitStatus: grpc.handleUnaryCall<
    gateway.SignedCommitStatusRequest,
    gateway.CommitStatusResponse
  > = (call, callback) => {
    try {
      const bytes = call.request.getRequest_asU8();
      const request = gateway.CommitStatusRequest.deserializeBinary(bytes);
      signer(
        request.getIdentity_asU8(),
        bytes,
        call.request.getSignature_asU8(),
      );
      assert.equal(request.getChannelId(), "chainpermit");
      if (state.block === "commit") return;
      if (state.fail === "commit") {
        callback({
          code: grpc.status.UNAVAILABLE,
          message: "private-status-error",
        });
        return;
      }
      const result = new gateway.CommitStatusResponse();
      result.setResult(
        (state.requireAccepted &&
        !state.accepted.has(request.getTransactionId())
          ? 254
          : state.code) as Parameters<
          gateway.CommitStatusResponse["setResult"]
        >[0],
      );
      result.setBlockNumber(12);
      callback(null, result);
    } catch (error) {
      callback({ code: grpc.status.UNKNOWN, message: String(error) });
    }
  };
  server.addService(gateway.GatewayService, {
    evaluate,
    endorse,
    submit,
    commitStatus,
  });
  const port = await new Promise<number>((resolve, reject) =>
    server.bindAsync(
      "127.0.0.1:0",
      grpc.ServerCredentials.createSsl(
        null,
        [
          {
            private_key: Buffer.from(privateKey),
            cert_chain: Buffer.from(tls.toString("pem")),
          },
        ],
        false,
      ),
      (error, value) => (error ? reject(error) : resolve(value)),
    ),
  );
  t.after(() => {
    server.forceShutdown();
  });
  f.profile.peerEndpoint = `127.0.0.1:${port}`;
  writeFileSync(f.profilePath, JSON.stringify(f.profile));
  const config = loadConfig({
    ...f.env,
    SERVICE_MODE: "real",
    AUTH_SESSIONS_JSON: JSON.stringify(f.sessions),
    DEFAULT_AGENT_ALIAS: "orgp-agent",
    ORGP_CONNECTION_PROFILE: f.profilePath,
    COMMIT_WAIT_MS: "1000",
  });
  return { ...f, config, state, server };
}
