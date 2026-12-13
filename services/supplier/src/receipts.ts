import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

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

export class Receipts {
  private db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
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

  accept(event: Confirmation): 'pending' | 'accepted' | 'replayed' {
    if (event.status !== 'VALID') return 'pending';
    if (!/^[a-zA-Z0-9_-]{1,96}$/.test(event.orderId) || !event.txId ||
        event.confirmationId !== confirmationId(event.orderId)) throw new Error('INVALID_ARGUMENT');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const prior = this.db.prepare('SELECT tx_id FROM confirmations WHERE order_id=?').get(event.orderId);
      if (prior && prior.tx_id !== event.txId) throw new Error('IDEMPOTENCY_CONFLICT');
      if (!prior) {
        const now = new Date().toISOString();
        this.db.prepare('INSERT INTO confirmations VALUES (?, ?, ?, ?)')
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

  count() { return this.db.prepare('SELECT count(*) AS n FROM supplier_business').get()!.n; }
  close() { this.db.close(); }
}
