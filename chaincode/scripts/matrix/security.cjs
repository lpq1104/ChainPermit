const assert = require('node:assert/strict');
const cp = require('../../dist/generated/chainpermit');
const { call } = require('../peer.cjs');

async function reject(r, role, method, input, code) {
  await assert.rejects(call(role, method, input), err => String(err.stderr).includes('CP_ERROR:' + code + ':'));
  r.events.push({ action: method, role, error: code, requestId: input.requestId, planHash: input.planHash });
}
function denied(reply, expected) {
  assert.equal(reply.error?.code, expected);
  assert.equal(reply.http, expected === 'FORBIDDEN' ? 403 : 409);
}
function variants(input) {
  const s = input.planSnapshot;
  return [{ amount: s.amount - s.quantity, unitPrice: s.unitPrice - 1 }, { supplierId: 'another' },
    { productId: 'other' }, { deliveryDays: s.deliveryDays + 1 }, { warrantyMonths: s.warrantyMonths + 1 }]
    .map(change => {
      const planSnapshot = { ...s, ...change };
      return { ...input, planSnapshot, planHash: cp.planHash(planSnapshot),
        amount: planSnapshot.amount, supplierId: planSnapshot.supplierId };
    });
}
async function execute(r, caseId, n) {
  await r.prepare(1);
  const [input] = r.inputs;
  const { permitId, requestId } = input;
  const method = 'ConsumePermitAndCreateOrder';
  const revoke = async (permit = false) => {
    const path = permit ? 'permits/' + permitId : 'grants/' + r.grantId;
    const result = r.valid(r.record('revoke', await r.supervisor(path + '/revoke', {})));
    assert.equal(result.status, 'Revoked');
  };
  if (caseId === 'CP-AUTHZ-001') {
    // NOT_FOUND distinguishes a registered second agent from a rejected certificate.
    await reject(r, 'secondaryAgent', 'QueryExecution', { requestId }, 'NOT_FOUND');
    await reject(r, 'secondaryAgent', method, input, 'IDENTITY_MISMATCH');
    await reject(r, 'secondaryAgent', 'QueryPermit', { permitId }, 'FORBIDDEN');
    await reject(r, 'agent', 'IssuePermit', { approvalId: r.runId + '_approval_0' }, 'FORBIDDEN');
    const reply = await r.service.api('agent', 'approvals',
      { planId: r.runId + '_plan_0', approvalId: r.runId + '_denied' }, 403);
    denied(r.record('agent-approval', reply), 'FORBIDDEN');
    await reject(r, 'supervisor', method, input, 'FORBIDDEN');
  } else if (caseId === 'CP-TAMPER-001') {
    for (const [i, changed] of variants(input).entries()) {
      const { planSnapshot, planHash } = changed;
      const planId = r.runId + '_bad_' + i;
      const { quoteId, quoteVersion } = planSnapshot;
      const reply = await r.service.api('agent', 'plans', { planId, planSnapshot, planHash,
        rationale: '篡改检测', quoteRefs: [{ quoteId, quoteVersion }] }, 409);
      denied(r.record(planId, reply), 'PLAN_MISMATCH');
      await r.service.api('agent', 'plans/' + planId, undefined, 404);
      denied(await r.consume(changed), 'PLAN_MISMATCH');
      await reject(r, 'agent', method, changed, 'PLAN_MISMATCH');
    }
  } else if (caseId === 'CP-REVOKE-001') {
    const permit = n % 2 === 1;
    await revoke(permit);
    denied(await r.consume(input), permit ? 'PERMIT_REVOKED' : 'GRANT_REVOKED');
  } else {
    const first = await r.consume(input);
    r.valid(first);
    if (caseId === 'CP-REVOKE-002') {
      await revoke();
      denied(await r.consume({ ...input, requestId: requestId + '_new' }), 'PERMIT_CONSUMED');
      await r.absent({ requestId: requestId + '_new' });
    } else {
      assert.equal(caseId, 'CP-IDEM-001');
      for (const changed of [...variants(input), { ...input, permitId: 'different' }]) {
        denied(await r.consume(changed), 'IDEMPOTENCY_CONFLICT');
        await reject(r, 'agent', method, changed, 'IDEMPOTENCY_CONFLICT');
      }
    }
    const replay = await r.consume(input, 'replay');
    assert.equal(replay.replayed, true);
    assert.equal(replay.originalTxId, first.transaction.txId);
    assert.deepEqual(replay.data.order, first.data.order);
    assert.equal(replay.data.grant.status, caseId === 'CP-REVOKE-002' ? 'Revoked' : 'Active');
    await r.verify(input, first.transaction.txId);
    return;
  }
  await r.absent(input);
  const permit = (await r.supervisor('permits/' + permitId)).data;
  assert.equal(permit.status, caseId === 'CP-REVOKE-001' && n % 2 ? 'Revoked' : 'Active');
  assert.equal(permit.executionId, '');
}
module.exports = { execute, variants };
