// Clean-directory runtime verification; creates only temporary mock business data.
import assert from "node:assert/strict";
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import { createHash } from "node:crypto";

const root = fileURLToPath(new URL("../", import.meta.url));
const data = resolve(root, "data");
mkdirSync(data, { recursive: true });
const stage = mkdtempSync(resolve(data, "verify-delivery-"));
let child;
async function stop() {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    await exited;
  }
}
try {
  const source = JSON.parse(
    readFileSync(resolve(root, "package.json"), "utf8"),
  );
  const archive = resolve(
    data,
    `delivery/chainpermit-procurement-${source.version}.tgz`,
  );
  const expected = readFileSync(archive + ".sha256", "utf8").split(/\s+/)[0];
  assert.equal(
    createHash("sha256").update(readFileSync(archive)).digest("hex"),
    expected,
  );
  const entries = execFileSync("tar", ["-tzf", archive], {
    encoding: "utf8",
    windowsHide: true,
  })
    .trim()
    .split(/\r?\n/);
  for (const entry of entries) {
    assert.ok(entry.startsWith("package/") && !entry.split("/").includes(".."));
    assert.ok(
      !/(?:^|\/)(?:\.env|data|node_modules|test|organizations)(?:\/|$)/.test(
        entry,
      ),
    );
    assert.ok(!/\.(?:pem|key|sqlite|db)$/.test(entry));
  }
  execFileSync("tar", ["-xzf", archive, "-C", stage], {
    windowsHide: true,
    stdio: "pipe",
  });
  const cwd = resolve(stage, "package");
  for (const file of [
    ".env.example",
    ".node-version",
    "npm-shrinkwrap.json",
    "HANDOFF.md",
  ])
    readFileSync(resolve(cwd, file));
  execFileSync(
    process.execPath,
    [process.env.npm_execpath, "ci", "--omit=dev", "--no-audit", "--no-fund"],
    { cwd, windowsHide: true, stdio: "pipe" },
  );
  execFileSync(process.execPath, ["scripts/setup-dev.mjs"], {
    cwd,
    windowsHide: true,
    stdio: "pipe",
  });
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  await new Promise((done) => listener.close(done));
  const env = {
    ...process.env,
    ...parseEnv(readFileSync(resolve(cwd, ".env"), "utf8")),
    PORT: String(port),
    HOST: "127.0.0.1",
    ORGP_CONNECTION_PROFILE: "",
    MOCK_READ_MODEL_PATH: "",
    SUPPLIER_BASE_URL: "",
    SUPPLIER_AGENT_TOKEN: "",
    PROCUREMENT_BASE_URL: `http://127.0.0.1:${port}`,
  };
  async function start() {
    child = spawn(process.execPath, ["--env-file=.env", "dist/src/server.js"], {
      cwd,
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    await new Promise((done, reject) => {
      const timer = setTimeout(
        () => reject(new Error("DELIVERY_START_TIMEOUT")),
        15000,
      );
      let output = "";
      child.stdout.on("data", (chunk) => {
        output += chunk;
        if (output.includes('"event":"started"')) {
          clearTimeout(timer);
          done();
        }
      });
      child.stderr.on("data", () => {});
      child.once("error", () => {
        clearTimeout(timer);
        reject(new Error("DELIVERY_START_FAILED"));
      });
      child.once("exit", () => {
        clearTimeout(timer);
        reject(new Error("DELIVERY_EXITED"));
      });
    });
  }
  function call(args) {
    return JSON.parse(
      execFileSync(
        process.execPath,
        ["--env-file=.env", "scripts/client.mjs", ...args],
        {
          cwd,
          env,
          windowsHide: true,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        },
      ),
    );
  }
  await start();
  const health = call(["supervisor", "GET", "/health"]);
  assert.equal(health.status, 200);
  assert.equal(health.body.data.mode, "mock");
  const template = JSON.parse(
    readFileSync(resolve(cwd, "fixtures/smoke-input.example.json"), "utf8"),
  );
  const task = {
    ...template.task,
    taskId: "package_verify_task",
    grantId: "package_verify_grant",
  };
  writeFileSync(resolve(cwd, "data/task.json"), JSON.stringify(task));
  assert.equal(
    call(["supervisor", "POST", "/api/v1/tasks", "data/task.json"]).status,
    200,
  );
  await stop();
  await start();
  const restored = call(["agent", "GET", "/api/v1/tasks/package_verify_task"]);
  assert.equal(restored.body.data.taskId, task.taskId);
  console.info(
    JSON.stringify(
      {
        status: "DELIVERY_RUNTIME_OK",
        mode: "mock",
        sha256: expected,
        checks: [
          "archive_scope",
          "clean_install",
          "health",
          "authenticated_task",
          "restart_persistence",
        ],
        fabric: "NOT_TESTED",
      },
      null,
      2,
    ),
  );
} catch {
  console.error(
    "DELIVERY_VERIFY_FAILED: check archive, npm registry/cache, tar, port and local directory permissions.",
  );
  process.exitCode = 1;
} finally {
  await stop();
  if (dirname(stage) !== data) throw new Error("DELIVERY_VERIFY_SCOPE_INVALID");
  rmSync(stage, { recursive: true, force: true });
}
