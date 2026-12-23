import type { DatabaseSync } from "node:sqlite";
import { requireRole } from "../auth.js";
import type { Principal } from "../config.js";
import type { Task, TaskInput, Plan, PlanInput } from "../domain/inputs.js";
import { AppError } from "../errors.js";
import { fingerprint } from "../operations.js";

export class InputRepository {
  constructor(private readonly db: DatabaseSync) {}

  private authorized(taskId: string, principal: Principal) {
    const row = this.db
      .prepare("SELECT * FROM tasks WHERE task_id=?")
      .get(taskId);
    if (
      !row ||
      (principal.role === "supervisor"
        ? row.owner_identity
        : row.agent_identity) !== principal.canonicalIdentity
    ) {
      throw new AppError("NOT_FOUND", "Task not found.");
    }
    return row;
  }
  taskBinding(taskId: string, principal: Principal) {
    const row = this.authorized(taskId, principal);
    return {
      ownerIdentity: String(row.owner_identity),
      agentIdentity: String(row.agent_identity),
    };
  }
  getTask(taskId: string, principal: Principal): Task {
    const row = this.authorized(taskId, principal);
    return {
      ...(JSON.parse(String(row.input_json)) as TaskInput),
      schemaVersion: 1,
      createdAt: String(row.created_at),
    };
  }
  recentTasks(principal: Principal) {
    requireRole(principal, ["supervisor"]);
    const rows = this.db.prepare(`
      SELECT t.input_json, t.created_at, (
        SELECT p.plan_id FROM plans p WHERE p.task_id = t.task_id
        ORDER BY p.created_at DESC, p.plan_id DESC LIMIT 1
      ) AS plan_id
      FROM tasks t WHERE t.owner_identity = ?
        AND NOT EXISTS (SELECT 1 FROM archived_tasks a WHERE a.task_id=t.task_id)
      ORDER BY t.created_at DESC, t.task_id DESC LIMIT 8
    `).all(principal.canonicalIdentity);
    return rows.map((row) => ({
      ...(JSON.parse(String(row.input_json)) as TaskInput),
      schemaVersion: 1,
      createdAt: String(row.created_at),
      planId: row.plan_id,
    }));
  }
  getTaskByGrant(grantId: string, principal: Principal): Task {
    const row = this.db
      .prepare("SELECT task_id FROM tasks WHERE grant_id=?")
      .get(grantId);
    if (!row) throw new AppError("NOT_FOUND", "Task not found.");
    return this.getTask(String(row.task_id), principal);
  }
  deleteTask(taskId: string, owner: Principal) {
    requireRole(owner, ["supervisor"]);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const task = this.getTask(taskId, owner);
      const submitted = this.db.prepare(
        "SELECT 1 FROM operations WHERE action='CreateGrant' AND business_key=?"
      ).get(task.grantId);
      if (submitted) {
        const revoked = this.db.prepare(
          "SELECT 1 FROM operations WHERE action='RevokeGrant' AND business_key=? AND status='VALID'"
        ).get(task.grantId);
        if (!revoked) throw new AppError("INVALID_STATE", "Revoke the grant before removing this task.");
        this.db.prepare("INSERT OR IGNORE INTO archived_tasks VALUES(?,?)").run(taskId,new Date().toISOString());
      } else {
        if (this.db.prepare("SELECT 1 FROM plans WHERE task_id=?").get(taskId))
          throw new AppError("INVALID_STATE", "Task already has a plan.");
        this.db.prepare("DELETE FROM tasks WHERE task_id=?").run(taskId);
      }
      this.db.exec("COMMIT");
      return {taskId, archived: Boolean(submitted)};
    } finally {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
    }
  }
  editTask(taskId: string, input: TaskInput, owner: Principal): Task {
    requireRole(owner, ["supervisor"]);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const task = this.getTask(taskId, owner);
      if (input.taskId !== taskId || input.grantId !== task.grantId)
        throw new AppError("INVALID_ARGUMENT", "Task and grant IDs cannot change.");
      const locked = this.db.prepare(`
        SELECT 1 FROM operations WHERE action='CreateGrant' AND business_key=?
        UNION ALL SELECT 1 FROM plans WHERE task_id=? LIMIT 1
      `).get(task.grantId, taskId);
      if (locked) throw new AppError("IDEMPOTENCY_CONFLICT", "Task already in authorization.");
      this.db.prepare("UPDATE tasks SET input_json=? WHERE task_id=?").run(JSON.stringify(input), taskId);
      this.db.exec("COMMIT");
      return { ...task, ...input };
    } finally {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
    }
  }
  createTask(
    input: TaskInput,
    owner: Principal,
    agentIdentity: string,
  ): { data: Task; replayed: boolean } {
    requireRole(owner, ["supervisor"]);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db
        .prepare("SELECT * FROM tasks WHERE task_id=?")
        .get(input.taskId);
      if (existing) {
        const data = this.getTask(input.taskId, owner);
        if (
          fingerprint(JSON.parse(String(existing.input_json))) !==
          fingerprint(input)
        ) {
          throw new AppError(
            "IDEMPOTENCY_CONFLICT",
            "Task input differs from the original.",
          );
        }
        this.db.exec("COMMIT");
        return { data, replayed: true };
      }
      const reserved = this.db
        .prepare("SELECT owner_identity FROM tasks WHERE grant_id=?")
        .get(input.grantId);
      if (reserved && reserved.owner_identity !== owner.canonicalIdentity) {
        throw new AppError("NOT_FOUND", "Task not found.");
      }
      if (reserved) {
        throw new AppError(
          "IDEMPOTENCY_CONFLICT",
          "Grant ID is already reserved.",
        );
      }
      const createdAt = new Date().toISOString();
      this.db
        .prepare("INSERT INTO tasks VALUES(?,?,?,?,?,?)")
        .run(
          input.taskId,
          input.grantId,
          owner.canonicalIdentity,
          agentIdentity,
          JSON.stringify(input),
          createdAt,
        );
      this.db.exec("COMMIT");
      return {
        data: { ...input, schemaVersion: 1, createdAt },
        replayed: false,
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  findPlan(planId: string, principal: Principal): Plan | undefined {
    const row = this.db
      .prepare("SELECT * FROM plans WHERE plan_id=?")
      .get(planId);
    if (!row) return undefined;
    this.authorized(String(row.task_id), principal);
    const plan: Plan = {
      ...(JSON.parse(String(row.input_json)) as PlanInput),
      schemaVersion: 1,
      status: row.status as Plan["status"],
      createdAt: String(row.created_at),
    };
    const link = this.db
      .prepare(
        `SELECT l.approval_id,l.operation_id,o.status FROM approval_links l
      JOIN operations o ON o.operation_id=l.operation_id WHERE l.plan_id=?`,
      )
      .get(planId);
    if (link && ["PENDING", "UNKNOWN"].includes(String(link.status)))
      plan.operationId = String(link.operation_id);
    // No code in phase 2 may turn an input into a chain-approved plan.
    // Reconciliation of confirmed Approval/Permit associations arrives in phase 3.
    return plan;
  }
  getPlan(planId: string, principal: Principal): Plan {
    const plan = this.findPlan(planId, principal);
    if (!plan) throw new AppError("NOT_FOUND", "Plan not found.");
    return plan;
  }
  existingPlan(input: PlanInput, principal: Principal): Plan | undefined {
    const plan = this.findPlan(input.planId, principal);
    if (!plan) return undefined;
    const {
      schemaVersion: _version,
      status: _status,
      createdAt: _created,
      operationId: _op,
      approvalId: _approval,
      permitId: _permit,
      ...original
    } = plan;
    if (fingerprint(original) !== fingerprint(input))
      throw new AppError(
        "IDEMPOTENCY_CONFLICT",
        "Plan input differs from the original.",
      );
    return plan;
  }
  savePlan(
    input: PlanInput,
    principal: Principal,
  ): { data: Plan; replayed: boolean } {
    requireRole(principal, ["agent"]);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.existingPlan(input, principal);
      if (existing) {
        this.db.exec("COMMIT");
        return { data: existing, replayed: true };
      }
      this.authorized(input.planSnapshot.taskId, principal);
      const createdAt = new Date().toISOString();
      this.db
        .prepare("INSERT INTO plans VALUES(?,?,?,?,?)")
        .run(
          input.planId,
          input.planSnapshot.taskId,
          JSON.stringify(input),
          "PendingApproval",
          createdAt,
        );
      this.db.exec("COMMIT");
      return {
        data: {
          ...input,
          schemaVersion: 1,
          status: "PendingApproval",
          createdAt,
        },
        replayed: false,
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
