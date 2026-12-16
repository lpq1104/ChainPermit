import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { once } from "node:events";
import { setup } from "../dist/test/procurement-fixture.js";
import { fixture } from "../dist/test/helpers.js";
import { buildApp } from "../dist/src/app.js";
import { client } from "../scripts/client.mjs";
import { smoke } from "../scripts/smoke.mjs";

function runCli(script, args, env, cwd) {
  return new Promise((done, reject) => {
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(new URL("../scripts/" + script, import.meta.url)),
        ...args,
      ],
      {
        cwd,
        env: { ...process.env, ...env },
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("error", reject);
    child.on("close", (code) => done({ code, output }));
  });
}

async function live(t) {
  const f = await setup(t);
  const origin = await f.service().app.listen({ port: 0, host: "127.0.0.1" });
  return {
    ...f,
    env: {
      SERVICE_MODE: "real",
      DEFAULT_AGENT_ALIAS: f.config.defaultAgentAlias,
      AUTH_SESSIONS_JSON: JSON.stringify(f.sessions),
      DATABASE_PATH: f.config.databasePath,
      PROCUREMENT_BASE_URL: origin,
    },
  };
}

test("delivery smoke runs the complete procurement HTTP workflow and reuses all IDs without extra writes", async (t) => {
  const f = await live(t);
  const previous = process.cwd();
  process.chdir(f.directory);
  try {
    const result = await smoke("delivery_ok", f.env);
    assert.equal(result.status, "PROCUREMENT_SMOKE_OK");
    assert.equal(result.budgetUsed, 190000);
    assert.equal(result.orderStatus, "PendingSupplier");
    assert.equal(result.supplierConfirmation, "NOT_TESTED");
    const count = f.state.submits.length;
    assert.equal(count, 5);
    const again = await smoke("delivery_ok", f.env);
    assert.equal(again.orderId, result.orderId);
    assert.equal(f.state.submits.length, count);
    const journal = readFileSync(result.journal, "utf8");
    assert.equal(JSON.parse(journal).completed, true);
    for (const session of f.sessions)
      assert.ok(!journal.includes(session.token));
  } finally {
    process.chdir(previous);
  }
});

test("delivery smoke saves UNKNOWN and resumes the original transaction after restart without changing prefix", async (t) => {
  const f = await live(t);
  const previous = process.cwd();
  process.chdir(f.directory);
  try {
    f.state.fail = "submit";
    const first = await runCli(
      "smoke.mjs",
      ["delivery_pending"],
      f.env,
      f.directory,
    );
    assert.equal(first.code, 2, first.output);
    const record = JSON.parse(
      readFileSync("data/smoke/delivery_pending.json", "utf8"),
    );
    assert.equal(record.completed, false);
    assert.ok(record.events.at(-1).operationId);
    assert.equal(f.state.submits.length, 1);
    const origin = f.env.PROCUREMENT_BASE_URL;
    const port = Number(new URL(origin).port);
    f.state.fail = "commit";
    await f.restart();
    await f.service().app.listen({ port, host: "127.0.0.1" });
    const pending = await runCli(
      "smoke.mjs",
      ["delivery_pending"],
      f.env,
      f.directory,
    );
    assert.equal(pending.code, 2, pending.output);
    assert.equal(f.state.submits.length, 1);
    f.state.fail = "";
    const completed = await runCli(
      "smoke.mjs",
      ["delivery_pending"],
      f.env,
      f.directory,
    );
    assert.equal(completed.code, 0, completed.output);
    const result = JSON.parse(completed.output);
    assert.equal(result.status, "PROCUREMENT_SMOKE_OK");
    assert.equal(f.state.submits.length, 5);
  } finally {
    process.chdir(previous);
  }
});

test("HTTP CLI reads role credentials from env, sanitizes output and refuses redirect or origin injection", async (t) => {
  const f = await live(t);
  const api = client(f.env);
  assert.throws(
    () =>
      client({
        ...f.env,
        PROCUREMENT_BASE_URL: "http://user:secret@127.0.0.1",
      }),
    /CLIENT_ORIGIN_INVALID/,
  );
  await assert.rejects(
    api.request("agent", "GET", "//other.example"),
    /CLIENT_ARGUMENT_INVALID/,
  );
  await assert.rejects(
    api.request("agent", "GET", "/api/v1/../health"),
    /CLIENT_ARGUMENT_INVALID/,
  );
  assert.ok(
    !api.redact({ token: f.sessions[0].token }).includes(f.sessions[0].token),
  );
  const result = await runCli(
    "client.mjs",
    ["supervisor", "GET", "/health"],
    f.env,
    f.directory,
  );
  assert.equal(result.code, 0, result.output);
  assert.equal(JSON.parse(result.output).status, 200);
  for (const session of f.sessions)
    assert.ok(!result.output.includes(session.token));
  let requests = 0;
  const redirect = createServer((_request, response) => {
    requests++;
    response.writeHead(302, { location: "/api/v1/capture" });
    response.end();
  });
  redirect.listen(0, "127.0.0.1");
  await once(redirect, "listening");
  try {
    const redirected = client({
      ...f.env,
      PROCUREMENT_BASE_URL: `http://127.0.0.1:${redirect.address().port}`,
    });
    await assert.rejects(
      redirected.request("agent", "GET", "/api/v1/redirect"),
      /CLIENT_REQUEST_FAILED/,
    );
    assert.equal(requests, 1);
  } finally {
    redirect.closeAllConnections();
    await new Promise((done) => redirect.close(done));
  }
});

test("delivery smoke refuses mock health before creating tasks or a journal", async () => {
  const f = fixture();
  const app = await buildApp(f.config);
  try {
    const origin = await app.app.listen({ port: 0, host: "127.0.0.1" });
    await assert.rejects(
      smoke("mock_refused", {
        ...f.env,
        SERVICE_MODE: "mock",
        PROCUREMENT_BASE_URL: origin,
      }),
      /SMOKE_REQUIRES_REAL_HEALTHY_GATEWAY/,
    );
    await assert.rejects(smoke("../bad", f.env), /SMOKE_PREFIX_REQUIRED/);
  } finally {
    await app.app.close();
    f.cleanup();
  }
});
