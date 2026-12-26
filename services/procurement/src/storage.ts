import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";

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
  {
    version: 4,
    sql: `ALTER TABLE operations ADD COLUMN input_json TEXT CHECK(input_json IS NULL OR json_valid(input_json));
      ALTER TABLE operations ADD COLUMN submission_protocol INTEGER NOT NULL DEFAULT 0 CHECK(submission_protocol IN (0,1));
      ALTER TABLE operations ADD COLUMN sync_pending INTEGER NOT NULL DEFAULT 1 CHECK(sync_pending IN (0,1));
      ALTER TABLE operations ADD COLUMN recovery_checked_at TEXT;
      CREATE TABLE runtime_owner(singleton INTEGER PRIMARY KEY CHECK(singleton=1),pid INTEGER NOT NULL CHECK(pid>0),nonce TEXT NOT NULL) STRICT;
      CREATE TRIGGER operations_input_immutable BEFORE UPDATE OF owner_identity,action,business_key,parameter_hash,input_json,submission_protocol ON operations
        BEGIN SELECT RAISE(ABORT,'Operation inputs are immutable'); END;
      CREATE TRIGGER operations_tx_immutable BEFORE UPDATE OF tx_id ON operations
        WHEN OLD.tx_id IS NOT NULL AND NEW.tx_id IS NOT OLD.tx_id
        BEGIN SELECT RAISE(ABORT,'Transaction identity is immutable'); END;
      CREATE TRIGGER operations_terminal_immutable BEFORE UPDATE OF status,validation_code ON operations
        WHEN OLD.status IN ('VALID','INVALID') AND (NEW.status IS NOT OLD.status OR NEW.validation_code IS NOT OLD.validation_code)
        BEGIN SELECT RAISE(ABORT,'Terminal commit evidence is immutable'); END;`,
  },
  {
    version: 5,
    sql: `CREATE TABLE evidence_files (
      evidence_id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('QUOTE_SNAPSHOT','AGENT_TRACE','EXECUTION_LOG')),
      sha256 TEXT NOT NULL CHECK(length(sha256)=64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
      owner_identity TEXT NOT NULL,
      content BLOB NOT NULL CHECK(length(content)<=5242880),
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX evidence_files_order ON evidence_files(order_id);
    CREATE TRIGGER evidence_files_immutable BEFORE UPDATE ON evidence_files
      BEGIN SELECT RAISE(ABORT,'Evidence bytes and metadata are immutable'); END;`,
  },
  {
    version: 6,
    sql: `ALTER TABLE operations ADD COLUMN prepared_transaction BLOB;
      CREATE TRIGGER operations_prepared_immutable BEFORE UPDATE OF prepared_transaction ON operations
        WHEN OLD.prepared_transaction IS NOT NULL AND NEW.prepared_transaction IS NOT OLD.prepared_transaction
        BEGIN SELECT RAISE(ABORT,'Prepared transaction is immutable'); END;`,
  },
  {
    version: 7,
    sql: `DROP TRIGGER tasks_immutable;
      CREATE TRIGGER tasks_immutable BEFORE UPDATE ON tasks
      WHEN NEW.task_id IS NOT OLD.task_id OR NEW.grant_id IS NOT OLD.grant_id
        OR NEW.owner_identity IS NOT OLD.owner_identity OR NEW.agent_identity IS NOT OLD.agent_identity
        OR NEW.created_at IS NOT OLD.created_at
        OR json_extract(NEW.input_json,'$.taskId') IS NOT OLD.task_id
        OR json_extract(NEW.input_json,'$.grantId') IS NOT OLD.grant_id
        OR EXISTS(SELECT 1 FROM operations WHERE action='CreateGrant' AND business_key=OLD.grant_id)
        OR EXISTS(SELECT 1 FROM plans WHERE task_id=OLD.task_id)
      BEGIN SELECT RAISE(ABORT,'Task inputs are immutable'); END;`,
  },
  {
    version: 8,
    sql: `CREATE TABLE archived_tasks (
      task_id TEXT PRIMARY KEY REFERENCES tasks(task_id),
      archived_at TEXT NOT NULL
    ) STRICT;`,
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

// Keep the write lock on a separate SQLite connection so business writes
// remain possible. The OS releases it on process exit, even after a crash.
function lockOwner(db: DatabaseSync) {
  const file = db.prepare("PRAGMA database_list").get()!.file;
  if (!file) return;
  const owner = new DatabaseSync(`${file}.owner.sqlite`);
  try {
    owner.exec("BEGIN IMMEDIATE");
    return owner;
  } catch (error) {
    owner.close();
    if ((error as { errcode?: number }).errcode === 5)
      throw new Error("Another procurement process owns this database.");
    throw error;
  }
}

export function claimStorage(db: DatabaseSync): () => void {
  const owner = lockOwner(db);
  const nonce = owner ? `locked:${randomUUID()}` : randomUUID();
  try {
    return registerOwner(db, nonce, owner);
  } catch (error) {
    owner?.close();
    throw error;
  }
}

function registerOwner(db: DatabaseSync, nonce: string, owner?: DatabaseSync) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const previous = db
      .prepare("SELECT pid, nonce FROM runtime_owner WHERE singleton=1")
      .get();
    // Older processes did not take the SQLite lock. Respect their PID.
    if (previous && !(owner && String(previous.nonce).startsWith("locked:"))) {
      let alive = true;
      try {
        process.kill(Number(previous.pid), 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") alive = false;
      }
      if (alive)
        throw new Error("Another procurement process owns this database.");
    }
    db.prepare("INSERT OR REPLACE INTO runtime_owner VALUES(1,?,?)").run(
      process.pid,
      nonce,
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return () => {
    try {
      db.prepare("DELETE FROM runtime_owner WHERE singleton=1 AND nonce=?").run(
        nonce,
      );
    } finally {
      owner?.close();
    }
  };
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
      const populated = ["tasks", "plans", "operations", "evidence_files"].some(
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
