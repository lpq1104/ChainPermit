// 数据库A组：T1—T7 事务实现（对应 tx-plan.md §4）。
// 本文件只做本地 SQLite 等价物，不连 Fabric、不伪造链上交易；所有交易号以 local- 开头。
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { confirmationId, executionId, orderId, payloadHash, permitId, planHash, sha256Bytes } from '../lib/hash.js';

export const ERROR_CODES = [
  'INVALID_ARGUMENT', 'FORBIDDEN', 'IDENTITY_MISMATCH', 'NOT_FOUND', 'GRANT_REVOKED',
  'PERMIT_REVOKED', 'PERMIT_CONSUMED', 'BUDGET_EXCEEDED', 'IDEMPOTENCY_CONFLICT',
  'INVALID_STATE', 'PLAN_MISMATCH',
];

export class DbError extends Error {
  constructor(code, message) {
    super(message);
    if (!ERROR_CODES.includes(code)) throw new Error(`未定义错误码: ${code}`);
    this.code = code;
  }
}

const now = () => new Date().toISOString();

function isSafeInt(value) {
  return Number.isSafeInteger(value);
}

function json(value) {
  return JSON.stringify(value);
}

export class DbBaseline {
  #db;
  #txSeq = 0;
  #identities;
  #supplierId;

  constructor({ dbPath, schemaPath, identities, supplierId = 'supplier_01' }) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.#db = new DatabaseSync(dbPath);
    this.#db.exec('PRAGMA foreign_keys = ON;');
    this.#db.exec(readFileSync(schemaPath, 'utf8'));
    this.#identities = identities;
    this.#supplierId = supplierId;
  }

  close() {
    this.#db.close();
  }

  /** 每笔本地事务一个交易号，格式 local-<序号>-<随机短串>，永不冒充链上 txId。 */
  #tx() {
    this.#txSeq += 1;
    return `local-${this.#txSeq}-${createHash('sha256').update(`${process.pid}:${now()}:${this.#txSeq}`).digest('hex').slice(0, 8)}`;
  }

  #withTx(fn) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  #recordOperation({ identity, action, key, digest, txId, resourceType, resourceId, requestId }) {
    const stamp = now();
    this.#db.prepare(`INSERT INTO operations
      (operation_id, identity, action, idempotency_key, input_digest, status, tx_id, resource_type, resource_id, request_id, created_at, updated_at)
      VALUES (?,?,?,?,?, 'VALID', ?,?,?,?,?,?)`)
      .run(`op-${this.#txSeq}`, identity, action, key, digest, txId, resourceType, resourceId, requestId ?? null, stamp, stamp);
  }

  #assertSupervisor(caller, principalId) {
    if (caller !== principalId) throw new DbError('FORBIDDEN', '只有该任务主管可执行此操作');
  }

  #assertAgent(caller, agentIdentity) {
    if (caller !== agentIdentity) throw new DbError('IDENTITY_MISMATCH', '调用身份不是该授权绑定的agent');
  }

  // ---------------------------------------------------------------- T1
  createTask(input, caller) {
    for (const key of ['taskId', 'grantId', 'requirementText', 'productId', 'preference']) {
      if (typeof input[key] !== 'string' || input[key].trim() === '') {
        throw new DbError('INVALID_ARGUMENT', `task.${key} 必须为非空字符串`);
      }
    }
    for (const key of ['quantity', 'budgetLimit']) {
      if (!isSafeInt(input[key]) || input[key] < 1) throw new DbError('INVALID_ARGUMENT', `task.${key} 必须为正安全整数`);
    }
    for (const key of ['maxDeliveryDays', 'minWarrantyMonths']) {
      if (!isSafeInt(input[key]) || input[key] < 0) throw new DbError('INVALID_ARGUMENT', `task.${key} 必须为非负安全整数`);
    }
    if (input.preference !== 'FASTEST_DELIVERY') throw new DbError('INVALID_ARGUMENT', 'preference 固定为 FASTEST_DELIVERY');
    return this.#withTx(() => {
      const txId = this.#tx();
      const existing = this.#db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(input.taskId);
      if (existing) {
        const same = existing.grant_id === input.grantId
          && existing.requirement_text === input.requirementText
          && existing.product_id === input.productId
          && existing.quantity === input.quantity
          && existing.budget_limit === input.budgetLimit
          && existing.max_delivery_days === input.maxDeliveryDays
          && existing.min_warranty_months === input.minWarrantyMonths;
        if (!same) throw new DbError('IDEMPOTENCY_CONFLICT', '同 taskId 不同输入');
        return { task: this.#taskView(existing), replayed: true, txId: null };
      }
      this.#db.prepare(`INSERT INTO tasks VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
        input.taskId, input.grantId, caller, input.requirementText, input.productId,
        input.quantity, input.budgetLimit, input.maxDeliveryDays, input.minWarrantyMonths,
        input.preference, now(),
      );
      // Task 是链下对象，不产生 Operation（契约 resourceType 仅六类链上对象）。
      return { task: this.#taskView(this.#db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(input.taskId)), replayed: false, txId };
    });
  }

  createGrant(input, caller) {
    const { grantId, taskId, agentIdentity, allowedSuppliers, allowedActions, budgetLimit, policyVersion } = input;
    if (!Array.isArray(allowedSuppliers) || allowedSuppliers.length < 1 || allowedSuppliers.length > 20) {
      throw new DbError('INVALID_ARGUMENT', 'allowedSuppliers 必须为1—20项');
    }
    if (new Set(allowedSuppliers).size !== allowedSuppliers.length) throw new DbError('INVALID_ARGUMENT', 'allowedSuppliers 不得重复');
    if (!Array.isArray(allowedActions) || allowedActions.length !== 1 || allowedActions[0] !== 'CREATE_ORDER') {
      throw new DbError('INVALID_ARGUMENT', 'allowedActions 固定为 ["CREATE_ORDER"]');
    }
    if (policyVersion !== 'v1') throw new DbError('INVALID_ARGUMENT', 'policyVersion 固定为 v1');
    if (!isSafeInt(budgetLimit) || budgetLimit < 1) throw new DbError('INVALID_ARGUMENT', 'budgetLimit 必须为正安全整数');
    return this.#withTx(() => {
      const txId = this.#tx();
      const task = this.#db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
      if (!task) throw new DbError('NOT_FOUND', '任务不存在');
      this.#assertSupervisor(caller, task.principal_id);
      if (task.grant_id !== grantId) throw new DbError('INVALID_ARGUMENT', 'grantId 必须与任务登记的 grantId 一致');
      const existing = this.#db.prepare('SELECT * FROM grants WHERE grant_id = ?').get(grantId);
      if (existing) {
        const same = existing.task_id === taskId
          && existing.agent_identity === agentIdentity
          && existing.allowed_suppliers === json(allowedSuppliers)
          && existing.budget_limit === budgetLimit;
        if (!same) throw new DbError('IDEMPOTENCY_CONFLICT', '同 grantId 不同输入');
        return { grant: this.#grantView(existing), replayed: true, txId: null };
      }
      this.#db.prepare(`INSERT INTO grants VALUES (?,?,?,?,?,?,?,0,'v1','Active',?,NULL,?)`).run(
        grantId, taskId, caller, agentIdentity, json(allowedSuppliers), json(allowedActions), budgetLimit, txId, now(),
      );
      this.#recordOperation({
        identity: caller, action: 'CreateGrant', key: grantId,
        digest: sha256Bytes(Buffer.from(json(input))), txId, resourceType: 'Grant', resourceId: grantId,
      });
      return { grant: this.#grantView(this.#db.prepare('SELECT * FROM grants WHERE grant_id = ?').get(grantId)), replayed: false, txId };
    });
  }

  // ---------------------------------------------------------------- T2
  submitPlan(input, caller) {
    const { planId, planSnapshot, planHash: declaredHash, rationale, quoteRefs } = input;
    if (typeof rationale !== 'string' || rationale.trim() === '') throw new DbError('INVALID_ARGUMENT', 'rationale 不能为空');
    if (!Array.isArray(quoteRefs) || quoteRefs.length < 1 || quoteRefs.length > 20) {
      throw new DbError('INVALID_ARGUMENT', 'quoteRefs 必须为1—20项');
    }
    const computed = planHash(planSnapshot);
    if (computed !== declaredHash) throw new DbError('PLAN_MISMATCH', 'planHash 与服务端重算不一致');
    return this.#withTx(() => {
      const txId = this.#tx();
      const grant = this.#db.prepare('SELECT * FROM grants WHERE grant_id = ?').get(planSnapshot.grantId);
      if (!grant) throw new DbError('NOT_FOUND', '授权不存在');
      this.#assertAgent(caller, grant.agent_identity);
      if (grant.status !== 'Active') throw new DbError('GRANT_REVOKED', '授权已撤销');
      if (grant.task_id !== planSnapshot.taskId) throw new DbError('INVALID_ARGUMENT', '快照 taskId 与授权不一致');
      if (planSnapshot.amount !== planSnapshot.quantity * planSnapshot.unitPrice) {
        throw new DbError('INVALID_ARGUMENT', 'amount 必须等于 quantity × unitPrice');
      }
      const existing = this.#db.prepare('SELECT * FROM plans WHERE plan_id = ?').get(planId);
      if (existing) {
        const same = existing.plan_hash === computed
          && existing.plan_snapshot === json(planSnapshot)
          && existing.rationale === rationale;
        if (!same) throw new DbError('IDEMPOTENCY_CONFLICT', '同 planId 不同输入');
        return { plan: this.#planView(existing), replayed: true, txId: null };
      }
      this.#db.prepare(`INSERT INTO plans VALUES (?,?,?,?,?,?,?,'PendingApproval',?)`).run(
        planId, planSnapshot.taskId, planSnapshot.grantId, json(planSnapshot), computed, rationale, json(quoteRefs), now(),
      );
      // Plan 是链下对象，不产生 Operation（契约 resourceType 仅六类链上对象）。
      return { plan: this.#planView(this.#db.prepare('SELECT * FROM plans WHERE plan_id = ?').get(planId)), replayed: false, txId };
    });
  }

  // ---------------------------------------------------------------- T3
  approvePlan({ approvalId, planId }, caller) {
    return this.#withTx(() => {
      const txId = this.#tx();
      const plan = this.#db.prepare('SELECT * FROM plans WHERE plan_id = ?').get(planId);
      if (!plan) throw new DbError('NOT_FOUND', '方案不存在');
      const grant = this.#db.prepare('SELECT * FROM grants WHERE grant_id = ?').get(plan.grant_id);
      const task = this.#db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(plan.task_id);
      this.#assertSupervisor(caller, task.principal_id);
      if (grant.status !== 'Active') throw new DbError('GRANT_REVOKED', '父授权已撤销，不能审批');
      const existing = this.#db.prepare('SELECT * FROM approvals WHERE approval_id = ?').get(approvalId);
      if (existing) {
        const mapped = this.#db.prepare('SELECT approval_id FROM plan_approval_map WHERE plan_id = ?').get(planId);
        if (mapped && mapped.approval_id !== approvalId) throw new DbError('IDEMPOTENCY_CONFLICT', '该方案已绑定其他 approvalId');
        return { approval: this.#approvalView(existing), replayed: true, txId: null };
      }
      const mapped = this.#db.prepare('SELECT approval_id FROM plan_approval_map WHERE plan_id = ?').get(planId);
      if (mapped) throw new DbError('IDEMPOTENCY_CONFLICT', `该方案已绑定 approvalId=${mapped.approval_id}`);
      if (plan.status !== 'PendingApproval') throw new DbError('INVALID_STATE', '方案不是待审批状态');
      const snapshot = JSON.parse(plan.plan_snapshot);
      this.#db.prepare(`INSERT INTO approvals
          (approval_id, grant_id, plan_snapshot, plan_hash, supplier_id, amount, approver_identity, permit_id, status, tx_id, updated_tx_id, created_at)
          VALUES (?,?,?,?,?,?,?,'','Approved',?,NULL,?)`)
        .run(approvalId, grant.grant_id, plan.plan_snapshot, plan.plan_hash, snapshot.supplierId, snapshot.amount, caller, txId, now());
      this.#db.prepare('INSERT INTO plan_approval_map VALUES (?,?,?)').run(planId, approvalId, now());
      this.#db.prepare("UPDATE plans SET status = 'Approved' WHERE plan_id = ?").run(planId);
      this.#recordOperation({
        identity: caller, action: 'ApprovePlan', key: approvalId,
        digest: sha256Bytes(Buffer.from(json({ approvalId, planId }))), txId, resourceType: 'Approval', resourceId: approvalId,
      });
      return { approval: this.#approvalView(this.#db.prepare('SELECT * FROM approvals WHERE approval_id = ?').get(approvalId)), replayed: false, txId };
    });
  }

  // ---------------------------------------------------------------- T4
  issuePermit(approvalId, caller) {
    return this.#withTx(() => {
      const txId = this.#tx();
      const approval = this.#db.prepare('SELECT * FROM approvals WHERE approval_id = ?').get(approvalId);
      if (!approval) throw new DbError('NOT_FOUND', '审批不存在');
      const grant = this.#db.prepare('SELECT * FROM grants WHERE grant_id = ?').get(approval.grant_id);
      this.#assertSupervisor(caller, grant.principal_id);
      if (grant.status !== 'Active') throw new DbError('GRANT_REVOKED', '父授权已撤销，不能发证');
      const existing = this.#db.prepare('SELECT * FROM permits WHERE approval_id = ?').get(approvalId);
      if (existing) return { permit: this.#permitView(existing), replayed: true, txId: null };
      const id = permitId(approvalId);
      this.#db.prepare(`INSERT INTO permits VALUES (?,?,?,?,?,'CREATE_ORDER',?,?,'','Active',?,NULL,?)`).run(
        id, approvalId, grant.grant_id, grant.agent_identity, approval.supplier_id,
        approval.plan_hash, approval.amount, txId, now(),
      );
      this.#db.prepare('UPDATE approvals SET permit_id = ?, updated_tx_id = ? WHERE approval_id = ?').run(id, txId, approvalId);
      this.#recordOperation({
        identity: caller, action: 'IssuePermit', key: approvalId,
        digest: sha256Bytes(Buffer.from(approvalId)), txId, resourceType: 'Permit', resourceId: id,
      });
      return { permit: this.#permitView(this.#db.prepare('SELECT * FROM permits WHERE permit_id = ?').get(id)), replayed: false, txId };
    });
  }

  // ---------------------------------------------------------------- T5
  consume(input, caller) {
    const { requestId, permitId: permit, planSnapshot, planHash: declaredHash, supplierId, amount, action } = input;
    if (action !== 'CREATE_ORDER') throw new DbError('INVALID_ARGUMENT', 'action 固定为 CREATE_ORDER');
    const computed = payloadHash({ permitId: permit, planHash: declaredHash, supplierId, amount, action });
    return this.#withTx(() => {
      const txId = this.#tx();
      const prior = this.#db.prepare('SELECT * FROM executions WHERE caller_identity = ? AND request_id = ?').get(caller, requestId);
      if (prior) {
        if (prior.payload_hash !== computed) throw new DbError('IDEMPOTENCY_CONFLICT', '同 requestId 换参数');
        return {
          execution: this.#executionView(prior),
          order: this.#orderView(this.#db.prepare('SELECT * FROM orders WHERE order_id = ?').get(prior.order_id)),
          permit: this.#permitView(this.#db.prepare('SELECT * FROM permits WHERE permit_id = ?').get(prior.permit_id)),
          grant: this.#grantView(this.#db.prepare('SELECT * FROM grants WHERE grant_id = ?').get(prior.grant_id)),
          replayed: true, txId: null,
        };
      }
      const permitRow = this.#db.prepare('SELECT * FROM permits WHERE permit_id = ?').get(permit);
      if (!permitRow) throw new DbError('NOT_FOUND', '凭证不存在');
      const grant = this.#db.prepare('SELECT * FROM grants WHERE grant_id = ?').get(permitRow.grant_id);
      const approval = this.#db.prepare('SELECT * FROM approvals WHERE approval_id = ?').get(permitRow.approval_id);
      this.#assertAgent(caller, permitRow.agent_identity);
      if (grant.status !== 'Active') throw new DbError('GRANT_REVOKED', '父授权已撤销');
      if (permitRow.status === 'Revoked') throw new DbError('PERMIT_REVOKED', '凭证已撤销');
      if (permitRow.status === 'Consumed' || permitRow.execution_id !== '') throw new DbError('PERMIT_CONSUMED', '凭证已被消费');
      if (permitRow.plan_hash !== declaredHash || approval.plan_snapshot !== json(planSnapshot)) {
        throw new DbError('PLAN_MISMATCH', '快照或摘要与批准内容不一致');
      }
      if (permitRow.supplier_id !== supplierId || permitRow.amount !== amount) {
        throw new DbError('PLAN_MISMATCH', '供应商或金额与凭证不一致');
      }
      // 预算条件更新：changes()=1 才算占用成功。
      const budget = this.#db.prepare(
        "UPDATE grants SET budget_used = budget_used + ?, updated_tx_id = ? WHERE grant_id = ? AND status = 'Active' AND budget_used + ? <= budget_limit",
      ).run(amount, txId, grant.grant_id, amount);
      if (budget.changes !== 1) throw new DbError('BUDGET_EXCEEDED', '预算不足，本次消费未生效');
      const execId = executionId(caller, requestId);
      const ordId = orderId(execId);
      const consumed = this.#db.prepare(
        "UPDATE permits SET status = 'Consumed', execution_id = ?, updated_tx_id = ? WHERE permit_id = ? AND status = 'Active' AND execution_id = ''",
      ).run(execId, txId, permit);
      if (consumed.changes !== 1) throw new DbError('PERMIT_CONSUMED', '凭证状态已被其他事务改变');
      this.#db.prepare(`INSERT INTO executions VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
        execId, ordId, requestId, caller, computed, permit, grant.grant_id, permitRow.approval_id,
        permitRow.plan_hash, txId, now(),
      );
      this.#db.prepare(`INSERT INTO orders VALUES (?,?,?,?,?,?,?,'PendingSupplier',NULL,NULL,NULL,?,?)`).run(
        ordId, execId, permit, permitRow.supplier_id, approval.plan_snapshot, permitRow.plan_hash,
        permitRow.amount, txId, now(),
      );
      this.#recordOperation({
        identity: caller, action: 'ConsumePermitAndCreateOrder', key: requestId,
        digest: sha256Bytes(Buffer.from(json(input))), txId, resourceType: 'Execution', resourceId: execId, requestId,
      });
      return {
        execution: this.#executionView(this.#db.prepare('SELECT * FROM executions WHERE execution_id = ?').get(execId)),
        order: this.#orderView(this.#db.prepare('SELECT * FROM orders WHERE order_id = ?').get(ordId)),
        permit: this.#permitView(this.#db.prepare('SELECT * FROM permits WHERE permit_id = ?').get(permit)),
        grant: this.#grantView(this.#db.prepare('SELECT * FROM grants WHERE grant_id = ?').get(grant.grant_id)),
        replayed: false, txId,
      };
    });
  }

  // ---------------------------------------------------------------- T6
  confirmOrder(orderIdValue, caller) {
    return this.#withTx(() => {
      const txId = this.#tx();
      const order = this.#db.prepare('SELECT * FROM orders WHERE order_id = ?').get(orderIdValue);
      if (!order) throw new DbError('NOT_FOUND', '订单不存在');
      if (caller !== this.#identities.supplier) throw new DbError('FORBIDDEN', '只有该订单供应商身份可确认');
      if (order.supplier_id !== this.#supplierId) throw new DbError('FORBIDDEN', '该订单不属于本供应商');
      const confirm = confirmationId(orderIdValue);
      if (order.status === 'Confirmed') {
        if (order.confirmation_id !== confirm) throw new DbError('IDEMPOTENCY_CONFLICT', '订单已用其他确认号确认');
        return { order: this.#orderView(order), replayed: true, txId: null };
      }
      const updated = this.#db.prepare(
        "UPDATE orders SET status = 'Confirmed', confirmation_id = ?, supplier_identity = ?, confirm_tx_id = ? WHERE order_id = ? AND status = 'PendingSupplier'",
      ).run(confirm, caller, txId, orderIdValue);
      if (updated.changes !== 1) throw new DbError('INVALID_STATE', '订单状态不允许确认');
      this.#db.prepare('INSERT INTO supplier_receipts VALUES (?,?,?)').run(orderIdValue, confirm, now());
      this.#recordOperation({
        identity: caller, action: 'ConfirmOrder', key: orderIdValue,
        digest: sha256Bytes(Buffer.from(orderIdValue)), txId, resourceType: 'Order', resourceId: orderIdValue,
      });
      return { order: this.#orderView(this.#db.prepare('SELECT * FROM orders WHERE order_id = ?').get(orderIdValue)), replayed: false, txId };
    });
  }

  // ---------------------------------------------------------------- T7
  registerEvidence({ evidenceId: id, orderId: ordId, kind, contentBase64 }, caller) {
    if (!['QUOTE_SNAPSHOT', 'AGENT_TRACE', 'EXECUTION_LOG'].includes(kind)) {
      throw new DbError('INVALID_ARGUMENT', 'kind 非法');
    }
    let bytes;
    try {
      bytes = Buffer.from(contentBase64, 'base64');
    } catch {
      throw new DbError('INVALID_ARGUMENT', 'contentBase64 非法');
    }
    const digest = sha256Bytes(bytes);
    return this.#withTx(() => {
      const txId = this.#tx();
      const order = this.#db.prepare('SELECT * FROM orders WHERE order_id = ?').get(ordId);
      if (!order) throw new DbError('NOT_FOUND', '订单不存在');
      const grant = this.#db.prepare('SELECT * FROM grants WHERE grant_id = ?').get(order.permit_id ? this.#permitGrant(order.permit_id) : '');
      const isSupplier = caller === this.#identities.supplier && order.supplier_id === this.#supplierId;
      const isSupervisor = grant && caller === grant.principal_id;
      if (!isSupplier && !isSupervisor) throw new DbError('FORBIDDEN', '只有订单主管或该订单供应商可登记证据');
      const existing = this.#db.prepare('SELECT * FROM evidence WHERE evidence_id = ?').get(id);
      if (existing) {
        if (existing.sha256 !== digest || existing.kind !== kind || existing.order_id !== ordId) {
          throw new DbError('IDEMPOTENCY_CONFLICT', '同 evidenceId 不同内容或元数据');
        }
        return { evidence: this.#evidenceView(existing), replayed: true, txId: null };
      }
      this.#db.prepare('INSERT INTO evidence VALUES (?,?,?,?,?,?,?,?)').run(
        id, ordId, kind, digest, caller, null, txId, now(),
      );
      this.#recordOperation({
        identity: caller, action: 'RegisterEvidence', key: id,
        digest, txId, resourceType: 'Evidence', resourceId: id,
      });
      return { evidence: this.#evidenceView(this.#db.prepare('SELECT * FROM evidence WHERE evidence_id = ?').get(id)), replayed: false, txId };
    });
  }

  #permitGrant(permit) {
    const row = this.#db.prepare('SELECT grant_id FROM permits WHERE permit_id = ?').get(permit);
    return row ? row.grant_id : '';
  }

  // ------------------------------------------------------------- 查询
  getGrant(grantId) {
    const row = this.#db.prepare('SELECT * FROM grants WHERE grant_id = ?').get(grantId);
    return row ? this.#grantView(row) : null;
  }

  getPermit(id) {
    const row = this.#db.prepare('SELECT * FROM permits WHERE permit_id = ?').get(id);
    return row ? this.#permitView(row) : null;
  }

  getOrder(id) {
    const row = this.#db.prepare('SELECT * FROM orders WHERE order_id = ?').get(id);
    return row ? this.#orderView(row) : null;
  }

  getExecutionByRequest(caller, requestId) {
    const row = this.#db.prepare('SELECT * FROM executions WHERE caller_identity = ? AND request_id = ?').get(caller, requestId);
    return row ? this.#executionView(row) : null;
  }

  counts() {
    const row = this.#db.prepare(`SELECT
        (SELECT count(*) FROM orders) AS orders,
        (SELECT count(*) FROM executions) AS executions,
        (SELECT count(*) FROM supplier_receipts) AS receipts,
        (SELECT count(*) FROM evidence) AS evidence`).get();
    return row;
  }

  // ------------------------------------------------------------- 视图
  #taskView(row) {
    return {
      taskId: row.task_id, grantId: row.grant_id, principalId: row.principal_id,
      requirementText: row.requirement_text, productId: row.product_id, quantity: row.quantity,
      budgetLimit: row.budget_limit, maxDeliveryDays: row.max_delivery_days,
      minWarrantyMonths: row.min_warranty_months, preference: row.preference, createdAt: row.created_at,
    };
  }

  #grantView(row) {
    return {
      grantId: row.grant_id, taskId: row.task_id, principalId: row.principal_id,
      agentIdentity: row.agent_identity, allowedSuppliers: JSON.parse(row.allowed_suppliers),
      allowedActions: JSON.parse(row.allowed_actions), budgetLimit: row.budget_limit,
      budgetUsed: row.budget_used, policyVersion: row.policy_version, status: row.status,
      txId: row.tx_id, updatedTxId: row.updated_tx_id,
    };
  }

  #planView(row) {
    return {
      planId: row.plan_id, taskId: row.task_id, grantId: row.grant_id,
      planSnapshot: JSON.parse(row.plan_snapshot), planHash: row.plan_hash,
      rationale: row.rationale, quoteRefs: JSON.parse(row.quote_refs), status: row.status,
    };
  }

  #approvalView(row) {
    return {
      approvalId: row.approval_id, grantId: row.grant_id, planSnapshot: JSON.parse(row.plan_snapshot),
      planHash: row.plan_hash, supplierId: row.supplier_id, amount: row.amount,
      approverIdentity: row.approver_identity, permitId: row.permit_id, status: row.status,
      txId: row.tx_id, updatedTxId: row.updated_tx_id,
    };
  }

  #permitView(row) {
    return {
      permitId: row.permit_id, approvalId: row.approval_id, grantId: row.grant_id,
      agentIdentity: row.agent_identity, supplierId: row.supplier_id, action: row.action,
      planHash: row.plan_hash, amount: row.amount, executionId: row.execution_id,
      status: row.status, txId: row.tx_id, updatedTxId: row.updated_tx_id,
    };
  }

  #executionView(row) {
    return {
      executionId: row.execution_id, orderId: row.order_id, requestId: row.request_id,
      callerIdentity: row.caller_identity, payloadHash: row.payload_hash, permitId: row.permit_id,
      grantId: row.grant_id, approvalId: row.approval_id, planHash: row.plan_hash, txId: row.tx_id,
    };
  }

  #orderView(row) {
    return {
      orderId: row.order_id, executionId: row.execution_id, permitId: row.permit_id,
      supplierId: row.supplier_id, planSnapshot: JSON.parse(row.plan_snapshot), planHash: row.plan_hash,
      amount: row.amount, status: row.status,
      supplierConfirmation: row.confirmation_id === null ? null : {
        confirmationId: row.confirmation_id, supplierIdentity: row.supplier_identity, confirmTxId: row.confirm_tx_id,
      },
      txId: row.tx_id,
    };
  }

  #evidenceView(row) {
    return {
      evidenceId: row.evidence_id, orderId: row.order_id, kind: row.kind, sha256: row.sha256,
      registrantIdentity: row.registrant_identity, txId: row.tx_id,
    };
  }
}
