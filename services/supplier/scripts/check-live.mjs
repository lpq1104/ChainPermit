// Explicitly opt in with one new order on an isolated local development channel.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hash } from '../dist/src/contracts.js';
import { connectOrgS } from '../dist/src/fabric.js';
import { orgSettings } from '../dist/src/profile.js';
import { Receipts } from '../dist/src/receipts.js';
import { supplier } from '../dist/src/server.js';
import { SupplierService } from '../dist/src/service.js';

const [flag, orderId] = process.argv.slice(2);
if (flag !== '--confirm-test-order' || !/^o_[a-f0-9]{64}$/.test(orderId ?? ''))
  throw Error('Requires --confirm-test-order <fresh test order ID>');
const settings = orgSettings(process.env);
if (
  settings.SERVICE_MODE !== 'real' ||
  !/^(127\.0\.0\.1|localhost):\d+$/.test(settings.ORGS_PEER_ENDPOINT ?? '') ||
  settings.CHANNEL_NAME !== 'chainpermit' ||
  settings.CHAINCODE_NAME !== 'chainpermit'
)
  throw Error('Requires an isolated local chainpermit development network in real mode');

const tmp = mkdtempSync(join(tmpdir(), 'supplier05-'));
const dbPath = join(tmp, 'receipts.sqlite');
const route = '/api/v1/orders/' + orderId;
const evidenceId = 'ev_' + randomUUID();
const content = Buffer.from(JSON.stringify({ orderId, event: 'supplier test receipt' }));
const upload = { evidenceId, kind: 'EXECUTION_LOG', contentBase64: content.toString('base64') };
let confirmTx, evidenceTx;

function count() {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare('SELECT count(*) AS n FROM supplier_business WHERE order_id=?').get(orderId)
      .n;
  } finally {
    db.close();
  }
}

async function run(restart) {
  const peer = connectOrgS(settings);
  const db = new Receipts(dbPath);
  const token = randomUUID(),
    agent = randomUUID();
  const server = supplier(
    db,
    {
      SERVICE_MODE: 'real',
      SUPPLIER_TOKEN: token,
      AGENT_TOKEN: agent,
      SUPERVISOR_TOKEN: randomUUID(),
    },
    peer,
  );
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    async function request(path, body, expected = 200, auth = token) {
      const reply = await fetch(origin + path, {
        headers: {
          ...(auth ? { Authorization: 'Bearer ' + auth } : {}),
          'Content-Type': 'application/json',
        },
        method: body ? 'POST' : 'GET',
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(45000),
      });
      const result = await reply.json();
      assert.equal(result.meta.mode, 'real');
      if (reply.status === 202) {
        console.error(
          'Unresolved write, keep the operation ID and check status before any retry.',
          result.recovery?.operationId,
          result.transaction?.txId,
        );
      }
      assert.equal(
        reply.status,
        expected,
        path + ' returned ' + reply.status + ' ' + (result.error?.code ?? ''),
      );
      return result;
    }
    const health = await request('/health', undefined, 200, null);
    assert.equal(health.data.dependencies.orgS.status, 'UP');
    assert.equal(health.data.dependencies.sqlite.status, 'UP');
    assert.equal((await request('/api/v1/products')).data.items[0].productId, 'keyboard');
    const quotes = (await request('/api/v1/quotes?productId=keyboard&quantity=10')).data.items;
    assert.equal(quotes.length, 4);
    for (const quote of quotes) {
      const expected = (
        await request(
          '/api/v1/quotes/' +
            encodeURIComponent(quote.quoteId) +
            '?version=' +
            encodeURIComponent(quote.quoteVersion),
        )
      ).data;
      assert.deepEqual(expected, quote);
    }
    assert.equal((await request(route, undefined, 401, null)).error.code, 'UNAUTHENTICATED');
    assert.equal((await request(route + '/confirm', {}, 403, agent)).error.code, 'FORBIDDEN');
    const { order, verification } = (await request(route)).data;
    assert.equal(verification.sourceOrg, 'OrgS');
    assert.equal(order.status, restart ? 'Confirmed' : 'PendingSupplier');
    if (!restart) {
      assert.equal(
        (await request(route + '/confirm', { orderId }, 400)).error.code,
        'INVALID_ARGUMENT',
      );
      assert.equal(count(), 0);
      const result = await request(route + '/confirm', {});
      assert.equal(result.transaction.status, 'VALID');
      confirmTx = result.transaction.txId;
      assert.equal(result.data.supplierConfirmation.confirmTxId, confirmTx);
      const op = (await request('/api/v1/operations/' + result.operationId)).data;
      assert.equal(op.status, 'VALID');
      assert.equal(op.txId, confirmTx);
      const saved = await request(route + '/evidence', upload);
      assert.equal(saved.transaction.status, 'VALID');
      evidenceTx = saved.transaction.txId;
      assert.equal(saved.data.sha256, hash(content));
      console.log(
        JSON.stringify({
          orderId,
          operationId: result.operationId,
          confirmTx,
          evidenceId,
          evidenceTx,
        }),
      );
    } else {
      assert.equal(order.supplierConfirmation.confirmTxId, confirmTx);
      assert.equal((await new SupplierService(db, peer).recover()).deferred, 0);
    }
    assert.equal(count(), 1);
    for (const repeat of await Promise.all(
      Array.from({ length: 8 }, () => request(route + '/confirm', {})),
    )) {
      assert.equal(repeat.replayed, true);
      assert.equal(repeat.originalTxId, confirmTx);
    }
    assert.equal(count(), 1);
    const duplicate = await request(route + '/evidence', upload);
    assert.equal(duplicate.replayed, true);
    assert.equal(duplicate.originalTxId, evidenceTx);
    const conflict = await request(route + '/evidence', { ...upload, contentBase64: 'WA==' }, 409);
    assert.equal(conflict.error.code, 'IDEMPOTENCY_CONFLICT');
    const read = (await request('/api/v1/evidence/' + evidenceId + '/content')).data;
    assert.equal(read.contentBase64, upload.contentBase64);
    assert.equal(read.sha256, hash(content));
    console.log(
      restart ? 'PASS reopened' : 'PASS initial',
      '8 replays, 1 receipt, evidence verified',
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    peer.close();
    db.close();
  }
}

try {
  await run(false);
  await run(true);
  rmSync(tmp, { recursive: true });
} catch (error) {
  console.error('Isolated test database retained:', dbPath);
  throw error;
}
