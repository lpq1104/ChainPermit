import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openStorage } from "../src/storage.js";
import { fingerprint, OperationRepository } from "../src/operations.js";
import { fixture } from "./helpers.js";

test(
  "CLI starts a real HTTP listener and recovers the same operation after a process restart",
  { timeout: 45000 },
  async () => {
    const f = fixture();
    const db = openStorage(f.config.databasePath);
    const repository = new OperationRepository(db);
    const operation = repository.begin({
      ownerIdentity: "mock:agent",
      action: "ConsumePermitAndCreateOrder",
      businessKey: "request_restart",
      parameterHash: fingerprint({ permitId: "p" }),
      requestId: "request_restart",
    }).operation;
    repository.attachTransaction(
      operation.operationId,
      "mock:agent",
      "tx_restart",
    );
    db.close();
    const envPath = join(f.directory, ".env");
    writeFileSync(
      envPath,
      `SERVICE_MODE=mock\nAUTH_SESSIONS_JSON='${f.env.AUTH_SESSIONS_JSON}'\nDATABASE_PATH=${f.config.databasePath}\n`,
    );
    const listener = createServer();
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const address = listener.address();
    assert.ok(address && typeof address === "object");
    const port = address.port;
    await new Promise<void>((resolve, reject) =>
      listener.close((error) => (error ? reject(error) : resolve())),
    );
    let child: ChildProcess | undefined;
    let output = "";
    async function start() {
      const instance = spawn(
        process.execPath,
        [
          `--env-file=${envPath}`,
          fileURLToPath(new URL("../src/server.js", import.meta.url)),
        ],
        {
          env: {
            ...process.env,
            PORT: String(port),
            HOST: "127.0.0.1",
            SERVICE_MODE: "mock",
            DATABASE_PATH: f.config.databasePath,
            AUTH_SESSIONS_JSON: f.env.AUTH_SESSIONS_JSON,
          },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        },
      );
      child = instance;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("CLI startup timed out.")),
          15000,
        );
        instance.once("error", () => {
          clearTimeout(timer);
          reject(new Error("Cannot spawn CLI."));
        });
        instance.once("exit", () => {
          clearTimeout(timer);
          reject(new Error("CLI exited before readiness."));
        });
        instance.stdout!.on("data", (chunk: Buffer) => {
          output += chunk.toString();
          if (output.includes('"event":"started"')) {
            clearTimeout(timer);
            resolve();
          }
        });
        instance.stderr!.on("data", (chunk: Buffer) => {
          output += chunk.toString();
        });
      });
    }
    async function stop() {
      if (child && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGTERM");
        await exited;
      }
      child = undefined;
      output = "";
    }
    try {
      for (let round = 0; round < 2; round++) {
        await start();
        const base = `http://127.0.0.1:${port}`;
        const health = await fetch(base + "/health");
        assert.equal(health.status, 200);
        const result = await fetch(
          base + "/api/v1/operations/" + operation.operationId,
          { headers: f.authorization(1) },
        );
        assert.equal(result.status, 200);
        const body = (await result.json()) as {
          data: { status: string; txId: string; operationId: string };
        };
        assert.equal(body.data.status, "UNKNOWN");
        assert.equal(body.data.txId, "tx_restart");
        assert.equal(body.data.operationId, operation.operationId);
        for (const session of f.sessions)
          assert.ok(!output.includes(session.token));
        await stop();
      }
    } finally {
      await stop();
      f.cleanup();
    }
  },
);
