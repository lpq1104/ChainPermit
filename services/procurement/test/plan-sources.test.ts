import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { createPlanSources } from "../src/integrations/plan-sources.js";
import { createLedgerBoundary } from "../src/ledger.js";
import { fixture } from "./helpers.js";

test("supplier HTTP adapter pins version and handles missing, malformed, mock, redirects and timeout safely", async () => {
  const f = fixture();
  const quote = {
    quoteId: "quote_C",
    quoteVersion: "v1",
    supplierId: "supplier_01",
    productId: "keyboard",
    quantity: 10,
    unitPrice: 19000,
    amount: 190000,
    deliveryDays: 2,
    warrantyMonths: 24,
    description: "example",
  };
  let scenario = "ok";
  let observedPath = "";
  let authenticated = false;
  let timeoutHeadersSent = false;
  const server = createServer((request, response) => {
    observedPath = request.url!;
    authenticated =
      request.headers.authorization === "Bearer " + f.sessions[1]!.token;
    if (scenario === "timeout") {
      response.writeHead(200, { "content-type": "application/json" });
      response.flushHeaders();
      timeoutHeadersSent = true;
      return;
    }
    if (scenario === "missing") {
      response.writeHead(404);
      response.end();
      return;
    }
    if (scenario === "unauthorized") {
      response.writeHead(401);
      response.end();
      return;
    }
    if (scenario === "redirect") {
      response.writeHead(302, { location: "/should-not-follow" });
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    if (scenario === "malformed") {
      response.end("broken");
      return;
    }
    if (scenario === "large") {
      response.end(JSON.stringify({ extra: "x".repeat(1024 * 1024 + 1) }));
      return;
    }
    response.end(
      JSON.stringify({
        ok: true,
        data: {
          ...quote,
          ...(scenario === "wrong-version" ? { quoteVersion: "v2" } : {}),
        },
        ...(scenario === "mock" ? { meta: { mode: "mock" } } : {}),
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  f.config.supplierBaseUrl = "http://127.0.0.1:" + address.port;
  f.config.supplierAgentToken = f.sessions[1]!.token;
  // Normal requests must allow for cold fetch startup on a busy Windows host.
  // Only the deliberately stalled response uses a short deadline.
  f.config.supplierTimeoutMs = 5000;
  let sources = createPlanSources(f.config, createLedgerBoundary(f.config));
  try {
    assert.deepEqual(await sources.getQuote("quote_C", "v1"), quote);
    assert.equal(observedPath, "/api/v1/quotes/quote_C?version=v1");
    assert.equal(authenticated, true);
    scenario = "missing";
    await assert.rejects(sources.getQuote("quote_C", "v1"), {
      code: "NOT_FOUND",
    });
    for (const value of [
      "unauthorized",
      "redirect",
      "malformed",
      "large",
      "wrong-version",
      "timeout",
    ]) {
      scenario = value;
      f.config.supplierTimeoutMs = value === "timeout" ? 1000 : 5000;
      await assert.rejects(sources.getQuote("quote_C", "v1"), {
        code: "DEPENDENCY_UNAVAILABLE",
      });
      assert.ok(!observedPath.includes("should-not-follow"));
      if (value === "timeout") assert.equal(timeoutHeadersSent, true);
    }
    f.config.supplierTimeoutMs = 5000;
    f.config.mode = "real";
    sources = createPlanSources(f.config, createLedgerBoundary(f.config));
    scenario = "mock";
    await assert.rejects(sources.getQuote("quote_C", "v1"), {
      code: "DEPENDENCY_UNAVAILABLE",
    });
    scenario = "ok";
    assert.deepEqual(await sources.getQuote("quote_C", "v1"), quote);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    f.cleanup();
  }
});
