import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { chaincodeLedger, raw, supplierIdentity } from "./chaincode-ledger.ts";
import { run, takeSnapshot } from "./cli-helpers.ts";
import { auditHttp, localGateway } from "./local-gateway.ts";

// 延迟加载其他服务编译结果，使审计模块单独安装时仍能执行 npm test。
const service = (path: string) => import(new URL("../../" + path, import.meta.url).href);

test("CP-OFFLINE-001 本地预演，采购应用停止期间 OrgS 核验与 OrgA HTTP 独立重查", async t => {
  const { buildApp } = await service("procurement/dist/src/app.js");
  const { loadConfig } = await service("procurement/dist/src/config.js");
  const { verifyOrder } = await service("supplier/dist/src/contracts.js");
  const dir = mkdtempSync(join(tmpdir(), "cp-audit-offline-"));
  const config = loadConfig({
    SERVICE_MODE: "mock",
    DATABASE_PATH: join(dir, "temporary.sqlite"),
    AUTH_SESSIONS_JSON: JSON.stringify(["supervisor", "agent"].map(role => ({
      role, token: randomBytes(32).toString("hex"), organization: "OrgP",
      identityAlias: role === "agent" ? "orgp-agent-01" : "orgp-supervisor", canonicalIdentity: "mock:" + role,
    }))),
  });
  const { ledger, peer, issue, calls } = chaincodeLedger();
  const { env } = await localGateway(t, peer);
  const request = await auditHttp(t, env);
  const supplier = {
    identity: supplierIdentity,
    evaluate: (method: string, args: object) => ledger.call(method, args, "supplier"),
  };
  let { app } = await buildApp(config);
  try {
    const base = await app.listen({ port: 0, host: "127.0.0.1" });
    const health = async () => {
      const response = await fetch(base + "/health", { headers: { connection: "close" }, signal: AbortSignal.timeout(3000) });
      assert.equal(response.status, 200);
      const reply = JSON.parse(await response.text());
      assert.equal(reply.data.service, "procurement");
      assert.equal(reply.data.mode, "mock");
    };
    await health();
    // 此版本采购端尚未通过 HTTP 生成订单。测试在内存账本中直接调用 3、4 号链码。
    const flow = await issue("_offline");
    const { orderId, entry } = flow;
    await flow.consume();
    const confirmed = await flow.confirm();
    await ledger.call("RegisterEvidence", entry, "supplier");
    const snapshot = () => takeSnapshot(t, env, orderId, entry.evidenceId, "fixtures/original/quote.json");
    async function recheck() {
      const n = calls.length;
      assert.deepEqual(await verifyOrder(supplier, orderId), confirmed);
      const { data } = await request("/api/v1/audit/orders/" + orderId, 200);
      assert.deepEqual(data.order, confirmed);
      assert.deepEqual(data.missing, []);
      const verify = await request("/api/v1/audit/verify-evidence", 200, {
        orderId, evidenceId: entry.evidenceId, contentBase64: raw.toString("base64"),
      });
      assert.equal(verify.data.result, "MATCH");
      assert.equal(calls.slice(n).filter(name => name === "QueryHistory").length, 5);
      return data.history;
    }
    const history = await recheck();
    const before = await snapshot();
    await app.close();
    await assert.rejects(health(), (err: TypeError) => (err.cause as NodeJS.ErrnoException)?.code === "ECONNREFUSED");
    assert.deepEqual(await recheck(), history);
    const stopped = await snapshot();
    const diff = JSON.parse(await run(env, "compare", before.path, stopped.path, "--offline"));
    assert.equal(diff.same, true);
    assert.equal(diff.incomplete, false);
    assert.equal(diff.offlineReady, true);
    assert.deepEqual(diff.changed, []);
    ({ app } = await buildApp(config));
    await app.listen({ host: "127.0.0.1", port: Number(new URL(base).port) });
    await health();
    assert.deepEqual(await recheck(), history);
    t.diagnostic("OFFLINE_REHEARSAL_OK " + JSON.stringify({
      formal: false, procurement: "mock", ledger: "memory", health: [200, "ECONNREFUSED", 200],
      same: diff.same, verification: stopped.report.verification.result,
    }));
  } finally {
    await app.close();
    if (dirname(dir) === resolve(tmpdir())) rmSync(dir, { recursive: true, force: true });
  }
});
