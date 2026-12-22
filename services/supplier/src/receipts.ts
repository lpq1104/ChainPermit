import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';

export function confirmationId(orderId: string) {
  return 'c_' + createHash('sha256').update(orderId).digest('hex');
}

// Only the OrgS adapter may supply verified confirmations. Never accept these fields from HTTP.
export type Confirmation = {
  orderId: string;
  confirmationId: string;
  txId: string;
  status: 'VALID' | 'UNKNOWN' | 'INVALID';
};

export type Resource = 'Order' | 'Evidence';
export type Operation = {
  operationId: string;
  resourceType: Resource;
  resourceId: string;
  txId: string;
  status: 'UNKNOWN' | 'PENDING' | 'VALID' | 'INVALID';
  validationCode?: string;
  createdAt: string;
  updatedAt: string;
};
export type FileRecord = {
  orderId: string;
  evidenceId: string;
  kind: string;
  sha256: string;
  content: Uint8Array;
};
export class Receipts {
  private db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS catalog_quotes (
        quote_id TEXT PRIMARY KEY, payload TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS operations (
        owner TEXT NOT NULL, operationId TEXT PRIMARY KEY, resourceType TEXT NOT NULL,
        resourceId TEXT NOT NULL, txId TEXT UNIQUE NOT NULL, status TEXT NOT NULL,
        validationCode TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS active_supplier_operation
        ON operations(owner,resourceType,resourceId) WHERE status != 'INVALID';
      CREATE TABLE IF NOT EXISTS supplier_evidence (
        owner TEXT NOT NULL, evidenceId TEXT PRIMARY KEY, orderId TEXT NOT NULL,
        kind TEXT NOT NULL, sha256 TEXT NOT NULL, content BLOB NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS confirmations (
        order_id TEXT PRIMARY KEY, confirmation_id TEXT UNIQUE NOT NULL,
        tx_id TEXT NOT NULL, recorded_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS supplier_business (
        order_id TEXT PRIMARY KEY REFERENCES confirmations(order_id),
        accepted_at TEXT NOT NULL
      ) STRICT;
    `);
  }

  catalog(): Array<Record<string,unknown>> {
    return this.db.prepare('SELECT payload FROM catalog_quotes ORDER BY rowid DESC').all()
      .map(row => JSON.parse(String(row.payload)));
  }

  addQuote(quote: Record<string,unknown>) {
    this.db.prepare('INSERT INTO catalog_quotes VALUES (?,?)').run(String(quote.quoteId), JSON.stringify(quote));
  }

  accept(event: Confirmation): 'pending' | 'accepted' | 'replayed' {
    if (event.status !== 'VALID') return 'pending';
    if (
      !/^[a-zA-Z0-9_-]{1,96}$/.test(event.orderId) ||
      !event.txId ||
      event.confirmationId !== confirmationId(event.orderId)
    )
      throw new Error('INVALID_ARGUMENT');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const prior = this.db
        .prepare('SELECT tx_id FROM confirmations WHERE order_id=?')
        .get(event.orderId);
      if (prior && prior.tx_id !== event.txId) throw new Error('IDEMPOTENCY_CONFLICT');
      if (!prior) {
        const now = new Date().toISOString();
        this.db
          .prepare('INSERT INTO confirmations VALUES (?, ?, ?, ?)')
          .run(event.orderId, event.confirmationId, event.txId, now);
        this.db.prepare('INSERT INTO supplier_business VALUES (?, ?)').run(event.orderId, now);
      }
      this.db.exec('COMMIT');
      return prior ? 'replayed' : 'accepted';
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  operation(owner: string, operationId: string): Operation | undefined {
    const row = this.db
      .prepare('SELECT * FROM operations WHERE owner=? AND operationId=?')
      .get(owner, operationId);
    if (!row) return;
    delete row.owner;
    if (row.validationCode === null) delete row.validationCode;
    return row as Operation;
  }
  active(owner: string, type: Resource, id: string) {
    const row = this.db
      .prepare(
        `SELECT operationId FROM operations WHERE owner=? AND resourceType=? AND resourceId=? AND status!='INVALID'`,
      )
      .get(owner, type, id);
    if (row) return this.operation(owner, String(row.operationId));
  }
  begin(owner: string, type: Resource, id: string, tx: string) {
    const now = new Date().toISOString(),
      op = 'op_' + randomUUID();
    this.db
      .prepare(
        `INSERT INTO operations VALUES (?,?,?,?,?,'PENDING',NULL,?,?)
       ON CONFLICT(owner,resourceType,resourceId) WHERE status!='INVALID' DO NOTHING`,
      )
      .run(owner, op, type, id, tx, now, now);
    const row = this.active(owner, type, id)!;
    return { op: row, created: row.operationId === op };
  }
  update(owner: string, op: Operation, status: Operation['status'], code?: string) {
    this.db
      .prepare(
        `UPDATE operations SET status=?,validationCode=?,updatedAt=?
       WHERE owner=? AND operationId=? AND status IN ('PENDING','UNKNOWN')`,
      )
      .run(status, code ?? null, new Date().toISOString(), owner, op.operationId);
    return this.operation(owner, op.operationId)!;
  }
  pending(owner: string) {
    return this.db
      .prepare(`SELECT operationId FROM operations WHERE owner=? AND status IN ('PENDING','UNKNOWN')`)
      .all(owner)
      .map((row) => String(row.operationId));
  }
  file(owner: string, evidenceId: string): FileRecord | undefined {
    const row = this.db
      .prepare(
        'SELECT orderId,evidenceId,kind,sha256,content FROM supplier_evidence WHERE owner=? AND evidenceId=?',
      )
      .get(owner, evidenceId);
    return row as FileRecord | undefined;
  }
  save(owner: string, file: FileRecord) {
    this.db
      .prepare('INSERT INTO supplier_evidence VALUES (?,?,?,?,?,?) ON CONFLICT(evidenceId) DO NOTHING')
      .run(owner, file.evidenceId, file.orderId, file.kind, file.sha256, file.content);
    return this.file(owner, file.evidenceId);
  }
  count() {
    return this.db.prepare('SELECT count(*) AS n FROM supplier_business').get()!.n;
  }
  close() {
    this.db.close();
  }
}
