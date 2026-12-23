import { test } from "node:test";
import assert from "node:assert/strict";
import { bindStorageMode, openStorage } from "../src/storage.js";
import { OperationRepository, fingerprint } from "../src/operations.js";
import { fixture } from "./helpers.js";

const input = {
  ownerIdentity: "mock:agent",
  action: "ConsumePermitAndCreateOrder" as const,
  businessKey: "req_01",
  parameterHash: fingerprint({ permitId: "permit_01", amount: 190000 }),
  requestId: "req_01",
  resourceType: "Execution" as const,
};

test("schema v1 upgrades without losing operations; unclassified old records cannot become real", () => {
  const f = fixture();
  let db = openStorage(f.config.databasePath);
  try {
    const op = new OperationRepository(db).begin(input).operation;
    // Construct the exact phase-1 schema in this isolated temporary database.
    db.exec(`DROP TABLE archived_tasks; DROP TRIGGER tasks_immutable; DROP TRIGGER plans_input_immutable;
      DROP TABLE runtime_mode;
      DROP TABLE runtime_owner;
      DROP TABLE evidence_files;
      DROP TRIGGER operations_input_immutable; DROP TRIGGER operations_tx_immutable; DROP TRIGGER operations_terminal_immutable;
      ALTER TABLE operations DROP COLUMN input_json;
      ALTER TABLE operations DROP COLUMN submission_protocol;
      ALTER TABLE operations DROP COLUMN sync_pending;
      ALTER TABLE operations DROP COLUMN recovery_checked_at;
      ALTER TABLE operations DROP COLUMN not_submitted;
      ALTER TABLE operations DROP COLUMN error_json;
      DROP TRIGGER operations_prepared_immutable;
      ALTER TABLE operations DROP COLUMN prepared_transaction;
      DELETE FROM schema_migrations WHERE version IN (2,3,4,5,6,7,8);`);
    db.close();
    db = openStorage(f.config.databasePath);
    assert.equal(
      db.prepare("SELECT COUNT(*) n FROM schema_migrations").get()!.n,
      8,
    );
    assert.equal(
      new OperationRepository(db).getOwned(op.operationId, input.ownerIdentity)
        .status,
      "PENDING",
    );
    assert.throws(() => bindStorageMode(db, "real"), /Unclassified legacy/);
    bindStorageMode(db, "mock");
    assert.equal(
      db.prepare("SELECT mode FROM runtime_mode").get()!.mode,
      "mock",
    );
  } finally {
    db.close();
    f.cleanup();
  }
});

test("migration, foreign keys and approval uniqueness survive reopening", () => {
  const f = fixture();
  let db = openStorage(f.config.databasePath);
  try {
    assert.equal(
      db.prepare("SELECT COUNT(*) n FROM schema_migrations").get()!.n,
      8,
    );
    assert.throws(() =>
      db
        .prepare(
          `INSERT INTO plans VALUES('p','missing','{}','PendingApproval','now')`,
        )
        .run(),
    );
    db.prepare(
      `INSERT INTO tasks VALUES('t','g','owner','agent','{}','now')`,
    ).run();
    db.prepare(
      `INSERT INTO plans VALUES('p','t','{}','PendingApproval','now')`,
    ).run();
    const repo = new OperationRepository(db);
    const first = repo.begin(input).operation;
    const second = repo.begin({ ...input, businessKey: "req_02" }).operation;
    db.prepare("INSERT INTO approval_links VALUES(?,?,?)").run(
      "p",
      "a",
      first.operationId,
    );
    assert.throws(() =>
      db
        .prepare("INSERT INTO approval_links VALUES(?,?,?)")
        .run("p", "a2", second.operationId),
    );
    db.close();
    db = openStorage(f.config.databasePath);
    assert.equal(
      db.prepare("SELECT COUNT(*) n FROM schema_migrations").get()!.n,
      8,
    );
    assert.equal(db.prepare("SELECT COUNT(*) n FROM tasks").get()!.n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM plans").get()!.n, 1);
    assert.equal(
      db.prepare("SELECT COUNT(*) n FROM approval_links").get()!.n,
      1,
    );
  } finally {
    db.close();
    f.cleanup();
  }
});

test("operation scope, conflict rollback and persistent UNKNOWN prevent duplicate attempts", () => {
  const f = fixture();
  let db = openStorage(f.config.databasePath);
  try {
    let repo = new OperationRepository(db);
    const op = repo.begin(input).operation;
    assert.equal(repo.begin(input).operation.operationId, op.operationId);
    assert.throws(
      () => repo.begin({ ...input, parameterHash: fingerprint({ amount: 1 }) }),
      /differs/,
    );
    // A rejected input must not leave an open SQLite transaction.
    assert.equal(repo.begin(input).replayed, true);
    assert.throws(() => repo.getOwned(op.operationId, "other"), /not found/);
    repo.attachTransaction(op.operationId, input.ownerIdentity, "tx_01");
    assert.throws(() =>
      repo.attachTransaction(op.operationId, input.ownerIdentity, "tx_02"),
    );
    db.close();
    db = openStorage(f.config.databasePath);
    repo = new OperationRepository(db);
    assert.equal(repo.recoverInterrupted(), 1);
    assert.equal(repo.recoverInterrupted(), 0);
    const recovered = repo.getOwned(op.operationId, input.ownerIdentity);
    assert.equal(recovered.status, "UNKNOWN");
    assert.equal(recovered.txId, "tx_01");
    assert.equal(repo.begin(input).operation.operationId, op.operationId);
    assert.equal(repo.listUnresolved().length, 1);
    assert.ok(!JSON.stringify(recovered).includes("ownerIdentity"));
    assert.ok(!JSON.stringify(recovered).includes("parameterHash"));
  } finally {
    db.close();
    f.cleanup();
  }
});

test("final states require matching transaction evidence and cannot be reset", () => {
  const f = fixture();
  const db = openStorage(f.config.databasePath);
  try {
    const repo = new OperationRepository(db);
    const op = repo.begin(input).operation;
    assert.throws(() =>
      repo.recordCommit(op.operationId, input.ownerIdentity, {
        status: "VALID",
        txId: "tx_01",
        validationCode: "VALID",
        data: {},
      }),
    );
    repo.attachTransaction(op.operationId, input.ownerIdentity, "tx_01");
    repo.markUnknown(op.operationId, input.ownerIdentity);
    repo.recordCommit(op.operationId, input.ownerIdentity, {
      status: "VALID",
      txId: "tx_01",
      validationCode: "VALID",
      data: {},
    });
    assert.equal(
      repo.getOwned(op.operationId, input.ownerIdentity).status,
      "VALID",
    );
    assert.throws(() => repo.markUnknown(op.operationId, input.ownerIdentity));
    assert.equal(repo.begin(input).replayed, true);
    const other = repo.begin({ ...input, businessKey: "req_02" }).operation;
    repo.attachTransaction(other.operationId, input.ownerIdentity, "tx_02");
    repo.recordCommit(other.operationId, input.ownerIdentity, {
      status: "INVALID",
      txId: "tx_02",
      validationCode: "MVCC_READ_CONFLICT",
    });
    assert.throws(
      () => repo.begin({ ...input, businessKey: "req_02" }),
      /Reconcile/,
    );
  } finally {
    db.close();
    f.cleanup();
  }
});

test("operation fingerprints ignore object order but do not act as plan hashes", () => {
  assert.equal(
    fingerprint({ a: 1, b: { c: 2 } }),
    fingerprint({ b: { c: 2 }, a: 1 }),
  );
  assert.notEqual(fingerprint({ a: [1, 2] }), fingerprint({ a: [2, 1] }));
  assert.throws(() => fingerprint({ a: undefined }));
});
