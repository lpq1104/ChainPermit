const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

async function execute({ service, ids, input, consume, valid, events, request, txIds }, caseId) {
  const { api } = service;
  const { orderId } = await consume();
  const path = 'orders/' + orderId;
  const confirmed = valid('confirm', await api('supplier', path + '/confirm', {}));
  assert.equal(confirmed.status, 'Confirmed');
  assert.equal(confirmed.lastTxId, txIds.confirm);
  const files = [
    ['supervisor', 'EXECUTION_LOG', { orderId, txId: txIds.consume }],
    ['supplier', 'QUOTE_SNAPSHOT', input.planSnapshot],
    ['supervisor', 'AGENT_TRACE', { requestId: ids.requestId, executionId: ids.executionId }],
  ];
  request.files = [];
  const verify = (evidenceId, contentBase64, status = 200) =>
    api('auditor', 'audit/verify-evidence', { orderId, evidenceId, contentBase64 }, status);
  const registered = [];
  for (const [role, kind, payload] of files) {
    const evidenceId = ids.taskId + '_' + kind;
    const raw = Buffer.from(JSON.stringify(payload));
    const hash = createHash('sha256').update(raw).digest('hex');
    const file = { evidenceId, kind, contentBase64: raw.toString('base64') };
    request.files.push(file);
    raw[0] ^= 1;
    const changed = raw.toString('base64');
    const upload = (contentBase64, status) => api(role, path + '/evidence', { ...file, contentBase64 }, status);
    if (caseId === 'CP-EVID-002') {
      for (const [bytes, status, code] of [['!', 400, 'INVALID_ARGUMENT'],
        [Buffer.alloc(5 * 1024 * 1024 + 1).toString('base64'), 413, 'PAYLOAD_TOO_LARGE']]) {
        for (const reply of [await upload(bytes, status), await verify(evidenceId, bytes, status)])
          assert.equal(reply.error.code, code);
        events.push({ action: 'reject', role, evidenceId, upload: status, audit: status, code });
      }
    }
    const absent = (await verify(evidenceId, file.contentBase64)).data;
    assert.equal(absent.result, 'MISSING');
    assert.equal(absent.reason, 'EVIDENCE_NOT_REGISTERED');
    events.push({ action: 'unregistered', evidenceId, reason: absent.reason });
    const stored = valid(kind, await upload(file.contentBase64, 200));
    assert.equal(stored.createTxId, txIds[kind]);
    assert.equal(stored.sha256, hash);
    registered.push(evidenceId);
    if (caseId === 'CP-EVID-002') {
      assert.deepEqual((await upload(file.contentBase64, 200)).data, stored);
      const conflict = await upload(changed, 409);
      assert.equal(conflict.error.code, 'IDEMPOTENCY_CONFLICT');
      events.push({ action: 'conflict', role, evidenceId, http: conflict.http, code: conflict.error.code });
    }
    const download = await api(role, 'evidence/' + evidenceId + '/content');
    assert.equal(download.data.contentBase64, file.contentBase64);
    for (const [content, expected] of [[undefined, 'MISSING'], [file.contentBase64, 'MATCH'], [changed, 'MISMATCH']]) {
      let data;
      for (let i = 0; i < 12; i++) {
        data = (await verify(evidenceId, content)).data;
        if (data.reason !== 'EVIDENCE_NOT_REGISTERED') break;
        await delay(250);
      }
      assert.equal(data.result, expected);
      assert.equal(data.expectedHash, hash);
      if (expected === 'MISSING') assert.equal(data.reason, 'CONTENT_NOT_PROVIDED');
      events.push({ action: 'verify', role, evidenceId, result: data.result, reason: data.reason, expectedHash: data.expectedHash });
    }
  }
  const { data } = await api('auditor', 'audit/' + path + '/evidence');
  assert.equal(data.source.org, 'OrgA');
  assert.deepEqual(data.items.filter(i => i.result === 'REGISTERED').map(i => i.evidenceId).sort(), registered.sort());
  events.push({ action: 'list', org: data.source.org, registered });
}
module.exports = { execute };
