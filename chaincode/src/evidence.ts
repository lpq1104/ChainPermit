import { Context, decode } from './context';
import { sameInput, singleId } from './authorization';
import { orderGrant } from './queries';
import { Evidence, Order, check, digest, fields, id, valid } from './generated/chainpermit';

async function authorize(ctx: Context, orderId: string, write = false) {
  const order = await ctx.require<Order>(ctx.key.order(orderId));
  check(order.orderId === orderId, 'INVALID_STATE', 'order ID mismatch');
  const g = await orderGrant(ctx, order);
  const supplier = ctx.caller.role === 'supplier' && ctx.caller.supplierId === order.supplierId;
  const owner = ctx.owns(g) && (!write || ctx.caller.role === 'supervisor');
  check(owner || supplier || (!write && ctx.caller.role === 'auditor'), 'FORBIDDEN', 'evidence access denied');
}

export async function RegisterEvidence(ctx: Context, input: unknown): Promise<Evidence> {
  fields(input, ['evidenceId', 'orderId', 'kind', 'sha256']);
  const { evidenceId, orderId, kind, sha256 } = input;
  id(evidenceId);
  id(orderId);
  digest(sha256);
  valid(kind === 'QUOTE_SNAPSHOT' || kind === 'AGENT_TRACE' || kind === 'EXECUTION_LOG', 'kind');
  await authorize(ctx, orderId, true);
  const key = ctx.key.evidence(evidenceId);
  const old = await ctx.read<Evidence>(key);
  if (old) {
    if (old.orderId !== orderId) await authorize(ctx, old.orderId, true);
    sameInput(old, { ...input, registrantIdentity: ctx.identity });
    return old;
  }
  const evidence: Evidence = { ...ctx.created(), evidenceId, orderId, kind, sha256, registrantIdentity: ctx.identity };
  await ctx.put(key, evidence);
  await ctx.put(ctx.key.orderEvidence(orderId, evidenceId), evidenceId);
  return evidence;
}

export async function QueryEvidence(ctx: Context, input: unknown) {
  const e = await ctx.require<Evidence>(ctx.key.evidence(singleId(input, 'evidenceId')));
  await authorize(ctx, e.orderId);
  return e;
}
export async function ListEvidence(ctx: Context, input: unknown) {
  const orderId = singleId(input, 'orderId');
  await authorize(ctx, orderId);
  const items = [];
  for await (const kv of ctx.stub.getStateByPartialCompositeKey('orderEvidence', [orderId])) {
    const e = await ctx.require<Evidence>(ctx.key.evidence(decode<string>(kv.value)));
    check(e.orderId === orderId, 'INVALID_STATE', 'broken evidence index');
    items.push(e);
  }
  return { items };
}
