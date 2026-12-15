import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ledger from "../fixtures/ledger.json" with { type: "json" };
import { type Query } from "../src/contract.ts";
import { connectOrgA, translateGatewayError } from "../src/orga.ts";
import { readProfile } from "../src/profile.ts";
import { createAuditServer } from "../src/server.ts";
import { localGateway } from "./local-gateway.ts";

const { orderId, evidenceId } = ledger.evidence;
const orderPath = "/api/v1/audit/orders/" + orderId;
const unavailable = { code: "DEPENDENCY_UNAVAILABLE" };

test("3 号异常格式区分缺记录、缺方法、身份不符与状态冲突", () => {
  for (const code of ["NOT_FOUND", "IDENTITY_MISMATCH", "FORBIDDEN", "INVALID_STATE"]) {
    assert.equal(translateGatewayError({ details: [{ message: "CP_ERROR:" + code + ":private" }] }).code, code);
  }
  const missing = new Error("CP_ERROR:INVALID_ARGUMENT:expected transaction and one JSON argument");
  assert.equal(translateGatewayError(missing).diagnostic, "METHOD_NOT_DEPLOYED");
  assert.equal(translateGatewayError(new Error("NOT_FOUND")).code, "DEPENDENCY_UNAVAILABLE");
});

test("公开配置与身份映射匹配，只读路径均从仓库根解析", () => {
  const config = readProfile({});
  assert.equal(config.identity.role, "auditor");
  assert.equal(config.profile.peerHostAlias, "peer0.orga.example.com");
  assert.match(config.cert, /network[/\\]organizations[/\\]peerOrganizations[/\\]orga\.example\.com/);
  for (const bad of [
    { ORGA_AUDITOR_ALIAS: "orga-admin" }, { ORGA_MSP_ID: "OrgSMSP" }, { CHANNEL_NAME: "elsewhere" },
    { CHAINCODE_NAME: "cpnetcheck" }, { ORGA_TIMEOUT_MS: "0" }, { ORGA_TIMEOUT_MS: "Infinity" },
  ]) assert.throws(() => readProfile(bad), unavailable);
});

test("路径基准、身份角色、证书摘要和配对密钥都必须匹配", async t => {
  const { env, profile, write, wrongKey, calls } = await localGateway(t);
  for (const mutation of [
    { pathBase: "network" }, { mspId: "OrgPMSP" }, { peerHostAlias: "mock-orga" },
    { identities: { auditor: { ...profile.identities.auditor, keyDir: "other" } } },
  ]) {
    write("connections/orga.json", JSON.stringify({ ...profile, ...mutation }));
    assert.throws(() => readProfile(env), unavailable);
  }
  write("connections/orga.json", JSON.stringify(profile));
  const config = readProfile(env);
  write("test/keys/auditor_sk", wrongKey);
  assert.throws(() => connectOrgA(config), { diagnostic: "KEY_MISMATCH" });
  write("test/keys/extra.pem", wrongKey);
  assert.throws(() => connectOrgA(config), { diagnostic: "KEY_COUNT_INVALID" });
  write("test/user.pem", "tampered");
  assert.throws(() => connectOrgA(config), { diagnostic: "CERT_DIGEST_MISMATCH" });
  assert.deepEqual(calls, []);
});

test("WhoAmI 拒绝错误角色，可重试，任何写方法均在本地拒绝", async t => {
  const { env, calls, state } = await localGateway(t);
  const peer = connectOrgA(readProfile(env));
  t.after(() => peer.close());
  await assert.rejects(peer.evaluate("RegisterEvidence" as Query, {}), { code: "FORBIDDEN" });
  assert.deepEqual(calls, []);
  state.role = "supervisor";
  await assert.rejects(peer.evaluate("QueryOrder", { orderId }), { diagnostic: "WHOAMI_MISMATCH" });
  assert.deepEqual(calls, ["WhoAmI"]);
  state.role = "auditor";
  await peer.evaluate("QueryOrder", { orderId });
  assert.deepEqual(calls, ["WhoAmI", "WhoAmI", "QueryOrder"]);
});

test("TLS 回环端点校验真实 SDK 的签名、目标组织和 B5/B6 单 JSON 参数", async t => {
  const { env, calls, state } = await localGateway(t);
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

  await request(orderPath, 401, undefined, false);
  assert.deepEqual(calls, []);
  assert.equal((await request("/health", 200)).data.dependencies.fabric.status, "UP");
  const order = (await request(orderPath, 200)).data;
  assert.equal(order.source.peerAlias, "peer.test.invalid");
  assert.equal(order.history.length, 5);
  assert.equal(order.approval.approvalId, ledger.approval.approvalId);
  assert.equal((await request(orderPath + "/evidence", 200)).data.items[0].result, "REGISTERED");
  const verify = "/api/v1/audit/verify-evidence";
  const contentBase64 = readFileSync(new URL("../fixtures/original/quote.json", import.meta.url)).toString("base64");
  const payload = { orderId, evidenceId, contentBase64 };
  assert.equal((await request(verify, 200, payload)).data.result, "MATCH");
  assert.equal((await request(verify, 200, { ...payload, contentBase64: "eA==" })).data.result, "MISMATCH");
  assert.equal((await request(verify, 200, { orderId, evidenceId })).data.reason, "CONTENT_NOT_PROVIDED");
  assert.equal((await request(verify, 200, { ...payload, evidenceId: "other" })).data.reason, "EVIDENCE_NOT_REGISTERED");
  assert.equal((await request(orderPath + "_unknown", 404)).error.code, "NOT_FOUND");
  assert.equal(calls.filter(method => method === "WhoAmI").length, 1);
  assert.equal(calls.filter(method => method === "QueryHistory").length, 5);
  state.fail = "ListRecords";
  assert.equal((await request("/health", 503)).data.dependencies.fabric.status, "DOWN");
  state.fail = "QueryEvidence";
  assert.equal((await request(verify, 503, payload)).error.code, "DEPENDENCY_UNAVAILABLE");
  state.fail = "";
  state.broken = "QueryOrder";
  await request(orderPath, 503);
  state.broken = "";
  await request(orderPath, 200);
});

test("网络超时、节点停机都不返回模拟结果，关闭连接释放资源", async t => {
  const { env, state, server } = await localGateway(t);
  const peer = connectOrgA({ ...readProfile(env), timeout: 1000 });
  t.after(() => peer.close());
  await peer.checkIdentity();
  state.block = "QueryOrder";
  await assert.rejects(peer.evaluate("QueryOrder", { orderId }), { diagnostic: "QUERY_TIMEOUT" });
  server.forceShutdown();
  await assert.rejects(peer.evaluate("QueryOrder", { orderId }), unavailable);
});
