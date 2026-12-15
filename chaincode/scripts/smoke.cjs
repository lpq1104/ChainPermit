// Real network only. Use the existing CLI container and existing MSP directories.
// Never load a private key into this process. No retries on uncertain submission.
const { randomBytes } = require('node:crypto');
const assert = require('node:assert/strict');
const cp = require('../dist/generated/chainpermit');
const { identities } = require('../../network/identities/identity-map.json');
const { planSnapshot, task } = require('../../shared/fixtures/procurement-v1.json');
const prefix = 'auth_' + randomBytes(6).toString('hex');
const observeTimeout = process.argv.includes('--observe-timeout');
const { call } = require('./peer.cjs');
const sign = (name, input) => call('supervisor', name, input, true,
  observeTimeout && name === 'RevokeGrant' ? '1s' : '45s');
const grantId = prefix + '_grant';
const taskId = prefix + '_task';
const s = { ...planSnapshot, taskId, grantId };
const a = { approvalId: prefix + '_approval' };
const p = { permitId: cp.permitId(a.approvalId) };
const g = { grantId };
const agentIdentity = identities.find(r => r.role === 'agent').canonicalIdentity;
async function main() {
  await sign('CreateGrant', { ...g, taskId, agentIdentity, allowedSuppliers: [s.supplierId],
    allowedActions: ['CREATE_ORDER'], policyVersion: 'v1', budgetLimit: task.budgetLimit });
  assert.equal((await call('agent', 'QueryGrant', g)).budgetUsed, 0);
  await sign('ApprovePlan', { ...a, ...g, planSnapshot: s, planHash: cp.planHash(s) });
  await assert.rejects(call('agent', 'IssuePermit', a), err => {
    if (!String(err.stderr).includes('CP_ERROR:FORBIDDEN:')) return false;
    console.log('agent IssuePermit rejected with FORBIDDEN');
    return true;
  });
  const attempts = await Promise.allSettled([sign('IssuePermit', a), sign('IssuePermit', a)]);
  assert.ok(attempts.some(r => r.status === 'fulfilled'), 'no confirmed issuance');
  for (const result of attempts) {
    if (result.status === 'rejected' && !String(result.reason.stderr).includes('MVCC_READ_CONFLICT')) throw result.reason;
  }
  assert.equal((await call('supervisor', 'QueryApproval', a)).permitId, p.permitId);
  await sign('IssuePermit', a);
  const permit = await call('agent', 'QueryPermit', p);
  assert.equal(permit.status, 'Active');
  assert.equal(permit.permitId, p.permitId);
  assert.equal((await call('auditor', 'QueryHistory', { type: 'Permit', id: p.permitId })).items.length, 1);
  const page = await call('auditor', 'ListRecords', { type: 'Grant', limit: 1 });
  if (page.bookmark) {
    const next = await call('auditor', 'ListRecords', { type: 'Grant', limit: 1, bookmark: page.bookmark });
    assert.notEqual(next.items[0].grantId, page.items[0].grantId);
  }
  await sign('RevokePermit', p);
  try {
    await sign('RevokeGrant', g);
  } catch (err) {
    if (!observeTimeout || !/timed out waiting for txid|timeout expired while waiting for txid/i.test(err.stderr)) throw err;
    console.log('UNKNOWN RevokeGrant, reconciling original grant without resubmission');
    await new Promise(resolve => setTimeout(resolve, 3500));
    const recovered = await call('auditor', 'QueryGrant', g);
    assert.equal(recovered.status, 'Revoked');
    // The CLI timeout does not always include a txId. Verify the single transition
    // on this fresh grant against the independent peer's history instead.
    const { items } = await call('auditor', 'QueryHistory', { type: 'Grant', id: grantId });
    assert.equal(items.length, 2);
    assert.ok(items.some(h => h.txId === recovered.createTxId && h.value.status === 'Active'));
    assert.ok(items.some(h => h.txId === recovered.lastTxId && h.value.status === 'Revoked'));
    console.log('Recovered RevokeGrant', recovered.lastTxId);
  }
  await assert.rejects(call('supervisor', 'ApprovePlan', { approvalId: prefix + '_new', ...g,
    planSnapshot: s, planHash: cp.planHash(s) }), err => String(err.stderr).includes('CP_ERROR:GRANT_REVOKED:'));
  console.log('New approval rejected with GRANT_REVOKED');
  await sign('IssuePermit', a);
  assert.equal((await call('supervisor', 'QueryPermit', p)).status, 'Revoked');
  assert.equal((await call('supervisor', 'QueryGrant', g)).status, 'Revoked');
  console.log('Authorization smoke passed', prefix);
}
main().catch(err => { console.error(err.stderr || err.message); process.exitCode = 1; });
