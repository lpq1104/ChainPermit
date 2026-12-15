import { isDeepStrictEqual } from 'node:util';
import { Context, registered } from './context';
import {
  Approval, Grant, GrantInput, Permit, check, valid, id, digest, fields, integer,
  permitId, planHash, snapshot,
} from './generated/chainpermit';

export function singleId(input: unknown, field: string): string {
  fields(input, [field]);
  const value = input[field];
  id(value);
  return value;
}

export function sameInput(record: object, input: object) {
  check(Object.entries(input).every(([k, v]) => isDeepStrictEqual(Reflect.get(record, k), v)),
    'IDEMPOTENCY_CONFLICT', 'different immutable input');
}

export async function CreateGrant(ctx: Context, input: unknown): Promise<Grant> {
  ctx.supervisor();
  fields(input, ['grantId', 'taskId', 'agentIdentity', 'allowedSuppliers', 'allowedActions',
    'budgetLimit', 'policyVersion']);
  const { grantId, taskId, agentIdentity, allowedSuppliers, allowedActions, budgetLimit, policyVersion } = input;
  id(grantId);
  id(taskId);
  integer(budgetLimit);
  valid(policyVersion === 'v1' && isDeepStrictEqual(allowedActions, ['CREATE_ORDER']), 'policy or actions');
  valid(typeof agentIdentity === 'string' && agentIdentity.length, 'agentIdentity');
  valid(Array.isArray(allowedSuppliers) && allowedSuppliers.length >= 1 && allowedSuppliers.length <= 20 &&
    new Set(allowedSuppliers).size === allowedSuppliers.length, 'allowedSuppliers');
  allowedSuppliers.forEach(id);
  const args: GrantInput = { grantId, taskId, agentIdentity, allowedSuppliers: [...allowedSuppliers].sort(),
    allowedActions: ['CREATE_ORDER'], budgetLimit, policyVersion };
  const key = ctx.key.grant(grantId);
  const old = await ctx.read<Grant>(key);
  if (old) {
    ctx.supervisor(old);
    sameInput(old, args);
    return old;
  }
  check(registered('agent', agentIdentity), 'IDENTITY_MISMATCH', 'unknown agent');
  valid(allowedSuppliers.every(s => registered('supplier', s)), 'unknown supplier');
  return ctx.put<Grant>(key, { ...ctx.created(), ...args, principalId: ctx.identity, budgetUsed: 0, status: 'Active' });
}

export async function RevokeGrant(ctx: Context, input: unknown): Promise<Grant> {
  ctx.supervisor();
  const key = ctx.key.grant(singleId(input, 'grantId'));
  const g = await ctx.require<Grant>(key);
  ctx.supervisor(g);
  if (g.status === 'Revoked') return g;
  return ctx.put<Grant>(key, { ...g, status: 'Revoked', lastTxId: ctx.tx });
}

function checkScope(g: Grant, s: Approval['planSnapshot']) {
  check(g.status === 'Active', 'GRANT_REVOKED', 'grant revoked');
  check(g.grantId === s.grantId && g.taskId === s.taskId &&
    g.allowedSuppliers.includes(s.supplierId) && g.allowedActions.includes('CREATE_ORDER'),
    'PLAN_MISMATCH', 'snapshot outside grant');
  check(s.amount <= g.budgetLimit - g.budgetUsed, 'BUDGET_EXCEEDED', 'insufficient budget');
}

export async function ApprovePlan(ctx: Context, input: unknown): Promise<Approval> {
  ctx.supervisor();
  fields(input, ['approvalId', 'grantId', 'planSnapshot', 'planHash']);
  const { approvalId, grantId } = input;
  id(approvalId);
  id(grantId);
  digest(input.planHash);
  const s = snapshot(input.planSnapshot);
  const key = ctx.key.approval(approvalId);
  const old = await ctx.read<Approval>(key);
  if (old) {
    ctx.supervisor(await ctx.require<Grant>(ctx.key.grant(old.grantId)));
    sameInput(old, input);
    return old;
  }
  const g = await ctx.require<Grant>(ctx.key.grant(grantId));
  ctx.supervisor(g);
  check(planHash(s) === input.planHash, 'PLAN_MISMATCH', 'snapshot digest mismatch');
  checkScope(g, s);
  return ctx.put<Approval>(key, {
    ...ctx.created(), approvalId, grantId, planSnapshot: s, planHash: input.planHash,
    supplierId: s.supplierId, amount: s.amount, approverIdentity: ctx.identity,
    permitId: '', status: 'Approved',
  });
}

export function checkPermit(p: Permit, a: Approval, g: Grant) {
  check(a.status === 'Approved' && a.grantId === g.grantId && a.approverIdentity === g.principalId &&
    a.planSnapshot.taskId === g.taskId && a.planSnapshot.grantId === g.grantId &&
    a.supplierId === a.planSnapshot.supplierId && a.amount === a.planSnapshot.amount &&
    a.planHash === planHash(a.planSnapshot) && p.planHash === a.planHash &&
    p.approvalId === a.approvalId && p.permitId === permitId(a.approvalId) && a.permitId === p.permitId &&
    p.grantId === g.grantId && p.agentIdentity === g.agentIdentity && p.supplierId === a.supplierId &&
    p.action === 'CREATE_ORDER' && p.amount === a.amount, 'INVALID_STATE', 'broken permit references');
}

export async function IssuePermit(ctx: Context, input: unknown): Promise<Permit> {
  ctx.supervisor();
  const approvalId = singleId(input, 'approvalId');
  const approvalKey = ctx.key.approval(approvalId);
  const a = await ctx.require<Approval>(approvalKey);
  const g = await ctx.require<Grant>(ctx.key.grant(a.grantId));
  ctx.supervisor(g);
  const pid = permitId(approvalId);
  const key = ctx.key.permit(pid);
  // Both keys are in the read set, including a missing permit. Concurrent proposals
  // must compete at validation. Replay never writes or reconstructs a spent permit.
  const old = await ctx.read<Permit>(key);
  if (old) {
    checkPermit(old, a, g);
    return old;
  }
  check(a.approvalId === approvalId && a.permitId === '', 'INVALID_STATE', 'broken approval link');
  checkScope(g, a.planSnapshot);
  const linked = { ...a, permitId: pid, lastTxId: ctx.tx };
  const permit: Permit = { ...ctx.created(), permitId: pid, approvalId, grantId: g.grantId,
    agentIdentity: g.agentIdentity, supplierId: a.supplierId, action: 'CREATE_ORDER',
    planHash: a.planHash, amount: a.amount, executionId: '', status: 'Active' };
  checkPermit(permit, linked, g);
  await ctx.put(approvalKey, linked);
  return ctx.put(key, permit);
}

export async function RevokePermit(ctx: Context, input: unknown): Promise<Permit> {
  ctx.supervisor();
  const key = ctx.key.permit(singleId(input, 'permitId'));
  const p = await ctx.require<Permit>(key);
  const g = await ctx.require<Grant>(ctx.key.grant(p.grantId));
  ctx.supervisor(g);
  checkPermit(p, await ctx.require<Approval>(ctx.key.approval(p.approvalId)), g);
  if (p.status === 'Revoked') return p;
  check(p.status === 'Active', 'INVALID_STATE', 'consumed permit');
  return ctx.put<Permit>(key, { ...p, status: 'Revoked', lastTxId: ctx.tx });
}
