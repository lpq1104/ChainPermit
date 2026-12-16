import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, verify } from "node:crypto";
import { writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { loadOrgP } from "../src/orgp.js";
import { loadConfig } from "../src/config.js";
import { createLedgerBoundary } from "../src/ledger.js";
import { buildApp } from "../src/app.js";
import { identityFixture } from "./orgp-fixture.js";

test("OrgP binds distinct sessions to distinct certificates and verifiable SDK signatures", async () => {
  const f = await identityFixture();
  try {
    const provider = loadOrgP(f.profilePath, f.sessions);
    assert.equal(
      f.sessions[0]!.canonicalIdentity,
      "x509::/O=OrgP/OU=client/CN=supervisor::/CN=TemporaryOrgPCA",
    );
    const message = Buffer.from("temporary signature isolation check");
    const digest = createHash("sha256").update(message).digest();
    for (const [i, principal] of f.sessions.entries()) {
      const binding = provider.forPrincipal(principal, principal.role);
      const signature = await binding.signer(digest);
      assert.equal(binding.identity.mspId, "OrgPMSP");
      assert.ok(verify("sha256", message, f.certificates[i]!, signature));
      assert.ok(!verify("sha256", message, f.certificates[1 - i]!, signature));
      assert.throws(
        () =>
          provider.forPrincipal(
            principal,
            principal.role === "agent" ? "supervisor" : "agent",
          ),
        { code: "IDENTITY_MISMATCH", statusCode: 403 },
      );
      assert.throws(
        () =>
          provider.forPrincipal(
            { ...principal, canonicalIdentity: "x509::forged" },
            principal.role,
          ),
        { code: "IDENTITY_MISMATCH" },
      );
    }
    assert.deepEqual(provider.connection, {
      mspId: "OrgPMSP",
      channel: "chainpermit",
      chaincode: "chainpermit",
      peerEndpoint: "localhost:7051",
      peerHostAlias: "peer0.orgp.example.com",
    });
  } finally {
    f.cleanup();
  }
});

test("OrgP rejects wrong sessions, swapped role mappings and mismatched certificate pins", async () => {
  const f = await identityFixture();
  try {
    assert.throws(
      () =>
        loadOrgP(f.profilePath, [
          { ...f.sessions[0]!, role: "agent" },
          f.sessions[1]!,
        ]),
      /SESSION_IDENTITY_MISMATCH/,
    );
    f.registry.identities[0]!.certificateSha256 = "0".repeat(64);
    writeFileSync(f.registryPath, JSON.stringify(f.registry));
    assert.throws(
      () => loadOrgP(f.profilePath, f.sessions),
      /CERT_DIGEST_MISMATCH/,
    );
    f.registry.identities[0]!.certificateSha256 = createHash("sha256")
      .update(f.certificates[0]!)
      .digest("hex");
    f.registry.identities[0]!.role = "agent";
    writeFileSync(f.registryPath, JSON.stringify(f.registry));
    assert.throws(
      () => loadOrgP(f.profilePath, f.sessions),
      /IDENTITY_MAP_MISMATCH/,
    );
  } finally {
    f.cleanup();
  }
});

test("OrgP rejects wrong keys, ambiguous key directories, missing credentials and wrong endpoints", async () => {
  const f = await identityFixture();
  try {
    const keyPath = join(f.directory, "network/supervisor/keys/key_sk");
    const original = readFileSync(keyPath);
    writeFileSync(
      keyPath,
      readFileSync(join(f.directory, "network/agent/keys/key_sk")),
    );
    assert.throws(() => loadOrgP(f.profilePath, f.sessions), /KEY_MISMATCH/);
    writeFileSync(keyPath, original);
    const extra = f.write(
      "network/supervisor/keys/extra.pem",
      original.toString(),
    );
    assert.throws(
      () => loadOrgP(f.profilePath, f.sessions),
      /KEY_COUNT_INVALID/,
    );
    rmSync(extra);
    f.profile.peerEndpoint = "localhost:65536";
    writeFileSync(f.profilePath, JSON.stringify(f.profile));
    assert.throws(() => loadOrgP(f.profilePath, f.sessions), /PROFILE_INVALID/);
    f.profile.peerEndpoint = "localhost:7051";
    writeFileSync(f.profilePath, JSON.stringify(f.profile));
    rmSync(keyPath);
    assert.throws(
      () => loadOrgP(f.profilePath, f.sessions),
      /KEY_COUNT_INVALID/,
    );
    rmSync(join(f.directory, "network/supervisor/cert.pem"));
    assert.throws(
      () => loadOrgP(f.profilePath, f.sessions),
      /CREDENTIALS_MISSING/,
    );
  } finally {
    f.cleanup();
  }
});

test("OrgP rejects expired clients and actual certificate identity mismatches even with updated pins", async () => {
  const expired = await identityFixture(true);
  try {
    assert.throws(
      () => loadOrgP(expired.profilePath, expired.sessions),
      /CERT_INVALID/,
    );
  } finally {
    expired.cleanup();
  }
  const f = await identityFixture();
  try {
    f.write("network/supervisor/cert.pem", f.certificates[1]!.toString());
    f.registry.identities[0]!.certificateSha256 = createHash("sha256")
      .update(f.certificates[1]!)
      .digest("hex");
    writeFileSync(f.registryPath, JSON.stringify(f.registry));
    assert.throws(
      () => loadOrgP(f.profilePath, f.sessions),
      /CERT_IDENTITY_MISMATCH/,
    );
    f.write("network/supervisor/cert.pem", f.certificates[0]!.toString());
    f.registry.identities[0]!.certificateSha256 = createHash("sha256")
      .update(f.certificates[0]!)
      .digest("hex");
    f.registry.identities[0]!.certificatePath = "agent/cert.pem";
    writeFileSync(f.registryPath, JSON.stringify(f.registry));
    assert.throws(
      () => loadOrgP(f.profilePath, f.sessions),
      /IDENTITY_PATH_MISMATCH/,
    );
    f.write("network/ca.pem", f.certificates[1]!.toString());
    assert.throws(() => loadOrgP(f.profilePath, f.sessions), /TLS_CA_INVALID/);
  } finally {
    f.cleanup();
  }
});

test("configured signing identities do not report Gateway UP; failures stay sanitized and mock never loads keys", async () => {
  const f = await identityFixture();
  try {
    const config = loadConfig({
      ...f.env,
      SERVICE_MODE: "real",
      AUTH_SESSIONS_JSON: JSON.stringify(f.sessions),
      DEFAULT_AGENT_ALIAS: "orgp-agent",
      ORGP_CONNECTION_PROFILE: f.profilePath,
    });
    const boundary = createLedgerBoundary(config);
    assert.ok(boundary.identities);
    assert.equal(boundary.health().status, "DOWN");
    boundary.close();
    config.commitWaitMs = 200;
    const { app } = await buildApp(config);
    try {
      const response = await app.inject({ url: "/health" });
      assert.equal(response.statusCode, 503);
      assert.equal(response.json().data.dependencies.fabric.status, "DOWN");
      assert.ok(!response.body.includes("BEGIN CERTIFICATE"));
      assert.ok(!response.body.includes(f.sessions[0]!.token));
    } finally {
      await app.close();
    }
    const missing = createLedgerBoundary({
      ...config,
      orgpConnectionProfile: join(f.directory, "missing.json"),
    });
    assert.equal(missing.health().status, "DOWN");
    assert.equal(missing.health().message, "CREDENTIALS_MISSING");
    assert.equal(missing.identities, undefined);
    const mock = createLedgerBoundary({ ...config, mode: "mock" });
    assert.equal(mock.identities, undefined);
    assert.throws(() =>
      loadConfig({ ...f.env, ORGP_CONNECTION_PROFILE: f.profilePath }),
    );
  } finally {
    f.cleanup();
  }
});
