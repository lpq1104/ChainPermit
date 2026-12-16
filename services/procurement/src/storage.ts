import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

// These tables are application inputs/recovery metadata, not a ledger mirror.
const migrations = [
  {
    version: 1,
    sql: `
    CREATE TABLE tasks (
      task_id TEXT PRIMARY KEY,
      grant_id TEXT NOT NULL UNIQUE,
      owner_identity TEXT NOT NULL,
      agent_identity TEXT NOT NULL,
      input_json TEXT NOT NULL CHECK(json_valid(input_json)),
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE plans (
      plan_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(task_id),
      input_json TEXT NOT NULL CHECK(json_valid(input_json)),
      status TEXT NOT NULL CHECK(status IN ('PendingApproval','Approved')),
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE operations (
      operation_id TEXT PRIMARY KEY,
      owner_identity TEXT NOT NULL,
      action TEXT NOT NULL,
      business_key TEXT NOT NULL,
      parameter_hash TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('PENDING','UNKNOWN','VALID','INVALID')),
      tx_id TEXT,
      validation_code TEXT,
      resource_type TEXT,
      resource_id TEXT,
      request_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK(status NOT IN ('VALID','INVALID') OR tx_id IS NOT NULL),
      CHECK(status != 'VALID' OR (validation_code IS NOT NULL AND validation_code = 'VALID')),
      CHECK(status != 'INVALID' OR (validation_code IS NOT NULL AND validation_code != 'VALID'))
    ) STRICT;
    CREATE UNIQUE INDEX operations_active_key
      ON operations(owner_identity,action,business_key)
      WHERE status IN ('PENDING','UNKNOWN','VALID');
    CREATE INDEX operations_recovery ON operations(status,created_at);
    CREATE TABLE approval_links (
      plan_id TEXT PRIMARY KEY REFERENCES plans(plan_id),
      approval_id TEXT NOT NULL UNIQUE,
      operation_id TEXT NOT NULL UNIQUE REFERENCES operations(operation_id)
    ) STRICT;
  `,
  },
  {
    version: 2,
    sql: `CREATE TABLE runtime_mode (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),
      mode TEXT NOT NULL CHECK(mode IN ('mock','real'))
    ) STRICT;
    CREATE TRIGGER tasks_immutable BEFORE UPDATE ON tasks
      BEGIN SELECT RAISE(ABORT,'Task inputs are immutable'); END;
    CREATE TRIGGER plans_input_immutable BEFORE UPDATE OF plan_id,task_id,input_json,created_at ON plans
      BEGIN SELECT RAISE(ABORT,'Plan inputs are immutable'); END;
    `,
  },
  {
    version: 3,
    sql: `ALTER TABLE operations ADD COLUMN not_submitted INTEGER NOT NULL DEFAULT 0
      CHECK(not_submitted IN (0,1));
      ALTER TABLE operations ADD COLUMN error_json TEXT CHECK(error_json IS NULL OR json_valid(error_json));`,
  },
];

export function openStorage(path: string): DatabaseSync {
  if (path !== ":memory:")
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true });
  try {
    db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;",
    );
    db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL
    ) STRICT;`);
    const existing = db
      .prepare("SELECT version FROM schema_migrations ORDER BY version")
      .all();
    if (existing.some((row) => Number(row.version) > migrations.length)) {
      throw new Error("Database schema is newer than this service.");
    }
    for (const migration of migrations) {
      if (existing.some((row) => row.version === migration.version)) continue;
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec(migration.sql);
        db.prepare(
          "INSERT INTO schema_migrations(version,applied_at) VALUES(?,?)",
        ).run(migration.version, new Date().toISOString());
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// Bind a database to one trust mode. Never treat persisted mock inputs or
// recovery records as real data merely by changing an environment variable.
export function bindStorageMode(db: DatabaseSync, mode: "mock" | "real"): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const stored = db
      .prepare("SELECT mode FROM runtime_mode WHERE singleton=1")
      .get();
    if (stored && stored.mode !== mode)
      throw new Error("Database mode differs. Use a separate database.");
    if (!stored) {
      const populated = ["tasks", "plans", "operations"].some(
        (table) =>
          Number(db.prepare(`SELECT COUNT(*) n FROM ${table}`).get()!.n) > 0,
      );
      if (populated && mode === "real")
        throw new Error("Unclassified legacy database cannot be used as real.");
      db.prepare("INSERT INTO runtime_mode(singleton,mode) VALUES(1,?)").run(
        mode,
      );
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
