import { isDeepStrictEqual } from 'node:util';
import { checkPermit, singleId } from './authorization';
import { Context } from './context';
import { canReadOrder, orderLinks } from './queries';
import {
  Approval, Execution, Grant, Order, Payload, Permit, PlanSnapshot,
  check, confirmationId, digest, executionId, fields, id, integer,
  orderId, payloadHash, planHash, snapshot, valid,
} from './generated/chainpermit';

export interface ConsumeInput extends Payload {
  requestId: string;
  planSnapshot: PlanSnapshot;
}
interface RequestIndex { payloadHash: string; executionId: string }
interface Pair { execution: Execution; order: Order }
interface Consumption extends Pair { permit: Permit; grant: Grant }
export interface ConsumptionAPI {
  ConsumePermitAndCreateOrder: [ConsumeInput, Consumption];
  ConfirmOrder: [{ orderId: string; confirmationId: string }, Order];
  QueryOrder: [{ orderId: string }, Order];
  QueryExecution: [{ requestId: string }, Pair];
  QueryExecutionById: [{ executionId: string }, Pair];
}

function parse(input: unknown): ConsumeInput {
  fields(input, ['requestId', 'permitId', 'planSnapshot', 'planHash', 'supplierId', 'amount', 'action']);
  const { requestId, permitId, supplierId, amount, action } = input;
  id(requestId);
  id(permitId);
  id(supplierId);
  integer(amount);
  digest(input.planHash);
  valid(action === 'CREATE_ORDER', 'action');
  const s = snapshot(input.planSnapshot);
  check(planHash(s) === input.planHash, 'PLAN_MISMATCH', 'snapshot digest mismatch');
  return { requestId, permitId, supplierId, amount, action, planSnapshot: s, planHash: input.planHash };
}

function requireAgent(ctx: Context) {
  check(ctx.caller.role === 'agent', 'FORBIDDEN', 'agent required');
}

async function loadOrder(ctx: Context, oid: string) {
  const order = await ctx.require<Order>(ctx.key.order(oid));
  check(order.orderId === oid, 'INVALID_STATE', 'order key mismatch');
  const links = await orderLinks(ctx, order);
  check(canReadOrder(ctx, order, links.grant), 'FORBIDDEN', 'order access denied');
  return { order, ...links };
}

async function loadExecution(ctx: Context, eid: string) {
  const result = await loadOrder(ctx, orderId(eid));
  check(result.execution.executionId === eid, 'INVALID_STATE', 'order points to another execution');
  return result;
}

async function recover(ctx: Context, requestId: string, index: RequestIndex) {
  check(index.executionId === executionId(ctx.identity, requestId), 'INVALID_STATE', 'request index mismatch');
  const result = await loadExecution(ctx, index.executionId);
  const e = result.execution;
  check(e.callerIdentity === ctx.identity && e.requestId === requestId && e.payloadHash === index.payloadHash,
    'INVALID_STATE', 'request scope mismatch');
  return result;
}

export async function ConsumePermitAndCreateOrder(ctx: Context, input: unknown): Promise<Consumption> {
  requireAgent(ctx);
  const args = parse(input);
  const hash = payloadHash(args);
  const requestKey = ctx.key.request(ctx.identity, args.requestId);
  const old = await ctx.read<RequestIndex>(requestKey);

  // Recovery comes before current revocation and budget checks. No write on replay.
  if (old) {
    check(old.payloadHash === hash, 'IDEMPOTENCY_CONFLICT', 'request payload changed');
    const { execution, order, permit, grant, approval } = await recover(ctx, args.requestId, old);
    check(isDeepStrictEqual(approval.planSnapshot, args.planSnapshot),
      'PLAN_MISMATCH', 'snapshot changed on replay');
    return { execution, order, permit, grant };
  }

  const permitKey = ctx.key.permit(args.permitId);
  const p = await ctx.require<Permit>(permitKey);
  const grantKey = ctx.key.grant(p.grantId);
  const g = await ctx.require<Grant>(grantKey);
  check(p.agentIdentity === ctx.identity && g.agentIdentity === ctx.identity,
    'IDENTITY_MISMATCH', 'not the bound agent');
  const a = await ctx.require<Approval>(ctx.key.approval(p.approvalId));
  checkPermit(p, a, g);
  check(p.permitId === args.permitId && g.policyVersion === 'v1' &&
    g.allowedSuppliers.includes(args.supplierId) && g.allowedActions.includes(args.action) &&
    p.supplierId === args.supplierId && p.action === args.action && p.amount === args.amount &&
    p.planHash === args.planHash && isDeepStrictEqual(a.planSnapshot, args.planSnapshot),
    'PLAN_MISMATCH', 'outside approved scope');
  check(p.status !== 'Consumed', 'PERMIT_CONSUMED', 'permit already used');
  check(p.status === 'Active', 'PERMIT_REVOKED', 'permit revoked');
  check(g.status === 'Active', 'GRANT_REVOKED', 'grant revoked');
  check(p.executionId === '', 'INVALID_STATE', 'active permit has an execution');
  integer(g.budgetUsed, 0);
  integer(g.budgetLimit);
  check(args.amount <= g.budgetLimit - g.budgetUsed, 'BUDGET_EXCEEDED', 'insufficient budget');

  const eid = executionId(ctx.identity, args.requestId);
  const oid = orderId(eid);
  const executionKey = ctx.key.execution(eid);
  const orderKey = ctx.key.order(oid);
  check(!await ctx.read(executionKey) && !await ctx.read(orderKey),
    'INVALID_STATE', 'existing result without matching request index');

  // Every permit sharing this Grant competes on grantKey at Fabric validation.
  const grant: Grant = { ...g, budgetUsed: g.budgetUsed + args.amount, lastTxId: ctx.tx };
  const permit: Permit = { ...p, executionId: eid, status: 'Consumed', lastTxId: ctx.tx };
  const execution: Execution = {
    ...ctx.created(), executionId: eid, orderId: oid, requestId: args.requestId,
    callerIdentity: ctx.identity, payloadHash: hash, permitId: p.permitId, grantId: g.grantId,
    approvalId: a.approvalId, planHash: p.planHash, consumeTxId: ctx.tx,
  };
  const order: Order = {
    ...ctx.created(), orderId: oid, executionId: eid, permitId: p.permitId,
    supplierId: p.supplierId, planSnapshot: a.planSnapshot, planHash: p.planHash,
    amount: p.amount, status: 'PendingSupplier', supplierConfirmation: null,
  };
  await ctx.put(grantKey, grant);
  await ctx.put(permitKey, permit);
  await ctx.put(executionKey, execution);
  await ctx.put(orderKey, order);
  await ctx.put<RequestIndex>(requestKey, { payloadHash: hash, executionId: eid });
  return { execution, order, permit, grant };
}

export async function ConfirmOrder(ctx: Context, input: unknown): Promise<Order> {
  check(ctx.caller.role === 'supplier', 'FORBIDDEN', 'supplier required');
  fields(input, ['orderId', 'confirmationId']);
  id(input.orderId);
  id(input.confirmationId);
  const { order } = await loadOrder(ctx, input.orderId);
  if (order.status === 'Confirmed') {
    check(order.supplierConfirmation?.confirmationId === input.confirmationId,
      'IDEMPOTENCY_CONFLICT', 'confirmation ID changed');
    check(order.supplierConfirmation.supplierIdentity === ctx.identity,
      'IDENTITY_MISMATCH', 'another supplier identity confirmed this order');
    return order;
  }
  check(order.status === 'PendingSupplier' && order.supplierConfirmation === null,
    'INVALID_STATE', 'order is not pending');
  valid(input.confirmationId === confirmationId(input.orderId), 'confirmationId');
  return ctx.put<Order>(ctx.key.order(order.orderId), {
    ...order, status: 'Confirmed', lastTxId: ctx.tx,
    supplierConfirmation: { confirmationId: input.confirmationId, supplierIdentity: ctx.identity, confirmTxId: ctx.tx },
  });
}

export async function QueryOrder(ctx: Context, input: unknown) {
  return (await loadOrder(ctx, singleId(input, 'orderId'))).order;
}
export async function QueryExecution(ctx: Context, input: unknown): Promise<Pair> {
  requireAgent(ctx);
  const requestId = singleId(input, 'requestId');
  const index = await ctx.require<RequestIndex>(ctx.key.request(ctx.identity, requestId));
  const { execution, order } = await recover(ctx, requestId, index);
  return { execution, order };
}
export async function QueryExecutionById(ctx: Context, input: unknown): Promise<Pair> {
  const { execution, order } = await loadExecution(ctx, singleId(input, 'executionId'));
  return { execution, order };
}
