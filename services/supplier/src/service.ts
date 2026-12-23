import { z } from 'zod';
import {
  requireThat,
  verifyOrder,
  evidenceSchema,
  hash,
  id,
  kind,
  type OrgS,
  type Order,
} from './contracts.js';
import {
  confirmationId,
  type Receipts,
  type Operation,
  type FileRecord,
  type Resource,
} from './receipts.js';

const upload = z.strictObject({ evidenceId: id, kind, contentBase64: z.string() });
const success = <T>(data: T, extra: object = {}) => ({
  status: 200,
  body: { ok: true, data, ...extra },
});
function pending(op: Operation) {
  return {
    status: 202,
    body: {
      ok: false,
      error: { code: 'COMMIT_TIMEOUT', message: 'Check the original operation.', retryable: true },
      transaction: { txId: op.txId, status: 'UNKNOWN' },
      recovery: { operationId: op.operationId },
    },
  };
}
function invalid(op: Operation) {
  return {
    status: 409,
    body: {
      ok: false,
      error: {
        code: 'COMMIT_INVALID',
        message: 'Review validation code and re-read order.',
        retryable: false,
      },
      operationId: op.operationId,
      transaction: { txId: op.txId, status: 'INVALID', validationCode: op.validationCode },
    },
  };
}
export function decodeUpload(orderId: string, body: unknown): FileRecord {
  const parsed = upload.safeParse(body);
  requireThat(parsed.success, 'INVALID_ARGUMENT');
  const { contentBase64, evidenceId, kind } = parsed.data;
  const content = Buffer.from(contentBase64, 'base64');
  requireThat(content.length <= 5 * 1024 * 1024, 'PAYLOAD_TOO_LARGE');
  requireThat(content.length > 0 && content.toString('base64') === contentBase64, 'INVALID_ARGUMENT');
  return { orderId, evidenceId, kind, sha256: hash(content), content };
}

export class SupplierService {
  constructor(
    private db: Receipts,
    private peer: OrgS,
    private managed = false,
    private supplierId = 'supplier_01',
  ) {}
  private verify(orderId: string) {
    return verifyOrder(this.peer, orderId, this.managed ? id => this.db.historicalQuote(id) : undefined, this.supplierId);
  }
  private get owner() {
    return this.peer.identity;
  }

  async order(orderId: string) {
    const order = await this.verify(orderId);
    // On reload the console reads the order and clears its pending marker on Confirmed.
    // Finish only a confirmation this identity already submitted. Never submit from a read.
    if (order.status === 'Confirmed') {
      const op = this.db.active(this.owner, 'Order', orderId);
      if (op && op.status !== 'VALID') {
        // Prove the winning transaction first. If proof is unavailable, keep the
        // local operation pending so that the next reload can retry reconciliation.
        await this.accept(order);
        if (order.supplierConfirmation?.confirmTxId === op.txId) {
          this.db.update(this.owner, op, 'VALID', 'VALID');
        } else {
          // Another transaction won. Resolve our own transaction independently.
          await this.operation(op.operationId);
        }
      }
    }
    return success({
      order,
      verification: {
        sourceOrg: 'OrgS',
        peerAlias: this.peer.peerAlias,
        checkedAt: new Date().toISOString(),
      },
    });
  }
  private async accept(order: Order) {
    const c = order.supplierConfirmation;
    requireThat(order.status === 'Confirmed' && c, 'INVALID_STATE');
    const result = await this.peer.status(c.confirmTxId);
    requireThat(result.status === 'VALID', 'DEPENDENCY_UNAVAILABLE');
    this.db.accept({
      orderId: order.orderId,
      confirmationId: c.confirmationId,
      txId: c.confirmTxId,
      status: 'VALID',
    });
  }
  private async evidence(file: FileRecord) {
    const e = evidenceSchema.parse(
      await this.peer.evaluate('QueryEvidence', { evidenceId: file.evidenceId }),
    );
    requireThat(e.registrantIdentity === this.owner, 'NOT_FOUND');
    requireThat(
      e.evidenceId === file.evidenceId &&
        e.orderId === file.orderId &&
        e.kind === file.kind &&
        e.sha256 === file.sha256 &&
        hash(file.content) === e.sha256,
      'IDEMPOTENCY_CONFLICT',
    );
    return e;
  }
  async content(evidenceId: string) {
    const file = this.db.file(this.owner, evidenceId);
    requireThat(file, 'NOT_FOUND');
    await this.verify(file.orderId);
    await this.evidence(file);
    return success({
      evidenceId,
      contentBase64: Buffer.from(file.content).toString('base64'),
      sha256: file.sha256,
    });
  }
  // No resubmission on timeout. A committed result is published only after
  // re-reading the business object from the supplier's peer.
  private async refresh(op: Operation) {
    if (op.status === 'INVALID') return { op };
    if (op.status !== 'VALID') {
      const result = await this.peer.status(op.txId).catch(() => ({ status: 'UNKNOWN' }) as const);
      if (result.status === 'UNKNOWN') return { op: this.db.update(this.owner, op, 'UNKNOWN') };
      if (result.status === 'INVALID')
        return { op: this.db.update(this.owner, op, 'INVALID', result.validationCode) };
    }
    try {
      if (op.resourceType === 'Order') {
        const order = await this.verify(op.resourceId);
        const c = order.supplierConfirmation;
        requireThat(order.status === 'Confirmed' && c, 'DEPENDENCY_UNAVAILABLE');
        // A simultaneous confirmation may have won. Bind the receipt to the original transaction.
        if (c.confirmTxId !== op.txId) await this.accept(order);
        else
          this.db.accept({
            orderId: order.orderId,
            confirmationId: c.confirmationId,
            txId: op.txId,
            status: 'VALID',
          });
        return {
          op: this.db.update(this.owner, op, 'VALID', 'VALID'),
          data: order,
          original: c.confirmTxId,
        };
      }
      const file = this.db.file(this.owner, op.resourceId);
      requireThat(file, 'NOT_FOUND');
      const evidence = await this.evidence(file);
      return {
        op: this.db.update(this.owner, op, 'VALID', 'VALID'),
        data: evidence,
        original: evidence.createTxId,
      };
    } catch (error) {
      if (op.status === 'VALID') throw error;
      return { op: this.db.update(this.owner, op, 'UNKNOWN') };
    }
  }
  async operation(operationId: string) {
    const op = this.db.operation(this.owner, operationId);
    requireThat(op, 'NOT_FOUND');
    if (op.status === 'VALID' || op.status === 'INVALID') return success(op);
    return success((await this.refresh(op)).op);
  }
  private async write(type: Resource, resourceId: string, payload: object) {
    const prior = this.db.active(this.owner, type, resourceId);
    let op = prior,
      fresh = false;
    if (!op) {
      const tx = await this.peer.prepare(
        type === 'Order' ? 'ConfirmOrder' : 'RegisterEvidence',
        payload,
      );
      const started = this.db.begin(this.owner, type, resourceId, tx.txId);
      op = started.op;
      fresh = started.created;
      if (fresh) {
        try {
          await tx.submit();
        } catch {
          return pending(this.db.update(this.owner, op, 'UNKNOWN'));
        }
      }
    }
    if (!fresh && op.status !== 'VALID') return pending(op);
    const outcome = await this.refresh(op);
    if (outcome.op.status === 'INVALID') return invalid(outcome.op);
    if (!outcome.data) return pending(op);
    if (!fresh || outcome.original !== op.txId)
      return success(outcome.data, { replayed: true, originalTxId: outcome.original });
    return success(outcome.data, {
      operationId: op.operationId,
      transaction: { txId: op.txId, status: 'VALID', validationCode: 'VALID' },
    });
  }
  async confirm(orderId: string) {
    const active = this.db.active(this.owner, 'Order', orderId);
    if (active && active.status !== 'VALID') return pending(active);
    const order = await this.verify(orderId);
    if (order.status === 'Confirmed') {
      await this.accept(order);
      return success(order, { replayed: true, originalTxId: order.supplierConfirmation!.confirmTxId });
    }
    return this.write('Order', orderId, { orderId, confirmationId: confirmationId(orderId) });
  }
  async register(file: FileRecord) {
    const existing = this.db.file(this.owner, file.evidenceId);
    if (existing) {
      requireThat(
        existing.orderId === file.orderId &&
          existing.kind === file.kind &&
          existing.sha256 === file.sha256 &&
          Buffer.from(existing.content).equals(file.content),
        'IDEMPOTENCY_CONFLICT',
      );
      const op = this.db.active(this.owner, 'Evidence', file.evidenceId);
      if (op && op.status !== 'VALID') return pending(op);
    }
    await this.verify(file.orderId);
    const stored = existing ?? this.db.save(this.owner, file);
    requireThat(stored, 'NOT_FOUND');
    requireThat(
      stored.orderId === file.orderId &&
        stored.kind === file.kind &&
        stored.sha256 === file.sha256 &&
        Buffer.from(stored.content).equals(file.content),
      'IDEMPOTENCY_CONFLICT',
    );
    const { evidenceId, orderId, kind, sha256 } = file;
    return this.write('Evidence', evidenceId, { evidenceId, orderId, kind, sha256 });
  }
  async recover() {
    let deferred = 0;
    for (const operationId of this.db.pending(this.owner)) {
      try {
        const result = await this.operation(operationId);
        if (result.body.data.status === 'UNKNOWN') deferred++;
      } catch {
        deferred++;
      }
    }
    const seen = new Set<string>();
    let bookmark = '';
    do {
      requireThat(!seen.has(bookmark), 'DEPENDENCY_UNAVAILABLE');
      seen.add(bookmark);
      const page = z
        .object({
          items: z.array(z.object({ orderId: id, status: z.string() })),
          bookmark: z.string().max(4096),
        })
        .parse(
          await this.peer.evaluate('ListRecords', {
            type: 'Order',
            limit: 100,
            ...(bookmark ? { bookmark } : {}),
          }),
        );
      for (const item of page.items) {
        if (item.status !== 'Confirmed') continue;
        try {
          await this.accept(await this.verify(item.orderId));
        } catch {
          deferred++;
        }
      }
      bookmark = page.bookmark;
    } while (bookmark);
    return { deferred };
  }
}
