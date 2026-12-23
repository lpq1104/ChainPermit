import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Fault, type Consumption, type Mode, type PlanInput, type Run, type Task, type Trace, type TraceEntry } from './contracts.js';
import type { ModelEvidence } from './dependencies.js';

export type Work = {
  run: Run;
  owner: string;
  mode: Mode;
  task: Task;
  phase: 'planning' | 'submitting' | 'approval' | 'consuming' | 'recovery' | 'finished';
  nextAt: number | null;
  approvalDeadline?: number;
  plan?: PlanInput;
  execution?: {orderId:string};
  decision?: object;
  model?: ModelEvidence;
  consumption?: Consumption;
  consumeTxId?: string;
  invalidCommit?: boolean;
  recoveryObservation?: string;
};
export type Claim = { token: string; work: Work };

function readWork(row: Record<string, unknown> | undefined): Work | undefined {
  return typeof row?.payload === 'string' ? JSON.parse(row.payload) as Work : undefined;
}

export class RunStore {
  private readonly db: DatabaseSync;

  constructor(path: string, mode: Mode) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS agent_config (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        mode TEXT NOT NULL CHECK (mode IN ('mock', 'real'))
      );
      CREATE TABLE IF NOT EXISTS runs (
        run_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        status TEXT NOT NULL,
        next_at INTEGER,
        lease TEXT,
        lease_until INTEGER,
        payload TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_active_run_per_task ON runs(task_id)
        WHERE status IN ('Running', 'WaitingApproval');
      CREATE INDEX IF NOT EXISTS due_runs ON runs(next_at) WHERE next_at IS NOT NULL;
      CREATE TABLE IF NOT EXISTS archives (
        evidenceId TEXT PRIMARY KEY, owner TEXT NOT NULL, orderId TEXT NOT NULL,
        kind TEXT NOT NULL, contentBase64 TEXT NOT NULL, nextAt INTEGER,
        error TEXT, UNIQUE(orderId,kind)
      );
      CREATE INDEX IF NOT EXISTS due_archives ON archives(owner,nextAt);
      CREATE TABLE IF NOT EXISTS traces (
        run_id TEXT NOT NULL REFERENCES runs(run_id),
        sequence INTEGER NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY (run_id, sequence)
      );
    `);
    try {
      this.transaction(() => {
        const configured = this.db.prepare('SELECT mode FROM agent_config WHERE singleton = 1').get();
        if (configured?.mode === mode) return;
        // Existing v1 runs already carry a mode. Check them before binding an older file.
        const incompatible = this.db.prepare("SELECT 1 FROM runs WHERE json_extract(payload, '$.mode') IS NOT ? LIMIT 1").get(mode);
        if (configured || incompatible) throw new Error('Use separate DATABASE_PATH values for mock and real runs');
        this.db.prepare('INSERT INTO agent_config VALUES (1, ?)').run(mode);
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private transaction<T>(body: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = body();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  ping() { return this.db.prepare('SELECT 1 AS ready').get()?.ready === 1; }

  get(runId: string) { return readWork(this.db.prepare('SELECT payload FROM runs WHERE run_id = ?').get(runId)); }

  latestForTask(taskId: string, owner: string) {
    const row = this.db.prepare(`SELECT payload FROM runs
      WHERE task_id = ? AND json_extract(payload, '$.owner') = ? ORDER BY rowid DESC LIMIT 1`).get(taskId, owner);
    return readWork(row)?.run ?? null;
  }

  owned(runId: string, owner: string) {
    const work = this.get(runId);
    if (!work || work.owner !== owner) throw new Fault('NOT_FOUND');
    return work;
  }

  private replayInTransaction(runId: string, taskId: string, owner: string, window: number) {
    const work = this.get(runId);
    if (!work) return undefined;
    if (work.owner !== owner) throw new Fault('NOT_FOUND');
    if (work.run.taskId !== taskId) throw new Fault('IDEMPOTENCY_CONFLICT');
    if (work.phase === 'approval' && work.nextAt === null) {
      const now = Date.now();
      work.approvalDeadline = now + window;
      work.nextAt = now;
      work.run.updatedAt = new Date(now).toISOString();
      this.db.prepare('UPDATE runs SET next_at = ?, payload = ? WHERE run_id = ?')
        .run(now, JSON.stringify(work), runId);
    }
    return work;
  }

  replay(runId: string, taskId: string, owner: string, window: number) {
    return this.transaction(() => this.replayInTransaction(runId, taskId, owner, window));
  }

  start(runId: string, task: Task, owner: string, mode: Mode, window: number) {
    return this.transaction(() => {
      const existing = this.replayInTransaction(runId, task.taskId, owner, window);
      if (existing) return { work: existing, replayed: true };
      if (this.db.prepare("SELECT 1 FROM runs WHERE task_id = ? AND status IN ('Running', 'WaitingApproval')").get(task.taskId)) {
        throw new Fault('INVALID_STATE');
      }
      const now = Date.now();
      const timestamp = new Date(now).toISOString();
      const run: Run = {
        runId, taskId: task.taskId, status: 'Running', createdAt: timestamp, updatedAt: timestamp,
        traceRefs: [`/api/v1/runs/${runId}/traces`],
      };
      const work: Work = { run, owner, mode, task, phase: 'planning', nextAt: now };
      this.db.prepare('INSERT INTO runs (run_id, task_id, status, next_at, payload) VALUES (?, ?, ?, ?, ?)')
        .run(runId, task.taskId, run.status, now, JSON.stringify(work));
      return { work, replayed: false };
    });
  }

  claim(leaseDuration: number): Claim | undefined {
    const token = randomUUID();
    const now = Date.now();
    const work = readWork(this.db.prepare(`
      UPDATE runs SET lease = ?, lease_until = ? WHERE run_id = (
        SELECT run_id FROM runs WHERE next_at <= ? AND (lease_until IS NULL OR lease_until <= ?)
        ORDER BY next_at, run_id LIMIT 1
      ) RETURNING payload
    `).get(token, now + leaseDuration, now, now));
    return work ? { token, work } : undefined;
  }

  save({ token, work }: Claim, traces: TraceEntry[], release = true) {
    this.transaction(() => {
      const { run } = work;
      run.updatedAt = new Date().toISOString();
      const saved = this.db.prepare(`
        UPDATE runs SET status = ?, next_at = ?, payload = ?,
          lease = CASE WHEN ? THEN NULL ELSE lease END,
          lease_until = CASE WHEN ? THEN NULL ELSE lease_until END
        WHERE run_id = ? AND lease = ?
      `).run(run.status, work.nextAt, JSON.stringify(work), Number(release), Number(release), run.runId, token);
      if (saved.changes !== 1) throw new Error('Run lease expired');
      if (!traces.length && !work.execution) return;
      const last = this.db.prepare('SELECT COALESCE(MAX(sequence), 0) AS last FROM traces WHERE run_id = ?').get(run.runId);
      let sequence = Number(last?.last ?? 0);
      const insert = this.db.prepare('INSERT INTO traces (run_id, sequence, payload) VALUES (?, ?, ?)');
      for (const trace of traces) insert.run(run.runId, ++sequence, JSON.stringify(trace));
      // Freeze the exact bytes in the same transaction as the verified final run.
      if (work.mode==='real' && run.status==='Completed' && work.execution && work.plan) {
        const {orderId}=work.execution;
        const common={version:1,orderId,runId:run.runId,planId:run.planId,planHash:work.plan.planHash,completedAt:run.updatedAt};
        const files={
          QUOTE_SNAPSHOT:{planSnapshot:work.plan.planSnapshot, inquiry:work.decision},
          AGENT_TRACE:{task:work.task,model:work.model,rationale:work.plan.rationale,traces:this.traces(run.runId)},
          EXECUTION_LOG:{execution:work.execution,consumption:work.consumption},
        };
        const queue=this.db.prepare('INSERT INTO archives VALUES (?,?,?,?,?,?,NULL)');
        for(const [kind,body] of Object.entries(files)){
          const evidenceId='auto_'+createHash('sha256').update(orderId+'/'+kind).digest('hex');
          const bytes=Buffer.from(JSON.stringify({...common,kind,...body},null,2)+'\n');
          queue.run(evidenceId,work.owner,orderId,kind,bytes.toString('base64'),Date.now());
        }
      }
    });
  }

  pendingArchive(owner:string) {
    return this.db.prepare('SELECT evidenceId,orderId,kind,contentBase64 FROM archives WHERE owner=? AND nextAt<=? ORDER BY nextAt,rowid LIMIT 1')
      .get(owner,Date.now()) ?? null;
  }

  archiveStatus(owner:string,orderId:string) {
    return this.db.prepare('SELECT kind,error,nextAt FROM archives WHERE owner=? AND orderId=?').all(owner,orderId);
  }

  archiveResult(owner:string,evidenceId:string,error:string|null) {
    this.db.prepare('UPDATE archives SET nextAt=?,error=? WHERE owner=? AND evidenceId=? AND nextAt IS NOT NULL')
      .run(error ? Date.now()+60000 : null,error,owner,evidenceId);
  }

  traces(runId: string): Trace[] {
    return this.db.prepare('SELECT sequence, payload FROM traces WHERE run_id = ? ORDER BY sequence').all(runId)
      .map(({ sequence, payload }) => ({ ...JSON.parse(String(payload)) as TraceEntry, sequence: Number(sequence) }));
  }

  close() { this.db.close(); }
}
