import { selectedBid } from './inquiries.js';
import { z } from 'zod';
import type { Configuration } from './config.js';
import { payloadHash } from './generated/chainpermit.js';
import {
  Fault, executionSchema, id, operationSchema, permitSchema, planSchema, productsSchema,
  quoteSchema, quotesSchema, record, transactionSchema, txId, upstreamData, type TraceEntry,
} from './contracts.js';
import { data, upstreamFault, type Gateways, type PlannerModel, type Reply } from './dependencies.js';
import { planDigest, planIdFor, quoteFacts, quoteReferences, quoteSnapshot, reference, requestIdFor, selectQuote } from './planning.js';
import type { Claim, RunStore, Work } from './store.js';

function need<T>(value: T | undefined): T {
  if (value === undefined) throw new Fault('INTERNAL_ERROR');
  return value;
}

function faultFrom(error: unknown) { return error instanceof Fault ? error : new Fault('INTERNAL_ERROR'); }

function trace(
  work: Work, traces: TraceEntry[], tool: string, startedAt: string,
  input: Record<string, unknown>, output: Record<string, unknown>, txId?: string,
) {
  const { runId, taskId, planId, approvalId, permitId, requestId, executionId, operationId } = work.run;
  const businessIds: Record<string, string> = { runId, taskId };
  for (const [key, value] of Object.entries({ planId, approvalId, permitId, requestId, executionId, operationId })) {
    if (value) businessIds[key] = value;
  }
  traces.push({ tool, startedAt, finishedAt: new Date().toISOString(), input, output, businessIds, ...(txId ? { txId } : {}) });
}

function checkMode(work: Work, reply: Reply) {
  if (reply.mode !== work.mode) throw new Fault('DEPENDENCY_UNAVAILABLE', '依赖服务运行模式不匹配');
  return reply;
}

function finish(work: Work) {
  work.phase = 'finished';
  work.nextAt = null;
}

function fail(work: Work, fault: Fault) {
  work.run.status = 'Failed';
  work.run.error = fault.detail;
  delete work.run.reason;
  finish(work);
}

function noSolution(work: Work, reason: string, unmetConstraints: string[]) {
  work.run.status = 'NoSolution';
  work.run.reason = reason;
  work.run.unmetConstraints = unmetConstraints;
  finish(work);
}

export class Runner {
  private timer?: NodeJS.Timeout;
  private active?: Promise<void>;
  private readonly leaseDuration: number;

  constructor(
    private readonly store: RunStore,
    private readonly gateways: Gateways,
    private readonly model: PlannerModel,
    private readonly config: Configuration,
  ) {
    this.leaseDuration = config.httpTimeout * 4 + config.model.timeout + 10000;
  }

  start() {
    if (!this.timer) this.timer = setInterval(() => this.wake(), Math.min(this.config.pollInterval, 100));
    this.wake();
  }

  wake() {
    if (!this.timer || this.active) return;
    try {
      const claim = this.store.claim(this.leaseDuration);
      if (!claim) return;
      this.active = this.advance(claim)
        .catch(() => console.error('6号 agent 无法保存运行状态'))
        .finally(() => { this.active = undefined; });
    } catch {
      console.error('6号 agent 无法读取待执行运行');
    }
  }

  async stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.active;
  }

  private later(work: Work) { work.nextAt = Date.now() + this.config.pollInterval; }

  private waitForApproval(work: Work) {
    const deadline = need(work.approvalDeadline);
    work.nextAt = Date.now() >= deadline ? null : Math.min(deadline, Date.now() + this.config.pollInterval);
  }

  private async advance(claim: Claim) {
    const { work } = claim;
    const traces: TraceEntry[] = [];
    try {
      switch (work.phase) {
        case 'planning': await this.plan(work, traces); break;
        case 'submitting': await this.submit(work, traces); break;
        case 'approval': await this.approval(work, traces); break;
        case 'consuming': await this.consume(claim, traces); break;
        case 'recovery': await this.recover(work, traces); break;
        case 'finished': finish(work); break;
      }
    } catch (error) {
      const fault = faultFrom(error);
      if (work.phase === 'recovery') this.later(work);
      else if (work.phase === 'approval' && fault.detail.retryable) this.waitForApproval(work);
      else if (work.phase === 'submitting' && fault.detail.retryable) this.later(work);
      else fail(work, fault);
    }
    this.store.save(claim, traces);
  }

  private async plan(work: Work, traces: TraceEntry[]) {
    const { task, run } = work;
    const searchedAt = new Date().toISOString();
    if (task.preference==='AI_REVIEW') {
      const {decision,selected,items,rationale,modelId}=await selectedBid(this.gateways,task);
      const snapshot=quoteSnapshot(task,selected);
      const ref=reference(selected);
      const exact=upstreamData(quoteSchema,data(checkMode(work,await this.gateways.getQuote(ref.quoteId,ref.quoteVersion))));
      if(planDigest(quoteSnapshot(task,exact))!==planDigest(snapshot)) throw new Fault('PLAN_MISMATCH');
      trace(work,traces,'GetQuote',searchedAt,{taskId:task.taskId},{quotes:items.map(quoteFacts),selected:ref});
      work.decision=decision;
      work.model={mode:'real',modelId};
      work.plan={planId:planIdFor(run.runId,run.taskId),planSnapshot:snapshot,planHash:planDigest(snapshot),
        rationale,quoteRefs:quoteReferences(items)};
      work.phase='submitting';
      work.nextAt=Date.now();
      return;
    }
    const productsReply = checkMode(work, await this.gateways.searchProducts());
    const { items: products } = upstreamData(productsSchema, data(productsReply));
    const found = products.some((item) => item.productId === task.productId);
    trace(work, traces, 'SearchProducts', searchedAt, { productId: task.productId }, { found });
    if (!found) return noSolution(work, '商品目录中没有所需商品', ['productId']);

    const listedAt = new Date().toISOString();
    const listed = checkMode(work, await this.gateways.listQuotes(task.productId, task.quantity));
    let { items } = upstreamData(quotesSchema, data(listed));
    if (work.mode === 'real') {
      const reply = checkMode(work, await this.gateways.getGrant(task.grantId));
      const grant = upstreamData(z.object({
        taskId: id, grantId: id, status: z.string(), allowedSuppliers: z.array(id).min(1),
      }), data(reply));
      if (grant.taskId !== task.taskId || grant.grantId !== task.grantId || grant.status !== 'Active')
        throw new Fault('PLAN_MISMATCH');
      items = items.filter(q => grant.allowedSuppliers.includes(q.supplierId));
    }
    const quoteRefs = quoteReferences(items);
    trace(work, traces, 'GetQuote', listedAt, { productId: task.productId, quantity: task.quantity }, { quoteRefs, quotes: items.map(quoteFacts) });
    if (!items.length) return noSolution(work, '授权范围内没有该商品和数量的报价', ['quantity']);
    const { selected, unmet } = selectQuote(task, items);
    if (!selected) return noSolution(work, '所有报价均未满足全部采购约束', unmet);

    const checkedAt = new Date().toISOString();
    const checked = checkMode(work, await this.gateways.getQuote(selected.quoteId, selected.quoteVersion));
    const versioned = upstreamData(quoteSchema, data(checked));
    const snapshot = quoteSnapshot(task, selected);
    const digest = planDigest(snapshot);
    if (planDigest(quoteSnapshot(task, versioned)) !== digest) throw new Fault('PLAN_MISMATCH');
    trace(work, traces, 'GetQuote', checkedAt, reference(selected), quoteFacts(versioned));

    const explanation = await this.model.explain(task, items, versioned);
    if (work.mode === 'real' && explanation.evidence.mode === 'mock') throw new Fault('DEPENDENCY_UNAVAILABLE');
    work.model = explanation.evidence;
    work.plan = { planId: planIdFor(run.runId, run.taskId), planSnapshot: snapshot, planHash: digest,
      rationale: explanation.rationale, quoteRefs };
    work.phase = 'submitting';
    work.nextAt = Date.now();
  }

  private async submit(work: Work, traces: TraceEntry[]) {
    const plan = need(work.plan);
    const started = new Date().toISOString();
    const reply = checkMode(work, await this.gateways.submitPlan(plan));
    trace(work, traces, 'SubmitPlan', started, {
      planId: plan.planId, planHash: plan.planHash,
      quoteId: plan.planSnapshot.quoteId, quoteVersion: plan.planSnapshot.quoteVersion,
    }, { httpStatus: reply.status, model: work.model, ...(reply.body.replayed ? { replayed: true } : {}) });
    const current = upstreamData(planSchema, data(reply));
    if (current.planId !== plan.planId || current.planHash !== plan.planHash || planDigest(current.planSnapshot) !== plan.planHash) {
      throw new Fault('PLAN_MISMATCH');
    }
    work.run.planId = plan.planId;
    work.run.status = 'WaitingApproval';
    work.approvalDeadline = Date.now() + this.config.approvalWindow;
    work.phase = 'approval';
    work.nextAt = Date.now();
  }

  private async approval(work: Work, traces: TraceEntry[]) {
    if (Date.now() >= need(work.approvalDeadline)) {
      this.waitForApproval(work);
      return;
    }
    const saved = need(work.plan);
    const reply = await this.gateways.getPlan(saved.planId);
    const plan = upstreamData(planSchema, data(reply));
    if (plan.planId !== saved.planId || plan.planHash !== saved.planHash || planDigest(plan.planSnapshot) !== saved.planHash) {
      throw new Fault('PLAN_MISMATCH');
    }
    if (reply.mode === 'mock' || work.mode === 'mock' || this.config.mode === 'mock') {
      this.waitForApproval(work);
      return;
    }
    const { approvalId, operationId } = plan;
    if (operationId) work.run.operationId = operationId;
    else delete work.run.operationId;
    if (plan.status !== 'Approved' || !approvalId) {
      this.waitForApproval(work);
      return;
    }
    if (work.run.approvalId && work.run.approvalId !== approvalId) throw new Fault('PLAN_MISMATCH');
    work.run.approvalId = approvalId;

    const lookedAt = new Date().toISOString();
    const permitReply = await this.gateways.getPermit(approvalId);
    if (permitReply.mode === 'mock' || upstreamFault(permitReply).detail.code === 'NOT_FOUND') {
      this.waitForApproval(work);
      return;
    }
    const permit = upstreamData(permitSchema, data(permitReply));
    trace(work, traces, 'GetPermit', lookedAt, { approvalId }, { permitId: permit.permitId, status: permit.status });
    if (permit.approvalId !== approvalId || permit.grantId !== work.task.grantId || permit.planHash !== saved.planHash ||
        permit.supplierId !== saved.planSnapshot.supplierId || permit.amount !== saved.planSnapshot.amount ||
        (plan.permitId && plan.permitId !== permit.permitId)) throw new Fault('PLAN_MISMATCH');
    if (permit.status !== 'Active') throw new Fault(permit.status === 'Revoked' ? 'PERMIT_REVOKED' : 'PERMIT_CONSUMED');

    const { run } = work;
    run.permitId = permit.permitId;
    run.requestId = requestIdFor(run.runId, run.taskId);
    run.status = 'Running';
    delete run.operationId;
    work.consumption = { requestId: run.requestId, permitId: permit.permitId, planSnapshot: saved.planSnapshot,
      planHash: saved.planHash, supplierId: permit.supplierId, amount: permit.amount, action: 'CREATE_ORDER' };
    work.phase = 'consuming';
    work.nextAt = Date.now();
  }

  private completed(work: Work, reply: Reply) {
    if (reply.mode === 'mock' || work.mode === 'mock' || this.config.mode === 'mock') return undefined;
    const result = executionSchema.safeParse(data(reply));
    if (!result.success) return undefined;
    const { execution, order } = result.data;
    const expected = need(work.consumption);
    if (execution.requestId !== expected.requestId || execution.permitId !== expected.permitId ||
        execution.planHash !== expected.planHash || execution.payloadHash !== payloadHash(expected) ||
        execution.approvalId !== work.run.approvalId ||
        execution.grantId !== work.task.grantId || order.orderId !== execution.orderId ||
        order.executionId !== execution.executionId || order.permitId !== expected.permitId ||
        order.planHash !== expected.planHash || planDigest(order.planSnapshot) !== expected.planHash ||
        order.amount !== expected.amount || order.supplierId !== expected.supplierId ||
        (work.consumeTxId && execution.consumeTxId !== work.consumeTxId)) return undefined;
    work.execution = execution;
    work.run.executionId = execution.executionId;
    work.run.status = 'Completed';
    delete work.run.reason;
    finish(work);
    return execution;
  }

  private async consume(claim: Claim, traces: TraceEntry[]) {
    const { work } = claim;
    if (this.config.mode !== 'real' || work.mode !== 'real') throw new Fault('INVALID_STATE');
    if (!this.config.procurement.token) throw new Fault('DEPENDENCY_UNAVAILABLE');
    const payload = need(work.consumption);
    const started = new Date().toISOString();
    work.phase = 'recovery';
    work.run.reason = 'EXECUTION_PENDING';
    this.later(work);
    // Commit the recovery intent before the network can observe the request.
    this.store.save(claim, [], false);

    const input = { requestId: payload.requestId, permitId: payload.permitId, amount: payload.amount };
    let reply: Reply;
    try { reply = await this.gateways.consume(payload); } catch {
      trace(work, traces, 'ConsumePermitAndCreateOrder', started, input, { outcome: 'UNKNOWN' });
      return;
    }
    if (reply.mode === 'mock') {
      trace(work, traces, 'ConsumePermitAndCreateOrder', started, input, { httpStatus: reply.status, mode: 'mock' });
      return;
    }
    const tx = transactionSchema.safeParse(reply.body.transaction).data;
    if (tx?.txId) work.consumeTxId = tx.txId;
    else if (reply.body.replayed === true && reply.status === 200 && reply.body.ok === true) {
      work.consumeTxId = txId.safeParse(reply.body.originalTxId).data;
    }
    const operationId = id.safeParse(record(reply.body.recovery).operationId ?? reply.body.operationId).data;
    if (operationId) work.run.operationId = operationId;
    const fault = upstreamFault(reply);
    trace(work, traces, 'ConsumePermitAndCreateOrder', started, input, {
      httpStatus: reply.status, status: tx?.status, ...(reply.body.ok === false ? { code: fault.detail.code } : {}),
    }, work.consumeTxId);

    if (reply.status === 200 && tx?.status === 'VALID' && tx.txId && tx.validationCode === 'VALID') {
      this.completed(work, reply);
    } else if (tx?.status === 'INVALID' || fault.detail.code === 'COMMIT_INVALID') {
      work.invalidCommit = true;
    } else if (reply.body.transaction === undefined && reply.body.recovery === undefined && !operationId && reply.status === 503 &&
        record(reply.body.error).code === 'DEPENDENCY_UNAVAILABLE' && reply.body.ok === false) {
      // This envelope means the gateway confirmed that it did not submit a transaction.
      work.phase = 'consuming';
      delete work.run.reason;
    } else if (tx?.status !== 'UNKNOWN' && !operationId && fault.status >= 400 && fault.status <= 409) {
      fail(work, fault);
    }
  }

  private async recover(work: Work, traces: TraceEntry[]) {
    if (this.config.mode !== 'real') { this.later(work); return; }
    const { requestId } = need(work.consumption);
    const { operationId } = work.run;
    const started = new Date().toISOString();
    let operation;
    if (operationId) {
      const reply = await this.gateways.getOperation(operationId).catch(() => undefined);
      if (reply?.mode === 'real' && reply.status === 200 && reply.body.ok === true) {
        const result = operationSchema.safeParse(reply.body.data).data;
        if (result?.operationId === operationId && (!result.requestId || result.requestId === requestId)) operation = result;
      }
    }
    const reply = await this.gateways.queryExecution(requestId);
    const conflictingTx = operation?.txId && work.consumeTxId && operation.txId !== work.consumeTxId;
    if (operation?.txId && !conflictingTx) work.consumeTxId = operation.txId;
    const invalid = work.invalidCommit || operation?.status === 'INVALID';
    const execution = !conflictingTx && !invalid && reply.status === 200 && reply.body.ok === true
      ? this.completed(work, reply) : undefined;
    const absent = reply.mode === 'real' && upstreamFault(reply).detail.code === 'NOT_FOUND';
    if (!conflictingTx && invalid && absent) fail(work, new Fault('COMMIT_INVALID'));
    else if (!execution) this.later(work);

    const observation = JSON.stringify([reply.status, reply.mode, operation?.status, operation?.validationCode]);
    if (execution || work.phase === 'finished' || work.recoveryObservation !== observation) {
      trace(work, traces, 'QueryExecution', started, { requestId, ...(operationId ? { operationId } : {}) }, {
        httpStatus: reply.status, found: Boolean(execution), operationStatus: operation?.status,
        validationCode: operation?.validationCode,
      }, execution?.consumeTxId ?? operation?.txId);
      work.recoveryObservation = observation;
    }
  }
}
