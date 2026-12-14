import { createHash } from 'node:crypto';
import { Fault, type Quote, type Snapshot, type Task } from './contracts.js';

const sha256 = (values: unknown[]) => createHash('sha256').update(JSON.stringify(values), 'utf8').digest('hex');
const compareAscii = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export const reference = ({ quoteId, quoteVersion }: Quote) => ({ quoteId, quoteVersion });

export function quoteFacts(quote: Quote) {
  const { quoteId, quoteVersion, supplierId, productId, quantity, unitPrice, amount, deliveryDays, warrantyMonths } = quote;
  return { quoteId, quoteVersion, supplierId, productId, quantity, unitPrice, amount, deliveryDays, warrantyMonths };
}

export function selectQuote(task: Task, quotes: Quote[]) {
  const constraints = [
    ['productId', (quote: Quote) => quote.productId === task.productId],
    ['quantity', (quote: Quote) => quote.quantity === task.quantity],
    ['budgetLimit', (quote: Quote) => quote.amount <= task.budgetLimit],
    ['maxDeliveryDays', (quote: Quote) => quote.deliveryDays <= task.maxDeliveryDays],
    ['minWarrantyMonths', (quote: Quote) => quote.warrantyMonths >= task.minWarrantyMonths],
  ] as const;
  const unmet = new Set<string>();
  const eligible = quotes.filter((quote) => {
    const unmetForQuote = constraints.filter(([, passes]) => !passes(quote));
    for (const [key] of unmetForQuote) unmet.add(key);
    return unmetForQuote.length === 0;
  });
  eligible.sort((a, b) => a.deliveryDays - b.deliveryDays || a.amount - b.amount ||
    compareAscii(a.quoteId, b.quoteId) || compareAscii(a.quoteVersion, b.quoteVersion));
  return { selected: eligible[0], unmet: constraints.map(([key]) => key).filter((key) => unmet.has(key)) };
}

export function quoteReferences(quotes: Quote[]) {
  const refs = quotes.map(reference);
  if (new Set(refs.map(({ quoteId, quoteVersion }) => JSON.stringify([quoteId, quoteVersion]))).size !== refs.length) {
    throw new Fault('DEPENDENCY_UNAVAILABLE', '供应商返回重复的报价版本');
  }
  return refs;
}

export const quoteSnapshot = (task: Task, quote: Quote): Snapshot => ({
  schemaVersion: 1, taskId: task.taskId, grantId: task.grantId, ...quoteFacts(quote),
});

// The shared helper has not landed on main yet. Use the compatibility order from contract B2.4.
export function planDigest(s: Snapshot) {
  return sha256([
    'CP_PLAN_V1', s.schemaVersion, s.taskId, s.grantId, s.quoteId, s.quoteVersion, s.supplierId,
    s.productId, s.quantity, s.unitPrice, s.amount, s.deliveryDays, s.warrantyMonths,
  ]);
}

export const planIdFor = (runId: string, taskId: string) => `plan_${sha256(['agent-plan', runId, taskId])}`;
export const requestIdFor = (runId: string, taskId: string) => `request_${sha256(['agent-execution', runId, taskId])}`;
