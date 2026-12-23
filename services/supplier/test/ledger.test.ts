import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  Fault,
  hash,
  hashFields,
  verifyOrder,
  type OrgS,
  type Order,
  type Outcome,
  type Lookup,
  type Write,
} from '../src/contracts.js';
import { confirmationId, Receipts } from '../src/receipts.js';
import { supplier } from '../src/server.js';
import { SupplierService, decodeUpload } from '../src/service.js';

// Contract vectors only. The test peer is injected in-process; main.ts cannot enable it.
const fx = JSON.parse(readFileSync('../../shared/fixtures/procurement-v1.json', 'utf8'));
const approvalId = fx.ids.approvalId,
  requestId = fx.ids.requestId;
const callerIdentity = 'x509::CN=orgp-agent-01::CN=orgp-ca';
const permitId = 'p_' + hashFields('CP_PERMIT_V1', approvalId);
const executionId = 'e_' + hashFields('CP_EXEC_V1', callerIdentity, requestId);
const orderId = 'o_' + hashFields('CP_ORDER_V1', executionId);
const planHash = fx.expected.planHash;
const { grantId, supplierId, amount } = fx.planSnapshot;
const base = {
  schemaVersion: 1 as const,
  orderId,
  permitId,
  executionId,
  planHash,
  createTxId: 'test-consume',
};
const sampleFile = { evidenceId: 'proof1', kind: 'EXECUTION_LOG', contentBase64: 'e30=' };
test('managed orders require a matching stored quote, including after edit and deletion', async () => {
  const db = new Receipts(':memory:');
  try {
    const svc = new SupplierService(db, new TestPeer(), true);
    await assert.rejects(svc.order(orderId), Fault);
    db.addQuote(fx.planSnapshot);
    await svc.order(orderId);
    const next = { ...fx.planSnapshot, quoteId: 'replacement', deliveryDays: 20 };
    assert.ok(db.withdraw(fx.planSnapshot.quoteId, next));
    assert.deepEqual(db.catalog(), [next]);
    assert.equal(db.withdraw(fx.planSnapshot.quoteId), false);
    assert.ok(db.withdraw(next.quoteId));
    assert.deepEqual(db.catalog(), []);
    await svc.order(orderId);
  } finally {
    db.close();
  }
});
class TestPeer implements OrgS {
  identity = 'x509::CN=orgs-supplier-01::CN=orgs-ca';
  peerAlias = 'unit-orgs';
  order: Order = {
    ...base,
    planSnapshot: structuredClone(fx.planSnapshot),
    amount,
    supplierId,
    status: 'PendingSupplier',
    supplierConfirmation: null,
  };
  execution = {
    ...base,
    grantId,
    approvalId,
    requestId,
    callerIdentity,
    consumeTxId: base.createTxId,
    payloadHash: hashFields('CP_CONSUME_V1', permitId, planHash, supplierId, amount, 'CREATE_ORDER'),
  };
  approval = {
    schemaVersion: 1,
    approvalId,
    grantId,
    planSnapshot: structuredClone(fx.planSnapshot),
    planHash,
    supplierId,
    amount,
    approverIdentity: 'test-supervisor',
    permitId,
    status: 'Approved',
    createTxId: 'test-approved',
    lastTxId: 'test-issued',
  };
  proofs = new Map<string, object>();
  disposition: Outcome = { status: 'VALID', validationCode: 'VALID' };
  submissions = 0;
  failPrepare = false;
  uncertainSubmit = false;
  failQuery = false;
  onSubmit?: () => void;
  async evaluate(method: Lookup, args: Record<string, string>): Promise<unknown> {
    if (this.failQuery) throw new Fault('DEPENDENCY_UNAVAILABLE');
    switch (method) {
      case 'QueryOrder':
        if (args.orderId !== orderId) throw new Fault('NOT_FOUND');
        return structuredClone(this.order);
      case 'QueryExecutionById':
        assert.equal(args.executionId, executionId);
        return { execution: this.execution, order: this.order };
      case 'QueryApproval':
        assert.equal(args.approvalId, approvalId);
        return this.approval;
      case 'ListRecords':
        return args.bookmark ? { items: [this.order], bookmark: '' } : { items: [], bookmark: 'next' };
      case 'QueryEvidence': {
        const f = this.proofs.get(args.evidenceId!);
        if (!f) throw new Fault('NOT_FOUND');
        return f;
      }
    }
  }
  async prepare(method: Write, payload: Record<string, string>) {
    if (this.failPrepare) throw new Fault('DEPENDENCY_UNAVAILABLE');
    const txId = 'test-' + randomUUID();
    return {
      txId,
      submit: async () => {
        this.submissions++;
        this.onSubmit?.();
        if (this.disposition.status !== 'INVALID') {
          if (method === 'ConfirmOrder') {
            assert.deepEqual(payload, { orderId, confirmationId: confirmationId(orderId) });
            this.confirmOnPeer(txId);
          } else {
            assert.deepEqual(Object.keys(payload).sort(), ['evidenceId', 'kind', 'orderId', 'sha256']);
            this.proofs.set(payload.evidenceId!, {
              ...payload,
              schemaVersion: 1,
              registrantIdentity: this.identity,
              createTxId: txId,
            });
          }
        }
        if (this.uncertainSubmit) throw new Error('lost response');
      },
    };
  }
  confirmOnPeer(txId: string) {
    this.order = {
      ...this.order,
      status: 'Confirmed',
      lastTxId: txId,
      supplierConfirmation: {
        confirmationId: confirmationId(orderId),
        supplierIdentity: this.identity,
        confirmTxId: txId,
      },
    };
  }
  async status(_tx: string) {
    return this.disposition;
  }
  async health() {
    return !this.failQuery;
  }
  close() {}
}

test('5号 checks B5.1 deterministic IDs, plan and consume digest against C6', async () => {
  const p = new TestPeer();
  assert.equal(orderId, 'o_fd35f3ef7f13bb909d1afea05593cb6e0d0a4c5ec9d99bece2f754b505bb7cb4');
  assert.equal(
    confirmationId(orderId),
    'c_48ba1150ee4f9479a2487f98e63f584a5cd792c5e0a566efa46cf4cc29249683',
  );
  assert.equal(
    p.execution.payloadHash,
    '82a0b5c2f53757360229f1b1ea328ad10673cbb098821d11d0ba112b6394d053',
  );
  assert.deepEqual(await verifyOrder(p, orderId), p.order);
});

test('5号 inconsistent snapshots, execution or supplier never trigger confirmation', async () => {
  for (const modify of [
    (p: TestPeer) => {
      p.order.supplierId = 'other';
    },
    (p: TestPeer) => {
      p.order.planSnapshot.quantity = 12;
    },
    (p: TestPeer) => {
      p.approval.planSnapshot.amount = 1;
    },
    (p: TestPeer) => {
      p.execution.grantId = 'other';
    },
    (p: TestPeer) => {
      p.execution.payloadHash = '0'.repeat(64);
    },
    (p: TestPeer) => {
      p.execution.callerIdentity = 'other';
    },
    (p: TestPeer) => {
      p.confirmOnPeer('test');
      p.identity = 'different';
    },
  ]) {
    const p = new TestPeer(),
      db = new Receipts(':memory:');
    modify(p);
    try {
      await assert.rejects(new SupplierService(db, p).confirm(orderId), Fault);
      assert.equal(p.submissions, 0);
      assert.equal(db.count(), 0);
    } finally {
      db.close();
    }
  }
});

test('5号 concurrent attempts share one submission and replay only the recorded order', async (t) => {
  const p = new TestPeer(),
    db = new Receipts(':memory:'),
    service = new SupplierService(db, p);
  t.after(() => db.close());
  const results = await Promise.all(Array.from({ length: 8 }, () => service.confirm(orderId)));
  assert.equal(results.filter((x) => x.status === 200).length, 1);
  assert.equal(p.submissions, 1);
  assert.equal(db.count(), 1);
  const replay = await service.confirm(orderId);
  assert.equal((replay.body as any).replayed, true);
  assert.equal(p.submissions, 1);
});

test('5号 INVALID does not accept; a subsequent explicit retry rechecks order', async (t) => {
  const p = new TestPeer(),
    db = new Receipts(':memory:'),
    service = new SupplierService(db, p);
  t.after(() => db.close());
  p.disposition = { status: 'INVALID', validationCode: 'MVCC_READ_CONFLICT' };
  const first = await service.confirm(orderId);
  assert.equal(first.status, 409);
  assert.equal(db.count(), 0);
  const op = (first.body as any).operationId;
  p.disposition = { status: 'VALID', validationCode: 'VALID' };
  assert.equal((await service.confirm(orderId)).status, 200);
  assert.equal((await service.operation(op)).body.data.status, 'INVALID');
  assert.equal(p.submissions, 2);
  assert.equal(db.count(), 1);
});

test('5号 UNKNOWN and lost submit reply survive restart without resubmission', async () => {
  for (const lost of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), 'cp05-')),
      path = join(dir, 'supplier.sqlite');
    let db = new Receipts(path);
    try {
      const p = new TestPeer();
      p.uncertainSubmit = lost;
      p.disposition = { status: 'UNKNOWN' };
      const service = new SupplierService(db, p);
      const result = await service.confirm(orderId);
      assert.equal(result.status, 202);
      assert.equal(db.count(), 0);
      const op = (result.body as any).recovery.operationId;
      assert.equal(((await service.confirm(orderId)).body as any).recovery.operationId, op);
      assert.equal((await service.operation(op)).body.data.status, 'UNKNOWN');
      assert.equal(db.count(), 0);
      assert.equal(p.submissions, 1);
      db.close();
      db = new Receipts(path);
      const restored = new SupplierService(db, p);
      const identity = p.identity;
      p.identity = 'other';
      await assert.rejects(restored.operation(op), { code: 'NOT_FOUND' });
      p.identity = identity;
      p.disposition = { status: 'VALID', validationCode: 'VALID' };
      assert.deepEqual(await restored.recover(), { deferred: 0 });
      assert.equal((await restored.operation(op)).body.data.status, 'VALID');
      assert.equal(db.count(), 1);
      assert.equal(p.submissions, 1);
    } finally {
      db.close();
      rmSync(dir, { recursive: true });
    }
  }
});

test('5号 order reload after 202 reconciles exactly once without polling or resubmitting', async (t) => {
  const peer = new TestPeer();
  const db = new Receipts(':memory:');
  const service = new SupplierService(db, peer);
  t.after(() => db.close());
  peer.disposition = { status: 'UNKNOWN' };
  const result = await service.confirm(orderId);
  assert.equal(result.status, 202);
  const pending = db.active(peer.identity, 'Order', orderId)!;
  assert.equal(pending.status, 'UNKNOWN');
  assert.equal(db.count(), 0);

  peer.disposition = { status: 'VALID', validationCode: 'VALID' };
  const replies = await Promise.all(Array.from({ length: 4 }, () => service.order(orderId)));
  for (const reply of replies) assert.equal(reply.body.data.order.status, 'Confirmed');
  assert.equal(db.operation(peer.identity, pending.operationId)?.status, 'VALID');
  assert.equal(db.count(), 1);
  assert.equal((await service.confirm(orderId)).status, 200);
  assert.equal(peer.submissions, 1);
});

test('5号 order reload retains a pending operation when commit proof is unavailable', async (t) => {
  const peer = new TestPeer();
  const db = new Receipts(':memory:');
  const service = new SupplierService(db, peer);
  t.after(() => db.close());
  peer.disposition = { status: 'UNKNOWN' };
  await service.confirm(orderId);
  const pending = db.active(peer.identity, 'Order', orderId)!;
  await assert.rejects(service.order(orderId), { code: 'DEPENDENCY_UNAVAILABLE' });
  assert.equal(db.count(), 0);
  assert.equal(db.operation(peer.identity, pending.operationId)?.status, 'UNKNOWN');
  peer.disposition = { status: 'VALID', validationCode: 'VALID' };
  peer.failQuery = true;
  await assert.rejects(service.order(orderId), { code: 'DEPENDENCY_UNAVAILABLE' });
  assert.equal(db.count(), 0);
  peer.failQuery = false;
  await service.order(orderId);
  assert.equal(db.count(), 1);
  assert.equal(peer.submissions, 1);
});

test('5号 order reload binds the receipt to the confirmed winner, preserving the losing operation', async (t) => {
  const peer = new TestPeer();
  const db = new Receipts(':memory:');
  const service = new SupplierService(db, peer);
  t.after(() => db.close());
  peer.disposition = { status: 'UNKNOWN' };
  await service.confirm(orderId);
  const pending = db.active(peer.identity, 'Order', orderId)!;
  peer.confirmOnPeer('test-winner');
  peer.status = async (id): Promise<Outcome> =>
    id === pending.txId
      ? { status: 'INVALID', validationCode: 'MVCC_READ_CONFLICT' }
      : { status: 'VALID', validationCode: 'VALID' };
  await service.order(orderId);
  assert.equal(db.operation(peer.identity, pending.operationId)?.status, 'INVALID');
  assert.equal(db.count(), 1);
  assert.equal((await service.confirm(orderId)).status, 200);
  assert.equal(peer.submissions, 1);
});

test('5号 after a race a missing winning proof is retried on the next order reload', async (t) => {
  const peer = new TestPeer();
  const db = new Receipts(':memory:');
  const service = new SupplierService(db, peer);
  t.after(() => db.close());
  peer.disposition = { status: 'UNKNOWN' };
  await service.confirm(orderId);
  const pending = db.active(peer.identity, 'Order', orderId)!;
  peer.confirmOnPeer('test-winner');
  peer.status = async (id): Promise<Outcome> =>
    id === pending.txId
      ? { status: 'INVALID', validationCode: 'MVCC_READ_CONFLICT' }
      : peer.disposition;
  await assert.rejects(service.order(orderId), { code: 'DEPENDENCY_UNAVAILABLE' });
  assert.equal(db.count(), 0);
  peer.disposition = { status: 'VALID', validationCode: 'VALID' };
  await service.order(orderId);
  assert.equal(db.operation(peer.identity, pending.operationId)?.status, 'INVALID');
  assert.equal(db.count(), 1);
  assert.equal(peer.submissions, 1);
});

test('5号 reading a confirmed order without a local submission stays read-only', async (t) => {
  const peer = new TestPeer();
  const db = new Receipts(':memory:');
  const service = new SupplierService(db, peer);
  t.after(() => db.close());
  peer.confirmOnPeer('test-external');
  assert.equal((await service.order(orderId)).body.data.order.status, 'Confirmed');
  assert.equal(db.count(), 0);
  assert.equal(peer.submissions, 0);
});

test('5号 scans later pages, recovers missing local receipt and skips duplicates', async (t) => {
  const p = new TestPeer(),
    db = new Receipts(':memory:'),
    service = new SupplierService(db, p);
  t.after(() => db.close());
  p.confirmOnPeer('test-existing');
  p.disposition = { status: 'UNKNOWN' };
  assert.equal((await service.recover()).deferred, 1);
  assert.equal(db.count(), 0);
  p.disposition = { status: 'VALID', validationCode: 'VALID' };
  await service.recover();
  await service.recover();
  assert.equal(db.count(), 1);
  assert.equal(p.submissions, 0);
});

test('5号 file bytes precede submission, survive failure and restart, are checked against OrgS', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp05-')),
    path = join(dir, 'supplier.sqlite');
  let db = new Receipts(path);
  try {
    const p = new TestPeer();
    let svc = new SupplierService(db, p);
    const file = decodeUpload(orderId, sampleFile);
    p.failPrepare = true;
    await assert.rejects(svc.register(file), { code: 'DEPENDENCY_UNAVAILABLE' });
    assert.equal(db.file(p.identity, 'proof1')!.sha256, hash('{}'));
    await assert.rejects(svc.content('proof1'), { code: 'NOT_FOUND' });
    p.failPrepare = false;
    p.onSubmit = () => {
      assert.equal(db.file(p.identity, 'proof1')!.sha256, hash('{}'));
      assert.equal(db.pending(p.identity).length, 1);
    };
    p.disposition = { status: 'UNKNOWN' };
    const result = await svc.register(file);
    assert.equal(result.status, 202);
    const op = (result.body as any).recovery.operationId;
    p.failQuery = true;
    assert.equal(((await svc.register(file)).body as any).recovery.operationId, op);
    await assert.rejects(svc.register(decodeUpload(orderId, { ...sampleFile, kind: 'AGENT_TRACE' })), {
      code: 'IDEMPOTENCY_CONFLICT',
    });
    p.failQuery = false;
    db.close();
    db = new Receipts(path);
    svc = new SupplierService(db, p);
    p.disposition = { status: 'VALID', validationCode: 'VALID' };
    await svc.recover();
    assert.equal((await svc.operation(op)).body.data.status, 'VALID');
    assert.deepEqual((await svc.content('proof1')).body.data, {
      evidenceId: 'proof1',
      contentBase64: 'e30=',
      sha256: hash('{}'),
    });
    for (const change of [{ kind: 'AGENT_TRACE' }, { contentBase64: 'YQ==' }])
      await assert.rejects(svc.register(decodeUpload(orderId, { ...sampleFile, ...change })), {
        code: 'IDEMPOTENCY_CONFLICT',
      });
    assert.equal(((await svc.register(file)).body as any).replayed, true);
    assert.equal(p.submissions, 1);
    p.proofs.set('proof1', { ...p.proofs.get('proof1'), sha256: '0'.repeat(64) });
    await assert.rejects(svc.content('proof1'), { code: 'IDEMPOTENCY_CONFLICT' });
  } finally {
    db.close();
    rmSync(dir, { recursive: true });
  }
});

test('5号 A5 HTTP order, operation and evidence routes with injected test peer', async (t) => {
  const db = new Receipts(':memory:'),
    p = new TestPeer();
  const env = {
    SERVICE_MODE: 'real',
    AGENT_TOKEN: randomUUID(),
    SUPERVISOR_TOKEN: randomUUID(),
    SUPPLIER_TOKEN: randomUUID(),
  };
  const server = supplier(db, env, p).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    db.close();
  });
  const a = server.address();
  if (!a || typeof a === 'string') throw Error();
  const req = async (
    path: string,
    status: number,
    input?: unknown,
    token: string = env.SUPPLIER_TOKEN,
  ) => {
    const r = await fetch('http://127.0.0.1:' + a.port + '/api/v1/' + path, {
      method: input === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: input === undefined ? undefined : JSON.stringify(input),
    });
    assert.equal(r.status, status, path);
    return (await r.json()) as any;
  };
  const path = 'orders/' + orderId;
  await req('orders', 403, undefined, env.AGENT_TOKEN);
  await req('orders', 403, undefined, env.SUPERVISOR_TOKEN);
  const list = (await req('orders', 200)).data;
  assert.equal(list.source.org, 'OrgS');
  assert.deepEqual(list.items.map((item: {orderId:string}) => item.orderId), [orderId]);
  await req(path, 403, undefined, env.AGENT_TOKEN);
  await req(path + '?role=supplier', 400);
  await req(path + '/confirm', 400, { txId: 'client' });
  await req(path + '/evidence', 400, { ...sampleFile, sha256: 'forged' });
  await req(path + '/evidence', 400, { ...sampleFile, contentBase64: '%%%?' });
  await req(path + '/evidence', 413, {
    ...sampleFile,
    contentBase64: Buffer.alloc(5242881).toString('base64'),
  });
  assert.equal((await req(path, 200)).data.verification.sourceOrg, 'OrgS');
  const done = await req(path + '/confirm', 200, {});
  assert.equal((await req('orders', 200)).data.items[0].status, 'Confirmed');
  assert.equal(done.data.status, 'Confirmed');
  assert.equal((await req('operations/' + done.operationId, 200)).data.resourceId, orderId);
  assert.equal((await req(path + '/confirm', 200, {})).replayed, true);
  await req(path + '/evidence', 200, sampleFile);
  assert.equal((await req('evidence/proof1/content', 200)).data.sha256, hash('{}'));
  p.failQuery = true;
  await req(path, 503);
  assert.equal(db.count(), 1);
});

test('5号 real mode without OrgS stays unavailable; no successful writes in mock mode', async () => {
  for (const mode of ['mock', 'real']) {
    const db = new Receipts(':memory:');
    const env = {
      SERVICE_MODE: mode,
      AGENT_TOKEN: randomUUID(),
      SUPPLIER_TOKEN: randomUUID(),
      SUPERVISOR_TOKEN: randomUUID(),
    };
    const s = supplier(db, env).listen(0, '127.0.0.1');
    try {
      await once(s, 'listening');
      const a = s.address();
      if (!a || typeof a === 'string') throw Error();
      const root = 'http://127.0.0.1:' + a.port;
      assert.equal((await fetch(root + '/health')).status, mode === 'mock' ? 200 : 503);
      const response = await fetch(root + '/api/v1/orders/' + orderId + '/confirm', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + env.SUPPLIER_TOKEN },
      });
      assert.equal(response.status, 503);
      const json = (await response.json()) as any;
      assert.equal(json.meta.mode, mode);
      assert.equal(json.transaction, undefined);
      assert.equal(db.count(), 0);
    } finally {
      s.close();
      db.close();
    }
  }
});
test('5号 interrupted local commit is reconciled on a later operation read', async (t) => {
  const p = new TestPeer(),
    db = new Receipts(':memory:'),
    service = new SupplierService(db, p);
  t.after(() => db.close());
  p.onSubmit = () => {
    p.failQuery = true;
  };
  const reply = await service.confirm(orderId);
  assert.equal(reply.status, 202);
  assert.equal(db.count(), 0);
  p.failQuery = false;
  const op = (reply.body as any).recovery.operationId;
  assert.equal((await service.operation(op)).body.data.status, 'VALID');
  assert.equal(db.count(), 1);
  assert.equal(p.submissions, 1);
});

test('5号 public network profile accepts one supplier only and keeps local key path explicit', async () => {
  const { orgSettings } = await import('../src/profile.js');
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'cp05-meta-'));
  try {
    mkdirSync(join(dir, 'connections'));
    mkdirSync(join(dir, 'identities'));
    const supplier = { alias: 'orgs-supplier-01', mspId: 'OrgSMSP' };
    writeFileSync(
      join(dir, 'connections/orgs.json'),
      JSON.stringify({
        schemaVersion: 1,
        channel: 'chainpermit',
        chaincode: 'chainpermit',
        mspId: 'OrgSMSP',
        peerEndpoint: 'localhost:9051',
        peerHostAlias: 'peer0.orgs.example.com',
        identities: { supplier },
      }),
    );
    const identity = {
      ...supplier,
      role: 'supplier',
      supplierId: 'supplier_01',
      canonicalIdentity: 'x509::unit',
    };
    const write = (identities: unknown[]) =>
      writeFileSync(
        join(dir, 'identities/identity-map.json'),
        JSON.stringify({ schemaVersion: 1, channel: 'chainpermit', identities }),
      );
    write([identity]);
    const env = { ORGS_NETWORK_DIR: dir };
    assert.equal(orgSettings(env).ORGS_CANONICAL_IDENTITY, 'x509::unit');
    assert.equal(orgSettings(env).ORGS_KEY_PATH, undefined);
    assert.throws(() => orgSettings({ ...env, CHANNEL_NAME: 'other' }));
    write([identity, identity]);
    assert.throws(() => orgSettings(env));
    write([{ ...identity, supplierId: 'other' }]);
    assert.throws(() => orgSettings(env));
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('5号 AC-01 published HTTP examples match the supplier routes and transaction outcomes', async (t) => {
  const examples = JSON.parse(readFileSync('examples/http.json', 'utf8'));
  assert.equal(examples.schemaVersion, 1);
  assert.equal(examples.formal, false);
  assert.equal(examples.provenance, 'MOCK_SUPPLIER_HTTP');
  const cases: unknown[] = [];
  const order = '/api/v1/orders/' + orderId;
  const confirm = order + '/confirm';
  const tokens = {
    agent: randomUUID(),
    supervisor: randomUUID(),
    supplier: randomUUID(),
    none: '',
  };
  const aliases = new Map<string, string>();

  // Keep links between POST, poll and replay intact. Only generated IDs and timestamps vary.
  function stable(key: string, value: unknown) {
    if (typeof value !== 'string') return value;
    if (['checkedAt', 'createdAt', 'updatedAt'].includes(key)) {
      assert.equal(new Date(value).toISOString(), value);
      return '2026-12-17T00:00:00.000Z';
    }
    if (/^(op_|test-)[a-f0-9-]{36}$/.test(value) && !aliases.has(value)) {
      const prefix = value.startsWith('op_') ? 'op_example_' : 'example_tx_';
      aliases.set(value, prefix + (aliases.size + 1));
    }
    return aliases.get(value) ?? value;
  }

  async function session(group: string, peer?: TestPeer) {
    const db = new Receipts(':memory:');
    const env = {
      SERVICE_MODE: peer ? 'real' : 'mock',
      SUPPLIER_TOKEN: tokens.supplier,
      AGENT_TOKEN: tokens.agent,
      SUPERVISOR_TOKEN: tokens.supervisor,
    };
    const server = supplier(db, env, peer).listen(0, '127.0.0.1');
    t.after(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    });
    await once(server, 'listening');
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const base = 'http://127.0.0.1:' + addr.port;
    async function send(
      name: string,
      status: number,
      role: keyof typeof tokens,
      path: string,
      body?: object,
    ) {
      const method = body === undefined ? 'GET' : 'POST';
      const res = await fetch(base + path, {
        method,
        headers: {
          ...(tokens[role] && { Authorization: 'Bearer ' + tokens[role] }),
          ...(body && { 'Content-Type': 'application/json' }),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(res.status, status, name);
      const reply = (await res.json()) as {
        meta: { mode: string };
        operationId?: string;
        recovery?: { operationId: string };
      };
      assert.deepEqual(reply.meta, { mode: env.SERVICE_MODE });
      const requestPath = path.replace(/op_[a-f0-9-]{36}/g, (id) => {
        const alias = aliases.get(id);
        assert.ok(alias);
        return alias;
      });
      // TestPeer exercises the real-mode handler without a network. Mark all published data mock.
      const response = { status, body: { ...reply, meta: { mode: 'mock' } } };
      const request = { role, method, path: requestPath, body };
      cases.push(JSON.parse(JSON.stringify({ group, name, request, response }, stable)));
      return reply;
    }
    return { send, db };
  }

  const { send } = await session('mock');
  await send('health', 200, 'none', '/health');
  await send('success', 200, 'supervisor', '/api/v1/products');
  await send('quotes', 200, 'agent', '/api/v1/quotes?productId=keyboard&quantity=10');
  await send('no_quotes', 200, 'agent', '/api/v1/quotes?productId=keyboard&quantity=9');
  await send('quote_version', 200, 'agent', '/api/v1/quotes/quote_C?version=v1');
  await send('unknown_version', 404, 'agent', '/api/v1/quotes/quote_C?version=v2');
  await send('invalid_fields', 400, 'agent', '/api/v1/quotes?productId=keyboard');
  await send('unauthenticated', 401, 'none', confirm, {});
  await send('forbidden', 403, 'agent', confirm, {});
  await send('dependency_unavailable', 503, 'supplier', confirm, {});

  const p = new TestPeer();
  const valid = await session('valid', p);
  await valid.send('read_order', 200, 'supplier', order);
  await valid.send('invalid_confirmation', 400, 'supplier', confirm, { txId: 'client' });
  const done = await valid.send('commit_valid', 200, 'supplier', confirm, {});
  assert.ok(done.operationId);
  const op = '/api/v1/operations/' + done.operationId;
  await valid.send('operation_valid', 200, 'supplier', op);
  await valid.send('operation_forbidden', 403, 'supervisor', op);
  await valid.send('replay', 200, 'supplier', confirm, {});
  assert.equal(p.submissions, 1);
  assert.equal(valid.db.count(), 1);
  await valid.send('bad_base64', 400, 'supplier', order + '/evidence', {
    ...sampleFile,
    contentBase64: '%%%',
  });
  await valid.send('register_evidence', 200, 'supplier', order + '/evidence', sampleFile);
  await valid.send('conflict', 409, 'supplier', order + '/evidence', {
    ...sampleFile,
    contentBase64: 'WA==',
  });
  await valid.send('read_original', 200, 'supplier', '/api/v1/evidence/proof1/content');
  assert.equal(p.submissions, 2);

  const rejected = new TestPeer();
  rejected.disposition = { status: 'INVALID', validationCode: 'MVCC_READ_CONFLICT' };
  const invalid = await session('invalid', rejected);
  await invalid.send('commit_invalid', 409, 'supplier', confirm, {});
  assert.equal(invalid.db.count(), 0);

  const delayed = new TestPeer();
  delayed.disposition = { status: 'UNKNOWN' };
  const pending = await session('unknown', delayed);
  const first = await pending.send('commit_unknown', 202, 'supplier', confirm, {});
  assert.ok(first.recovery?.operationId);
  const pendingOp = '/api/v1/operations/' + first.recovery.operationId;
  await pending.send('operation_unknown', 200, 'supplier', pendingOp);
  const repeated = await pending.send('pending_replay', 202, 'supplier', confirm, {});
  assert.equal(repeated.recovery?.operationId, first.recovery.operationId);
  assert.equal(pending.db.count(), 0);
  delayed.disposition = { status: 'VALID', validationCode: 'VALID' };
  await pending.send('operation_recovered', 200, 'supplier', pendingOp);
  assert.equal(delayed.submissions, 1);
  assert.equal(pending.db.count(), 1);
  assert.deepEqual(cases, examples.cases);
});
