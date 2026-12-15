// Unit-test double only. Reads see the committed snapshot, writes are staged until commit.
const { ChaincodeStub } = require('fabric-shim');
const { Context, authenticate } = require('../dist/context');
const { transactions } = require('../dist');
const registry = require('../dist/generated/registry.json');
const cp = require('../dist/generated/chainpermit');
const fixture = require('../../shared/fixtures/procurement-v1.json');
const who = role => registry.find(r => r.role === role);
const { task, planSnapshot, ids } = fixture;
const grant = {
  grantId: task.grantId, taskId: task.taskId, agentIdentity: who('agent').canonicalIdentity,
  allowedSuppliers: [planSnapshot.supplierId], allowedActions: ['CREATE_ORDER'],
  budgetLimit: task.budgetLimit, policyVersion: 'v1',
};
const approval = { approvalId: ids.approvalId, grantId: grant.grantId, planSnapshot, planHash: fixture.expected.planHash };
const issue = { approvalId: approval.approvalId };
const query = { permitId: cp.permitId(approval.approvalId) };

function client(entry) {
  return { getID: () => entry.canonicalIdentity, getMSPID: () => entry.mspId,
    getAttributeValue: name => name === 'cp.role' ? entry.role : entry.supplierId || null };
}
class Ledger {
  state = new Map();
  history = new Map();
  count = 0;
  createCompositeKey = ChaincodeStub.prototype.createCompositeKey;
  k = cp.keys(this);
  seed(key, obj) {
    this.state.set(key, Buffer.from(JSON.stringify(obj)));
  }
  prepare(role = 'supervisor') {
    const caller = authenticate(client(who(role)));
    const tx = 'mock-' + ++this.count;
    const snapshot = new Map(this.state);
    const reads = new Set();
    const writes = new Map();
    const range = (type, parts) => [...snapshot.keys()].sort()
      .filter(key => key.startsWith(this.createCompositeKey(type, parts)))
      .map(key => ({ key, value: snapshot.get(key) }));
    const stub = {
      createCompositeKey: this.createCompositeKey, getTxID: () => tx,
      getState: async key => { reads.add(key); return snapshot.get(key) || Buffer.alloc(0); },
      putState: async (key, value) => { writes.set(key, value); },
      getHistoryForKey: key => this.history.get(key) || [],
      getStateByPartialCompositeKey: range,
      getStateByPartialCompositeKeyWithPagination: async (ns, parts, limit, bookmark) => {
        const rows = range(ns, parts).filter(kv => kv.key >= bookmark);
        const page = rows.slice(0, limit).values();
        return { metadata: { bookmark: rows[limit]?.key || '' },
          iterator: { next: () => page.next(), close: async () => {} } };
      },
    };
    const commit = () => {
      for (const key of reads) if (this.state.get(key) !== snapshot.get(key)) return false;
      for (const [key, value] of writes) {
        this.state.set(key, value);
        const history = this.history.get(key) || [];
        history.unshift({ txId: tx, isDelete: false, value });
        this.history.set(key, history);
      }
      return true;
    };
    return { ctx: new Context(stub, caller), commit, writes };
  }
  async call(name, input, role) {
    const proposal = this.prepare(role);
    const result = await transactions[name](proposal.ctx, input);
    if (!proposal.commit()) throw Error('mock read conflict');
    return result;
  }
  async issued() {
    await this.call('CreateGrant', grant);
    await this.call('ApprovePlan', approval);
    return this.call('IssuePermit', issue);
  }
  // Simulate the interface to member 4. No consumption transaction is exported here.
  async consumed() {
    const permit = await this.issued();
    const executionId = cp.executionId(grant.agentIdentity, ids.requestId);
    const orderId = cp.orderId(executionId);
    const base = { schemaVersion: 1, createTxId: 'mock-consume', executionId, orderId,
      permitId: permit.permitId, planHash: permit.planHash };
    this.seed(this.k.execution(executionId), { ...base, grantId: grant.grantId, approvalId: issue.approvalId,
      requestId: ids.requestId, callerIdentity: grant.agentIdentity, payloadHash: cp.payloadHash(permit), consumeTxId: base.createTxId });
    this.seed(this.k.order(orderId), { ...base, planSnapshot, supplierId: permit.supplierId,
      amount: permit.amount, status: 'PendingSupplier', supplierConfirmation: null });
    this.seed(this.k.permit(permit.permitId), { ...permit, status: 'Consumed', executionId, lastTxId: base.createTxId });
    const key = this.k.grant(grant.grantId);
    this.seed(key, { ...JSON.parse(this.state.get(key)), budgetUsed: permit.amount, lastTxId: base.createTxId });
    return { orderId };
  }
}
module.exports = { Ledger, who, client, cp, grant, approval, issue, query, fixture };
