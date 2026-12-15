import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import ledger from "../fixtures/ledger.json" with { type: "json" };
import { localGateway } from "./local-gateway.ts";

const { orderId, evidenceId } = ledger.evidence;
const original = "fixtures/original/quote.json";
const changed = "fixtures/changed/quote.json";
const mock = { SERVICE_MODE: "mock", MOCK_SCENARIO: "normal" };

async function run(env: NodeJS.ProcessEnv, name: string, ...args: string[]) {
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "src/" + name + ".ts", ...args],
    { env: { ...process.env, ...env }, timeout: 20000 });
  return stdout.trim();
}

async function capture(t: TestContext, env: NodeJS.ProcessEnv, file?: string) {
  const path = await run(env, "snapshot", orderId, "--evidence", evidenceId, ...file ? ["--file", file] : []);
  assert.equal(dirname(path), resolve("output"));
  assert.match(path, /(?:real|mock)-[a-f\d-]{36}\.json$/);
  t.after(() => unlinkSync(path));
  const text = readFileSync(path, "utf8");
  assert.doesNotMatch(text, /contentBase64|BEGIN PRIVATE|AUDITOR_TOKEN|Authorization/);
  return { path, report: JSON.parse(text) };
}

test("两次相同订单独立导出可复查，同一文件重用或核验不同均失败", async t => {
  const before = await capture(t, mock, original);
  const after = await capture(t, mock, original);
  const tampered = await capture(t, mock, changed);
  assert.equal(before.report.verification.result, "MATCH");
  assert.equal(tampered.report.verification.result, "MISMATCH");
  assert.equal(before.report.meta.mode, "mock");
  assert.notEqual(before.report.captureId, after.report.captureId);
  const result = JSON.parse(await run(mock, "compare", before.path, after.path));
  assert.equal(result.same, true);
  assert.deepEqual(result.changed, []);
  await assert.rejects(run(mock, "compare", before.path, before.path), { code: 1 });
  await assert.rejects(run(mock, "compare", before.path, tampered.path),
    { code: 1, stdout: /"changed":\["verification"\]/ });
});

test("两次同样缺审批不能通过完整性验收，省略文件与不存在的文件路径有区别", async t => {
  const env = { ...mock, MOCK_SCENARIO: "missing-approval" };
  const a = await capture(t, env);
  const b = await capture(t, env);
  assert.equal(a.report.verification.reason, "CONTENT_NOT_PROVIDED");
  assert.equal(a.report.data.approval, null);
  await assert.rejects(run(env, "compare", a.path, b.path), { code: 1, stdout: /"incomplete":true/ });
  await assert.rejects(run(env, "snapshot", orderId, "--evidence", evidenceId, "--file", "fixtures/does-not-exist"),
    { code: 1, stderr: /EXPORT_FAILED/ });
});

test("真实模式缺少凭据时自检、快照与旧样例命令均失败，无悄悄回退", async () => {
  const env = { SERVICE_MODE: "real", ORGA_CONNECTION_PROFILE: "fixtures/nonexistent/orga.json" };
  for (const [script, arg] of [["check", "identity"], ["snapshot", orderId], ["export", "EX001"], ["main", "EX001"]] as const) {
    await assert.rejects(run(env, script, arg), { code: 1, stdout: "" });
  }
});

test("离线对照采购 A4 响应，识别金额差异且不污染审计快照", async t => {
  const { path } = await capture(t, mock);
  const bytes = readFileSync(path);
  const other = path + ".purchase.json";
  const reply = { ok: true, meta: { mode: "mock" }, data: { ...ledger.order } };
  writeFileSync(other, JSON.stringify(reply), { flag: "wx" });
  t.after(() => unlinkSync(other));
  const args = [path, other, "--purchase"];
  assert.equal(JSON.parse(await run(mock, "compare", ...args)).same, true);
  reply.data.amount++;
  writeFileSync(other, JSON.stringify(reply));
  await assert.rejects(run(mock, "compare", ...args), { code: 1, stdout: /"changed":\["amount"\]/ });
  reply.data.orderId = "another";
  writeFileSync(other, JSON.stringify(reply));
  await assert.rejects(run(mock, "compare", ...args), { code: 1, stderr: /COMPARE_FAILED/ });
  assert.deepEqual(readFileSync(path), bytes);
});

test("临时 TLS 端点覆盖两级自检与指定订单导出，脱敏检查后清除临时快照", async t => {
  const { env } = await localGateway(t);
  const identity = await run(env, "check", "identity");
  assert.match(identity, /IDENTITY_OK/);
  assert.doesNotMatch(identity, /LEDGER_OK/);
  assert.match(await run(env, "check", "ledger"), /LEDGER_OK/);
  assert.match(await run(env, "check", "grant", ledger.grant.grantId), /GRANT_OK.*"historyCount":2/);
  const live = await capture(t, env, original);
  assert.equal(live.report.meta.mode, "real");
  assert.equal(live.report.data.source.peerAlias, "peer.test.invalid");
  assert.equal(live.report.verification.result, "MATCH");
  assert.equal(live.report.data.history.length, 5);
  const local = await capture(t, mock, original);
  await assert.rejects(run(env, "compare", local.path, live.path), { code: 1 });
});
