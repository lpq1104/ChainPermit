import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";
import { fixture } from "./helpers.js";

test("configuration rejects missing, duplicate and placeholder credentials without leaking values", () => {
  const f = fixture();
  try {
    assert.throws(() => loadConfig({}), /Invalid procurement configuration/);
    assert.throws(() => loadConfig({ ...f.env, PORT: "3101oops" }));
    assert.throws(() => loadConfig({ ...f.env, RECOVERY_INTERVAL_MS: "0" }));
    assert.throws(() => loadConfig({ ...f.env, RECOVERY_BATCH_SIZE: "1000" }));
    assert.throws(() => loadConfig({ ...f.env, DATABASE_PATH: ":memory:" }));
    assert.throws(() =>
      loadConfig({ ...f.env, DEFAULT_AGENT_ALIAS: "not-registered" }),
    );
    assert.throws(() => loadConfig({ ...f.env, CORS_ALLOWED_ORIGINS: "*" }));
    assert.throws(() => loadConfig({ ...f.env, SERVICE_MODE: "real" }));
    assert.throws(() =>
      loadConfig({ ...f.env, SUPPLIER_BASE_URL: "http://localhost:3102" }),
    );
    assert.throws(() =>
      loadConfig({
        ...f.env,
        SUPPLIER_BASE_URL: "http://name:secret@localhost:3102",
        SUPPLIER_AGENT_TOKEN: f.sessions[1]!.token,
      }),
    );
    const realSessions = f.sessions.map((s) => ({
      ...s,
      canonicalIdentity: "x509::" + s.identityAlias,
    }));
    assert.throws(() =>
      loadConfig({
        ...f.env,
        AUTH_SESSIONS_JSON: JSON.stringify(realSessions),
        SERVICE_MODE: "real",
        MOCK_READ_MODEL_PATH: "./fixture.json",
      }),
    );
    const duplicates = structuredClone(f.sessions);
    duplicates[1]!.canonicalIdentity = duplicates[0]!.canonicalIdentity;
    assert.throws(() =>
      loadConfig({ ...f.env, AUTH_SESSIONS_JSON: JSON.stringify(duplicates) }),
    );
    const placeholder = structuredClone(f.sessions);
    placeholder[0]!.token = "REPLACE_WITH_RANDOM_SUPERVISOR_TOKEN";
    assert.throws(() =>
      loadConfig({ ...f.env, AUTH_SESSIONS_JSON: JSON.stringify(placeholder) }),
    );
    try {
      loadConfig({ ...f.env, AUTH_SESSIONS_JSON: f.sessions[0]!.token });
    } catch (error) {
      assert.ok(!String(error).includes(f.sessions[0]!.token));
    }
  } finally {
    f.cleanup();
  }
});
