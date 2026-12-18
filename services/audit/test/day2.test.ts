import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import ledger from "../fixtures/ledger.json" with { type: "json" };
import { createAuditServer } from "../src/server.ts";

const auditor = randomBytes(32).toString("hex");
const supervisor = randomBytes(32).toString("hex");
const { orderId, evidenceId } = ledger.evidence;
const orderPath = "/api/v1/audit/orders/" + orderId;
const verifyPath = "/api/v1/audit/verify-evidence";
const ids = { orderId, evidenceId };
const original = readFileSync(new URL("../fixtures/original/quote.json", import.meta.url));
const changed = readFileSync(new URL("../fixtures/changed/quote.json", import.meta.url));
const upload = { ...ids, contentBase64: original.toString("base64") };

async function start(t: TestContext, options: NodeJS.ProcessEnv = {}) {
  const server = createAuditServer({
    AUDITOR_TOKEN: auditor,
    MOCK_SUPERVISOR_TOKEN: supervisor,
    ...options,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;

  async function request(path: string, status: number, init: RequestInit = {}, token = auditor) {
    const headers = new Headers(init.headers);
    if (token) headers.set("Authorization", "Bearer " + token);
    const res = await fetch(base + path, { ...init, headers, signal: AbortSignal.timeout(10000) });
    const text = await res.text();
    assert.equal(res.status, status, path + " " + text.slice(0, 160));
    assert.ok(!text.includes(auditor) && !text.includes(supervisor));
    assert.doesNotMatch(text, /"VALID"|"stack"/);
    const body = JSON.parse(text);
    assert.equal(body.meta.mode, options.SERVICE_MODE ?? "mock");
    assert.equal(body.ok, status === 200);
    if (!body.ok) assert.equal(body.error.retryable, status === 503);
    return body;
  }

  function verify(input: unknown, status = 200, token = auditor) {
    return request(verifyPath, status, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    }, token);
  }
  return { base, request, verify };
}

test("材料复验命令核对清单和三态，错误原件或模式不一致时失败", async t => {
  const { base } = await start(t);
  const run = (folder: string, mode = "mock") => promisify(execFile)(process.execPath, [
    "--import", "tsx", "src/check-evidence.ts", orderId, evidenceId, "fixtures/" + folder + "/quote.json",
  ], {
    env: { ...process.env, PORT: new URL(base).port, AUDITOR_TOKEN: auditor, SERVICE_MODE: mode },
    timeout: 30000, windowsHide: true,
  });
  const { stdout } = await run("original");
  assert.match(stdout, /^EVIDENCE_OK /);
  assert.ok(!stdout.includes(auditor));
  const summary = JSON.parse(stdout.slice("EVIDENCE_OK ".length));
  assert.equal(summary.expectedHash, ledger.evidence.sha256);
  assert.equal(summary.unchanged, true);
  assert.equal(summary.retry, "MATCH");
  assert.deepEqual(summary.errors, [400, 400, 413]);
  await assert.rejects(run("changed"), /EVIDENCE_FAILED/);
  await assert.rejects(run("original", "real"), /EVIDENCE_FAILED/);
});

test("健康检查免令牌，明确区分本地样例和 Fabric 连接", async (t) => {
  const { request } = await start(t);
  const { data } = await request("/health", 200, {}, "");
  assert.equal(data.service, "audit");
  assert.equal(data.mode, "mock");
  assert.equal(data.dependencies.fabric.status, "NOT_CONFIGURED");
  assert.equal(data.dependencies.mockLedger.status, "UP");
});

test("订单关联、来源、历史顺序和重复查询一致", async (t) => {
  const { request } = await start(t);
  const { data } = await request(orderPath, 200);
  for (const field of ["grant", "approval", "permit", "execution", "order"] as const) {
    assert.deepEqual(data[field], ledger[field]);
  }
  assert.deepEqual(data.missing, []);
  assert.equal(data.history.length, 5);
  assert.equal(data.history[4].items[0].value.status, "PendingSupplier");
  assert.equal(data.history[4].items[1].value.status, "Confirmed");
  assert.equal(data.source.org, "OrgA");
  assert.equal(data.source.peerAlias, "mock-orga");
  assert.equal(new Date(data.source.checkedAt).toISOString(), data.source.checkedAt);
  const again = await request(orderPath, 200);
  assert.deepEqual(again.data.order, data.order);
  assert.deepEqual(again.data.history, data.history);
});

test("缺审批时返回原订单、null 和两项缺失清单", async (t) => {
  const { request } = await start(t, { MOCK_SCENARIO: "missing-approval" });
  const { data } = await request(orderPath, 200);
  assert.deepEqual(data.order, ledger.order);
  assert.equal(data.approval, null);
  assert.deepEqual(data.missing, ["Approval", "history:Approval"]);
  assert.equal(data.history.length, 4);
});

test("证据列表给出一项登记、两项缺失，尚未比较文件", async (t) => {
  const { request } = await start(t);
  const { data } = await request(orderPath + "/evidence", 200);
  assert.equal(data.orderId, orderId);
  assert.equal(data.source.org, "OrgA");
  assert.deepEqual(data.items, [
    {
      kind: "QUOTE_SNAPSHOT", evidenceId, result: "REGISTERED",
      expectedHash: ledger.evidence.sha256, createTxId: ledger.evidence.createTxId,
      registrantIdentity: ledger.evidence.registrantIdentity,
    },
    { kind: "AGENT_TRACE", result: "MISSING", reason: "EVIDENCE_NOT_REGISTERED" },
    { kind: "EXECUTION_LOG", result: "MISSING", reason: "EVIDENCE_NOT_REGISTERED" },
  ]);
});

test("T01 原件与登记值一致，相同输入重试返回相同结果", async (t) => {
  const { verify } = await start(t);
  const first = await verify(upload);
  assert.deepEqual(first.data, {
    evidenceId, expectedHash: ledger.evidence.sha256,
    actualHash: ledger.evidence.sha256, result: "MATCH",
  });
  assert.deepEqual(await verify(upload), first);
});

test("T02 修改金额或只加换行都能检出，原件仍可通过", async (t) => {
  const { verify, request } = await start(t);
  for (const bytes of [changed, Buffer.concat([original, Buffer.from("\n")])]) {
    const { data } = await verify({ ...ids, contentBase64: bytes.toString("base64") });
    assert.equal(data.result, "MISMATCH");
    assert.equal(data.expectedHash, ledger.evidence.sha256);
    assert.equal(data.actualHash, createHash("sha256").update(bytes).digest("hex"));
  }
  assert.equal((await request(orderPath, 200)).data.order.amount, 190000);
  assert.equal((await verify(upload)).data.result, "MATCH");
});

test("T03 缺文件时保留登记值，省略实算值", async (t) => {
  const { verify } = await start(t);
  assert.deepEqual((await verify(ids)).data, {
    evidenceId, result: "MISSING", expectedHash: ledger.evidence.sha256,
    reason: "CONTENT_NOT_PROVIDED",
  });
});

test("T04 未知订单、命令行别名和执行号均不能冒充 HTTP 订单号", async (t) => {
  const { request } = await start(t);
  for (const id of ["EX999", "EX001", ledger.execution.executionId]) {
    const result = await request("/api/v1/audit/orders/" + id, 404);
    assert.equal(result.error.code, "NOT_FOUND");
    assert.ok(!("data" in result));
  }
});

test("零字节文件也要计算摘要，缺登记与跨订单有独立结果", async (t) => {
  const { verify } = await start(t);
  const empty = await verify({ ...ids, contentBase64: "" });
  assert.equal(empty.data.result, "MISMATCH");
  assert.equal(empty.data.actualHash, createHash("sha256").digest("hex"));
  const missing = await verify({ ...upload, evidenceId: "unregistered" });
  assert.equal(missing.data.reason, "EVIDENCE_NOT_REGISTERED");
  assert.equal(missing.data.result, "MISSING");
  assert.ok(!("expectedHash" in missing.data));
  const other = await verify({ ...upload, orderId: "o_other" }, 404);
  assert.equal(other.error.code, "NOT_FOUND");
  assert.ok(!("data" in other));
});

test("缺令牌和无效令牌返回 401，其他角色和自报身份返回 403", async (t) => {
  const { request, verify } = await start(t);
  for (const token of ["", "unknown"]) {
    assert.equal((await request(orderPath, 401, {}, token)).error.code, "UNAUTHENTICATED");
    assert.equal((await verify(upload, 401, token)).error.code, "UNAUTHENTICATED");
  }
  assert.equal((await request(orderPath + "/evidence", 403, {}, supervisor)).error.code, "FORBIDDEN");
  assert.equal((await verify(upload, 403, supervisor)).error.code, "FORBIDDEN");
  for (const key of ["X-Role", "X-Identity", "X-Signer", "X-Org-Id"]) {
    const denied = await request(orderPath, 403, { headers: { [key]: "auditor" } });
    assert.equal(denied.error.code, "FORBIDDEN");
  }
  await request(orderPath + "/confirm", 404, { method: "POST" });
});

test("拒绝未知查询参数、非法编号、坏 JSON、额外字段和客户端指定摘要", async (t) => {
  const { request, verify } = await start(t);
  await request(orderPath + "?role=auditor", 400);
  await request("/api/v1/audit/orders/bad!", 400);
  await request(verifyPath, 400, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{",
  });
  for (const input of [
    null, [], {}, { orderId }, { ...ids, orderId: "a".repeat(97) },
    { ...ids, contentBase64: null }, { ...upload, expectedHash: ledger.evidence.sha256 },
    { ...upload, role: "auditor" }, { ...upload, sha256: "0000" },
  ]) {
    assert.equal((await verify(input, 400)).error.code, "INVALID_ARGUMENT");
  }
});

test("只接收标准 Base64，拒绝空格、错误填充、非标准字符", async (t) => {
  const { verify } = await start(t);
  for (const contentBase64 of ["QUJD\n", "QQ", "AB==", "_w==", "!!!!", "===="]) {
    assert.equal((await verify({ ...ids, contentBase64 }, 400)).error.code, "INVALID_ARGUMENT");
  }
});

test("文件恰好 5 MiB 可核验，文件或请求体超限返回 413", async (t) => {
  const { verify } = await start(t);
  const limit = 5 * 1024 * 1024;
  const accepted = await verify({ ...ids, contentBase64: Buffer.alloc(limit).toString("base64") });
  assert.equal(accepted.data.result, "MISMATCH");
  for (const contentBase64 of [Buffer.alloc(limit + 1).toString("base64"), "A".repeat(8 * 1024 * 1024)]) {
    assert.equal((await verify({ ...ids, contentBase64 }, 413)).error.code, "PAYLOAD_TOO_LARGE");
  }
});

test("前端预检免令牌，只有配置的来源可以跨域读取", async (t) => {
  const { base } = await start(t);
  for (const origin of ["http://localhost:5173", "http://localhost:9999"]) {
    const res = await fetch(base + verifyPath, { method: "OPTIONS", headers: { origin } });
    assert.equal(res.status, 204);
    const allow = origin === "http://localhost:5173" ? origin : null;
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), allow);
    assert.equal(res.headers.get("Access-Control-Allow-Credentials"), null);
    if (allow) assert.match(res.headers.get("Access-Control-Allow-Headers") ?? "", /Authorization/);
  }
});

test("模拟依赖故障和未连接的 real 模式均返回 503，禁止回退模拟成功", async (t) => {
  // 即使开发机已接通生产配置，默认自测也不读取真实身份。
  for (const options of [{ MOCK_SCENARIO: "unavailable" }, {
    SERVICE_MODE: "real", ORGA_CONNECTION_PROFILE: "fixtures/nonexistent/orga.json",
  }]) {
    const { request, verify } = await start(t, options);
    const health = await request("/health", 503, {}, "");
    assert.equal(health.error.code, "DEPENDENCY_UNAVAILABLE");
    assert.equal(health.data.dependencies.fabric.status, "NOT_CONFIGURED");
    if (options.MOCK_SCENARIO) assert.equal(health.data.dependencies.mockLedger.status, "DOWN");
    for (const response of [
      await request(orderPath, 503),
      await request(orderPath + "/evidence", 503),
      await verify(ids, 503),
    ]) {
      assert.equal(response.error.code, "DEPENDENCY_UNAVAILABLE");
      assert.ok(!("data" in response));
    }
  }
});

test("重放交给 8、9 号的 16 组 HTTP 样例，逐项比对状态、业务字段和错误码", async t => {
  type Sample = {
    scenario: "normal" | "unavailable" | "missing-approval";
    session: "none" | "auditor" | "supervisor";
    request: { path: string; method: string; body?: object };
    status: number;
    response: { data?: { source?: { checkedAt: string } }; error?: { message: string } };
  };
  const samples: Sample[] = JSON.parse(readFileSync(new URL("./day2-examples.json", import.meta.url), "utf8")).cases;
  assert.equal(samples.length, 16);
  const clients = {
    normal: await start(t),
    "missing-approval": await start(t, { MOCK_SCENARIO: "missing-approval" }),
    unavailable: await start(t, { MOCK_SCENARIO: "unavailable" }),
  };
  const tokens = { none: "", auditor, supervisor };
  for (const sample of samples) {
    const { method, body, path } = sample.request;
    const actual = await clients[sample.scenario].request(path, sample.status, {
      method, ...(body && { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }),
    }, tokens[sample.session]);
    const expected = sample.response;
    if (expected.data?.source) {
      assert.equal(new Date(actual.data.source.checkedAt).toISOString(), actual.data.source.checkedAt);
      expected.data.source.checkedAt = actual.data.source.checkedAt;
    }
    if (expected.error) {
      // 文案可以更新，错误码和可重试性必须保持不变。
      assert.ok(typeof actual.error.message === "string" && actual.error.message.trim());
      expected.error.message = actual.error.message;
    }
    assert.deepEqual(actual, expected);
  }
});
