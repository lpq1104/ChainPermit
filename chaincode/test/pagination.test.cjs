const assert = require('node:assert/strict');
const test = require('node:test');
const { Ledger, grant } = require('./ledger.cjs');
const { transactions } = require('../dist');

test('AC-06: empty Fabric pages may omit metadata, including after the last key', async () => {
  for (const [role, type] of [['supervisor', 'Grant'], ['agent', 'Grant'], ['supplier', 'Order'],
    ['auditor', 'Order'], ['auditor', 'Execution'], ['auditor', 'Approval'], ['auditor', 'Permit']]) {
    const ledger = new Ledger();
    const { ctx } = ledger.prepare(role);
    const page = ctx.stub.getStateByPartialCompositeKeyWithPagination;
    let closed = 0;
    ctx.stub.getStateByPartialCompositeKeyWithPagination = async (...args) => {
      const { iterator } = await page(...args);
      iterator.close = async () => { closed++; };
      return { iterator };
    };
    const bookmark = Buffer.from(ledger.createCompositeKey(type.toLowerCase(), ['zz'])).toString('base64url');
    for (const args of [{ type, limit: 1 }, { type, limit: 1, bookmark }]) {
      assert.deepEqual(await transactions.ListRecords(ctx, args), { items: [], bookmark: '' });
    }
    assert.equal(closed, 2);
  }
});

test('a filtered empty page must preserve its continuation token', async () => {
  const l = new Ledger();
  const first = await l.call('CreateGrant', { ...grant, grantId: 'a' });
  l.seed(l.k.grant('a'), { ...first, principalId: 'another-supervisor' });
  const second = await l.call('CreateGrant', { ...grant, grantId: 'b' });
  const page = { type: 'Grant', limit: 1 };
  const { items, bookmark } = await l.call('ListRecords', page);
  assert.deepEqual(items, []);
  assert.ok(bookmark);
  assert.deepEqual(await l.call('ListRecords', { ...page, bookmark }), { items: [second], bookmark: '' });
});
