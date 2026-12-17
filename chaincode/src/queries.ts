import { Context, decode } from './context';
import { singleId, checkPermit } from './authorization';
import {
  Approval, Grant, Permit, Order, Execution, RecordType, Records, check, valid,
  fields, id, integer, planHash, executionId, orderId, payloadHash,
} from './generated/chainpermit';

export async function orderLinks(ctx: Context, order: Order) {
  const e = await ctx.require<Execution>(ctx.key.execution(order.executionId));
  const p = await ctx.require<Permit>(ctx.key.permit(order.permitId));
  const a = await ctx.require<Approval>(ctx.key.approval(p.approvalId));
  const g = await ctx.require<Grant>(ctx.key.grant(p.grantId));
  checkPermit(p, a, g);
  check(e.executionId === executionId(e.callerIdentity, e.requestId) && order.orderId === orderId(e.executionId) &&
    e.createTxId === e.consumeTxId && order.createTxId === e.consumeTxId && e.payloadHash === payloadHash(p) &&
    p.status === 'Consumed' && p.executionId === e.executionId &&
    order.executionId === e.executionId && e.orderId === order.orderId && e.permitId === p.permitId &&
    order.permitId === p.permitId && e.grantId === g.grantId && e.approvalId === a.approvalId &&
    e.callerIdentity === g.agentIdentity && e.planHash === p.planHash &&
    order.supplierId === p.supplierId && order.amount === p.amount &&
    order.planHash === p.planHash && planHash(order.planSnapshot) === p.planHash,
    'INVALID_STATE', 'broken order references');
  return { execution: e, permit: p, approval: a, grant: g };
}

export async function orderGrant(ctx: Context, order: Order): Promise<Grant> {
  return (await orderLinks(ctx, order)).grant;
}

export function canReadOrder(ctx: Context, order: Order, grant: Grant) {
  return ctx.owns(grant) || ctx.caller.role === 'auditor' ||
    (ctx.caller.role === 'supplier' && ctx.caller.supplierId === order.supplierId);
}

// Supplier visibility begins with an actual order, never just the Grant allowlist.
// All range reads in this module are query-only.
async function supplierCanRead(ctx: Context, row: Grant | Approval | Permit): Promise<boolean> {
  const supplier = ctx.caller.supplierId;
  if ('principalId' in row) {
    if (!row.allowedSuppliers.includes(supplier)) return false;
    for await (const kv of ctx.stub.getStateByPartialCompositeKey('order', [])) {
      const o = decode<Order>(kv.value);
      if (o.supplierId === supplier && o.planSnapshot.grantId === row.grantId &&
          (await orderGrant(ctx, o)).grantId === row.grantId) return true;
    }
    return false;
  }
  if (!row.permitId || row.supplierId !== supplier) return false;
  const p = 'executionId' in row ? row : await ctx.require<Permit>(ctx.key.permit(row.permitId));
  if (p.status !== 'Consumed' || p.approvalId !== row.approvalId) return false;
  const e = await ctx.require<Execution>(ctx.key.execution(p.executionId));
  const o = await ctx.require<Order>(ctx.key.order(e.orderId));
  return o.supplierId === supplier && o.permitId === p.permitId && (await orderGrant(ctx, o)).grantId === row.grantId;
}

export async function canRead(ctx: Context, row: Records[RecordType]): Promise<boolean> {
  if ('orderId' in row) {
    const order = 'supplierId' in row ? row : await ctx.require<Order>(ctx.key.order(row.orderId));
    check(order.orderId === row.orderId && order.executionId === row.executionId,
      'INVALID_STATE', 'order and execution do not match');
    return canReadOrder(ctx, order, await orderGrant(ctx, order));
  }
  if (ctx.caller.role === 'auditor') return true;
  if (ctx.caller.role === 'supplier') return supplierCanRead(ctx, row);
  const grant = 'principalId' in row ? row : await ctx.require<Grant>(ctx.key.grant(row.grantId));
  return ctx.owns(grant);
}

const namespaces = { Grant: 'grant', Approval: 'approval', Permit: 'permit', Execution: 'execution', Order: 'order' } as const;
function recordType(type: unknown): asserts type is RecordType {
  valid(typeof type === 'string' && Object.hasOwn(namespaces, type), 'type');
}
async function query<T extends RecordType>(ctx: Context, type: T, value: string): Promise<Records[T]> {
  const row = await ctx.require<Records[T]>(ctx.key[namespaces[type]](value));
  check(await canRead(ctx, row), 'FORBIDDEN', 'record access denied');
  return row;
}
export const QueryGrant = (ctx: Context, input: unknown) => query(ctx, 'Grant', singleId(input, 'grantId'));
export const QueryApproval = (ctx: Context, input: unknown) => query(ctx, 'Approval', singleId(input, 'approvalId'));
export const QueryPermit = (ctx: Context, input: unknown) => query(ctx, 'Permit', singleId(input, 'permitId'));

export async function QueryHistory(ctx: Context, input: unknown) {
  fields(input, ['type', 'id']);
  const type = input.type;
  recordType(type);
  id(input.id);
  await query(ctx, type, input.id);
  const items = [];
  for await (const entry of ctx.stub.getHistoryForKey(ctx.key[namespaces[type]](input.id))) {
    items.push({ txId: entry.txId, isDelete: entry.isDelete,
      value: entry.isDelete ? null : decode<Records[RecordType]>(entry.value) });
  }
  return { items };
}

// LevelDB bookmarks are the next composite key. Keep raw NULs out of transport,
// disallow changing namespaces or starting a page on an arbitrary ledger key.
function cursor(ctx: Context, ns: string, token: unknown): string {
  if (token === undefined) return '';
  valid(typeof token === 'string' && token.length > 0 && token.length <= 4096, 'bookmark');
  const raw = Buffer.from(token, 'base64url').toString();
  const prefix = ctx.stub.createCompositeKey(ns, []);
  valid(Buffer.from(raw).toString('base64url') === token && raw.startsWith(prefix) &&
    raw.endsWith('\0') && /^[A-Za-z0-9_-]{1,96}$/.test(raw.slice(prefix.length, -1)), 'bookmark');
  return raw;
}
export async function ListRecords(ctx: Context, input: unknown) {
  fields(input, ['type', 'limit'], ['bookmark']);
  const { type, limit } = input;
  recordType(type);
  integer(limit);
  valid(limit <= 100, 'limit');
  const ns = namespaces[type];
  const { iterator, metadata } = await ctx.stub.getStateByPartialCompositeKeyWithPagination(
    ns, [], limit, cursor(ctx, ns, input.bookmark));
  const items = [];
  try {
    while (true) {
      const { value, done } = await iterator.next();
      if (done) break;
      const row = decode<Records[RecordType]>(value.value);
      if (await canRead(ctx, row)) items.push(row);
    }
  } finally {
    await iterator.close();
  }
  // Fabric may omit metadata on an empty result. A filtered page can still have a next key.
  return { items, bookmark: Buffer.from(metadata?.bookmark ?? '').toString('base64url') };
}
