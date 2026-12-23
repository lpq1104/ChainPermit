import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { confirmationId } from './receipts.js';

export const codes = {
  INVALID_ARGUMENT: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  IDENTITY_MISMATCH: 403,
  NOT_FOUND: 404,
  IDEMPOTENCY_CONFLICT: 409,
  PLAN_MISMATCH: 409,
  INVALID_STATE: 409,
  COMMIT_INVALID: 409,
  PAYLOAD_TOO_LARGE: 413,
  DEPENDENCY_UNAVAILABLE: 503,
  INTERNAL_ERROR: 500,
} as const;
export type Code = keyof typeof codes;
export class Fault extends Error {
  constructor(readonly code: Code) {
    super(code);
  }
}
export function requireThat(ok: unknown, code: Code = 'PLAN_MISMATCH'): asserts ok {
  if (!ok) throw new Fault(code);
}
export const id = z.string().regex(/^[A-Za-z0-9_-]{1,96}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const identity = z.string().min(1);
const positive = z.int().positive();
const quoteFields = {
  quoteId: id,
  quoteVersion: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  supplierId: id,
  productId: id,
  quantity: positive,
  unitPrice: positive,
  amount: positive,
  deliveryDays: z.int().nonnegative(),
  warrantyMonths: z.int().nonnegative(),
};
const snapshot = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: id,
  grantId: id,
  ...quoteFields,
});
const fixture = new URL('../../../../shared/fixtures/procurement-v1.json', import.meta.url);
export const quotes = z
  .array(z.strictObject({ ...quoteFields, description: z.string() }))
  .parse(JSON.parse(readFileSync(fixture, 'utf8')).quotes)
  .sort((a, b) => a.quoteId.localeCompare(b.quoteId) || a.quoteVersion.localeCompare(b.quoteVersion));
const base = { schemaVersion: z.literal(1), createTxId: identity, lastTxId: identity.optional() };
export const orderSchema = z.strictObject({
  ...base,
  orderId: id,
  executionId: id,
  permitId: id,
  supplierId: id,
  planSnapshot: snapshot,
  planHash: digest,
  amount: positive,
  status: z.enum(['PendingSupplier', 'Confirmed']),
  supplierConfirmation: z
    .strictObject({ confirmationId: id, supplierIdentity: identity, confirmTxId: identity })
    .nullable(),
});
export type Order = z.infer<typeof orderSchema>;
const executionSchema = z.strictObject({
  ...base,
  executionId: id,
  orderId: id,
  requestId: id,
  callerIdentity: identity,
  payloadHash: digest,
  permitId: id,
  grantId: id,
  approvalId: id,
  planHash: digest,
  consumeTxId: identity,
});
const approvalSchema = z.strictObject({
  ...base,
  approvalId: id,
  grantId: id,
  planSnapshot: snapshot,
  planHash: digest,
  supplierId: id,
  amount: positive,
  approverIdentity: identity,
  permitId: id,
  status: z.literal('Approved'),
});
export const kind = z.enum(['QUOTE_SNAPSHOT', 'AGENT_TRACE', 'EXECUTION_LOG']);
export const evidenceSchema = z.strictObject({
  schemaVersion: z.literal(1),
  evidenceId: id,
  orderId: id,
  kind,
  sha256: digest,
  registrantIdentity: identity,
  createTxId: identity,
});
export const hash = (v: Uint8Array | string) => createHash('sha256').update(v).digest('hex');
export const hashFields = (...values: unknown[]) => hash(JSON.stringify(values));

export type Write = 'ConfirmOrder' | 'RegisterEvidence';
export type Lookup =
  'QueryOrder' | 'QueryExecutionById' | 'QueryApproval' | 'QueryEvidence' | 'ListRecords';
export type Outcome =
  | { status: 'VALID'; validationCode: 'VALID' }
  | { status: 'INVALID'; validationCode: string }
  | { status: 'UNKNOWN' };
export interface OrgS {
  transactionTime?(txId: string): Promise<string | null>;
  readonly identity: string;
  readonly peerAlias: string;
  evaluate(method: Lookup, args: object): Promise<unknown>;
  prepare(method: Write, args: object): Promise<{ txId: string; submit: () => Promise<void> }>;
  status(txId: string): Promise<Outcome>;
  health(): Promise<boolean>;
  close(): void;
}

// Supplier-local checks of B2.4 and B5.1. No dependency on the procurement service.
export async function verifyOrder(peer: OrgS, orderId: string, lookup?: (id: string) => Record<string,unknown> | undefined, supplierId = 'supplier_01'): Promise<Order> {
  const o = orderSchema.parse(await peer.evaluate('QueryOrder', { orderId }));
  requireThat(o.orderId === orderId && o.supplierId === supplierId, 'NOT_FOUND');
  const pair = z
    .strictObject({ execution: executionSchema, order: orderSchema })
    .parse(await peer.evaluate('QueryExecutionById', { executionId: o.executionId }));
  const e = pair.execution;
  requireThat(
    isDeepStrictEqual(pair.order, o) && e.executionId === o.executionId && e.orderId === o.orderId,
  );
  const a = approvalSchema.parse(await peer.evaluate('QueryApproval', { approvalId: e.approvalId }));
  const s = o.planSnapshot;
  const q = lookup ? lookup(s.quoteId) : quotes.find((x) => x.quoteId === s.quoteId && x.quoteVersion === s.quoteVersion);
  requireThat(
    q &&
      Object.keys(quoteFields).every(
        (k) => q[k as keyof typeof quoteFields] === s[k as keyof typeof quoteFields],
      ),
  );
  requireThat(
    s.supplierId === o.supplierId && BigInt(s.quantity) * BigInt(s.unitPrice) === BigInt(s.amount),
  );
  const planHash = hashFields(
    'CP_PLAN_V1',
    1,
    s.taskId,
    s.grantId,
    s.quoteId,
    s.quoteVersion,
    s.supplierId,
    s.productId,
    s.quantity,
    s.unitPrice,
    s.amount,
    s.deliveryDays,
    s.warrantyMonths,
  );
  requireThat(
    [a.planHash, o.planHash, e.planHash].every((v) => v === planHash) &&
      isDeepStrictEqual(a.planSnapshot, s),
  );
  requireThat(
    a.approvalId === e.approvalId &&
      a.grantId === e.grantId &&
      a.grantId === s.grantId &&
      a.supplierId === o.supplierId &&
      a.amount === s.amount &&
      s.amount === o.amount &&
      a.permitId === o.permitId &&
      e.permitId === o.permitId &&
      e.createTxId === e.consumeTxId &&
      o.createTxId === e.consumeTxId,
  );
  requireThat(
    o.permitId === 'p_' + hashFields('CP_PERMIT_V1', a.approvalId) &&
      e.executionId === 'e_' + hashFields('CP_EXEC_V1', e.callerIdentity, e.requestId) &&
      orderId === 'o_' + hashFields('CP_ORDER_V1', e.executionId) &&
      e.payloadHash ===
        hashFields('CP_CONSUME_V1', e.permitId, planHash, o.supplierId, o.amount, 'CREATE_ORDER'),
  );
  const c = o.supplierConfirmation;
  if (o.status === 'Confirmed') {
    requireThat(c && c.confirmationId === confirmationId(orderId) && c.confirmTxId === o.lastTxId);
    requireThat(c.supplierIdentity === peer.identity, 'IDENTITY_MISMATCH');
  } else requireThat(c === null);
  return o;
}
