import { randomBytes, randomUUID, createHash, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const bindings = {
  supervisor: { organization: 'OrgP', identity: 'orgp-supervisor' },
  supplier: { organization: 'OrgS', identity: 'orgs-supplier-01' },
  auditor: { organization: 'OrgA', identity: 'orga-auditor' },
};
export const suppliers = ['orgs-supplier-01','orgs-supplier-02','orgs-supplier-03'];
export function issueInvite(db, role, hours, target) {
  const { organization, identity } = bindings[role];
  const choices = role === 'supplier' ? suppliers : [identity];
  db.exec('BEGIN IMMEDIATE');
  try {
    const now = Date.now();
    const available = choices.filter(id => (!target || target === id) &&
      !db.prepare('SELECT 1 FROM accounts WHERE identity=? AND enabled=1').get(id));
    if (!available.length) throw new Error('没有可用的链上身份，请使用已有账号登录或扩展身份配置。');
    const vacant = available.find(id => !db.prepare(
      'SELECT 1 FROM invites WHERE identity=? AND expires>? AND used_by IS NULL').get(id,now));
    if (!vacant && role === 'supplier' && !target)
      throw new Error('空闲供应商均已有有效邀请码。补发请在有效小时数后指定身份，如 orgs-supplier-02，原码将失效。');
    const selected = vacant ?? available[0];
    if (target) db.prepare('DELETE FROM invites WHERE identity=? AND used_by IS NULL').run(selected);
    const invitation = secret();
    db.prepare('INSERT INTO invites VALUES (?, ?, ?, ?, ?, NULL)')
      .run(digest(invitation), role, selected, organization, now + hours * 3600_000);
    db.exec('COMMIT');
    return invitation;
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
  }
}
export const secret = () => randomBytes(32).toString('base64url');
export const digest = (value) => createHash('sha256').update(value).digest('hex');
const derive = promisify(scrypt);
export const passwordHash = (password, salt) => derive(password, salt, 64,
  { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });

export async function checkPassword(password, account) {
  const actual = await passwordHash(password, account?.salt ?? 'chainpermit-unknown-account');
  const expected = account ? Buffer.from(account.password_hash, 'hex') : Buffer.alloc(64);
  return timingSafeEqual(actual, expected) && Boolean(account?.enabled);
}

export function openStore(path) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, salt TEXT NOT NULL,
      password_hash TEXT NOT NULL, role TEXT NOT NULL, identity TEXT NOT NULL,
      organization TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1
    );
    CREATE UNIQUE INDEX IF NOT EXISTS active_identity ON accounts(identity) WHERE enabled = 1;
    CREATE TABLE IF NOT EXISTS invites (
      digest TEXT PRIMARY KEY, role TEXT NOT NULL, identity TEXT NOT NULL,
      organization TEXT NOT NULL, expires INTEGER NOT NULL, used_by TEXT REFERENCES accounts(id)
    );
    CREATE TABLE IF NOT EXISTS sessions (
      digest TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id),
      expires INTEGER NOT NULL, browser_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS context (
      account_id TEXT PRIMARY KEY REFERENCES accounts(id), value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS activity (
      time INTEGER NOT NULL, account_id TEXT NOT NULL, action TEXT NOT NULL,
      object TEXT NOT NULL, status INTEGER NOT NULL, tx_id TEXT
    );
  `);
  return db;
}

export function register(db, { username, invitation, salt, hash }) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const invite = db.prepare('SELECT * FROM invites WHERE digest = ? AND used_by IS NULL AND expires > ?')
      .get(digest(invitation), Date.now());
    if (!invite || db.prepare('SELECT 1 FROM accounts WHERE username = ? OR (identity = ? AND enabled = 1)')
      .get(username, invite.identity)) return false;
    const id = randomUUID();
    db.prepare('INSERT INTO accounts VALUES (?, ?, ?, ?, ?, ?, ?, 1)')
      .run(id, username, salt, hash, invite.role, invite.identity, invite.organization);
    db.prepare('UPDATE invites SET used_by = ? WHERE digest = ?').run(id, invite.digest);
    db.prepare('DELETE FROM invites WHERE identity=? AND used_by IS NULL').run(invite.identity);
    db.exec('COMMIT');
    return true;
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
  }
}
