import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync, unlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { TestContext } from "node:test";
import { promisify } from "node:util";

export async function run(env: NodeJS.ProcessEnv, name: string, ...args: string[]) {
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "src/" + name + ".ts", ...args],
    { env: { ...process.env, ...env }, timeout: 20000 });
  return stdout.trim();
}

export async function takeSnapshot(t: TestContext, env: NodeJS.ProcessEnv, orderId: string, evidenceId: string, file?: string) {
  const path = await run(env, "snapshot", orderId, "--evidence", evidenceId, ...file ? ["--file", file] : []);
  assert.equal(dirname(path), resolve("output"));
  assert.match(path, /(?:real|mock)-[a-f\d-]{36}\.json$/);
  t.after(() => unlinkSync(path));
  const text = readFileSync(path, "utf8");
  assert.doesNotMatch(text, /contentBase64|BEGIN PRIVATE|AUDITOR_TOKEN|Authorization/);
  return { path, report: JSON.parse(text) };
}
