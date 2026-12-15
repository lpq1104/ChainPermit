// API contract B2–B7. No Fabric runtime import so services can reuse the codecs.
import { createHash } from 'node:crypto';

export interface PlanSnapshot {
  schemaVersion: 1;
  taskId: string;
  grantId: string;
  quoteId: string;
  quoteVersion: string;
  supplierId: string;
  productId: string;
  quantity: number;
  unitPrice: number;
  amount: number;
  deliveryDays: number;
  warrantyMonths: number;
}

export interface LedgerRecord {
  schemaVersion: 1;
  createTxId: string;
  lastTxId?: string;
}
export interface GrantInput {
  grantId: string;
  taskId: string;
  agentIdentity: string;
  allowedSuppliers: string[];
  allowedActions: ['CREATE_ORDER'];
  budgetLimit: number;
  policyVersion: 'v1';
}
export interface Grant extends LedgerRecord, GrantInput {
  principalId: string;
  budgetUsed: number;
  status: 'Active' | 'Revoked';
}
export interface ApprovalInput {
  approvalId: string;
  grantId: string;
  planSnapshot: PlanSnapshot;
  planHash: string;
}
export interface Approval extends LedgerRecord, ApprovalInput {
  supplierId: string;
  amount: number;
  approverIdentity: string;
  permitId: string;
  status: 'Approved';
}
export interface Payload {
  permitId: string;
  planHash: string;
  supplierId: string;
  amount: number;
  action: 'CREATE_ORDER';
}
export interface Permit extends LedgerRecord, Payload {
  approvalId: string;
  grantId: string;
  agentIdentity: string;
  executionId: string;
  status: 'Active' | 'Consumed' | 'Revoked';
}
export interface Execution extends LedgerRecord {
  executionId: string;
  orderId: string;
  requestId: string;
  callerIdentity: string;
  payloadHash: string;
  permitId: string;
  grantId: string;
  approvalId: string;
  planHash: string;
  consumeTxId: string;
}
export interface Order extends LedgerRecord {
  orderId: string;
  executionId: string;
  permitId: string;
  supplierId: string;
  planSnapshot: PlanSnapshot;
  planHash: string;
  amount: number;
  supplierConfirmation: null | { confirmationId: string; supplierIdentity: string; confirmTxId: string };
  status: 'PendingSupplier' | 'Confirmed';
}
export interface EvidenceInput {
  evidenceId: string;
  orderId: string;
  kind: 'QUOTE_SNAPSHOT' | 'AGENT_TRACE' | 'EXECUTION_LOG';
  sha256: string;
}
export interface Evidence extends LedgerRecord, EvidenceInput {
  registrantIdentity: string;
}
export interface Records { Grant: Grant; Approval: Approval; Permit: Permit; Execution: Execution; Order: Order }
export type RecordType = keyof Records;
export interface AuthorizationAPI {
  CreateGrant: [GrantInput, Grant];
  RevokeGrant: [{ grantId: string }, Grant];
  ApprovePlan: [ApprovalInput, Approval];
  IssuePermit: [{ approvalId: string }, Permit];
  RevokePermit: [{ permitId: string }, Permit];
  QueryGrant: [{ grantId: string }, Grant];
  QueryApproval: [{ approvalId: string }, Approval];
  QueryPermit: [{ permitId: string }, Permit];
  RegisterEvidence: [EvidenceInput, Evidence];
  QueryEvidence: [{ evidenceId: string }, Evidence];
  ListEvidence: [{ orderId: string }, { items: Evidence[] }];
  ListRecords: [{ type: RecordType; limit: number; bookmark?: string }, { items: Records[RecordType][]; bookmark: string }];
  QueryHistory: [{ type: RecordType; id: string }, { items: { txId: string; isDelete: boolean; value: Records[RecordType] | null }[] }];
}

export class ContractError extends Error {
  constructor(public code: string, reason: string) {
    super('CP_ERROR:' + code + ':' + reason);
  }
}
export function check(ok: unknown, code: string, reason: string): asserts ok {
  if (!ok) throw new ContractError(code, reason);
}
export function valid(ok: unknown, field: string): asserts ok {
  check(ok, 'INVALID_ARGUMENT', field);
}
export function fields(input: unknown, required: readonly string[], optional: string[] = []):
    asserts input is Record<string, unknown> {
  valid(input && typeof input === 'object' && !Array.isArray(input), 'object required');
  valid(required.every(k => Object.hasOwn(input, k)) &&
    Object.keys(input).every(k => required.includes(k) || optional.includes(k)), 'unexpected or missing fields');
}
export function id(x: unknown): asserts x is string {
  valid(typeof x === 'string' && /^[A-Za-z0-9_-]{1,96}$/.test(x), 'business ID');
}
export function digest(x: unknown): asserts x is string {
  valid(typeof x === 'string' && /^[a-f0-9]{64}$/.test(x), 'SHA-256');
}
export function integer(x: unknown, min = 1): asserts x is number {
  valid(typeof x === 'number' && Number.isSafeInteger(x) && x >= min, 'integer out of range');
}

const snapshotFields = ['schemaVersion', 'taskId', 'grantId', 'quoteId', 'quoteVersion', 'supplierId',
  'productId', 'quantity', 'unitPrice', 'amount', 'deliveryDays', 'warrantyMonths'] as const;
export function snapshot(x: unknown): PlanSnapshot {
  fields(x, snapshotFields);
  valid(x.schemaVersion === 1, 'schemaVersion');
  for (const field of ['taskId', 'grantId', 'quoteId', 'quoteVersion', 'supplierId', 'productId']) id(x[field]);
  valid((x.quoteVersion as string).length <= 64, 'quoteVersion');
  integer(x.quantity);
  integer(x.unitPrice);
  integer(x.amount);
  integer(x.deliveryDays, 0);
  integer(x.warrantyMonths, 0);
  valid(x.quantity <= Math.floor(Number.MAX_SAFE_INTEGER / x.unitPrice) &&
    x.quantity * x.unitPrice === x.amount, 'amount');
  return Object.fromEntries(snapshotFields.map(k => [k, x[k]])) as unknown as PlanSnapshot;
}

export const sha256Bytes = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const hash = (...values: (string | number)[]) => sha256Bytes(JSON.stringify(values));
export function planHash(input: PlanSnapshot): string {
  const s = snapshot(input);
  return hash('CP_PLAN_V1', ...snapshotFields.map(k => s[k]));
}
export function payloadHash(p: Payload): string {
  id(p.permitId);
  digest(p.planHash);
  id(p.supplierId);
  integer(p.amount);
  valid(p.action === 'CREATE_ORDER', 'action');
  return hash('CP_CONSUME_V1', p.permitId, p.planHash, p.supplierId, p.amount, p.action);
}
export function permitId(approval: string) {
  id(approval);
  return 'p_' + hash('CP_PERMIT_V1', approval);
}
export function executionId(identity: string, request: string) {
  valid(typeof identity === 'string' && identity.length > 0, 'canonicalIdentity');
  id(request);
  return 'e_' + hash('CP_EXEC_V1', identity, request);
}
export function orderId(execution: string) {
  id(execution);
  return 'o_' + hash('CP_ORDER_V1', execution);
}
export function confirmationId(order: string) {
  id(order);
  return 'c_' + sha256Bytes(order);
}

interface CompositeKeyStub { createCompositeKey(type: string, attributes: string[]): string }
export function keys(stub: CompositeKeyStub) {
  const key = (type: string, ...parts: string[]) => stub.createCompositeKey(type, parts);
  return {
    grant: (g: string) => key('grant', g),
    approval: (a: string) => key('approval', a),
    permit: (p: string) => key('permit', p),
    execution: (e: string) => key('execution', e),
    order: (o: string) => key('order', o),
    request: (identity: string, request: string) => key('request', identity, request),
    evidence: (e: string) => key('evidence', e),
    orderEvidence: (o: string, e: string) => key('orderEvidence', o, e),
  };
}
