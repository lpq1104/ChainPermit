import { ChaincodeStub, ClientIdentity } from 'fabric-shim';
import registry from './generated/registry.json';
import { check, keys, ContractError, Grant, LedgerRecord } from './generated/chainpermit';

export type Caller = typeof registry[number];

export function authenticate(cid: ClientIdentity): Caller {
  const identity = cid.getID();
  const entry = registry.find(r => r.canonicalIdentity === identity && r.mspId === cid.getMSPID());
  check(entry && entry.role === cid.getAttributeValue('cp.role') &&
    entry.supplierId === (cid.getAttributeValue('cp.supplierId') ?? ''),
    'IDENTITY_MISMATCH', 'unregistered signing identity or certificate attributes');
  return entry;
}

export function registered(role: 'agent' | 'supplier', value: string) {
  return registry.some(r => r.role === role &&
    (role === 'agent' ? r.canonicalIdentity : r.supplierId) === value);
}

export function decode<T>(bytes: Uint8Array): T {
  return JSON.parse(Buffer.from(bytes).toString('utf8'));
}

export class Context {
  readonly key;
  constructor(readonly stub: ChaincodeStub, readonly caller: Caller) {
    this.key = keys(stub);
  }
  get identity() { return this.caller.canonicalIdentity; }
  get tx() { return this.stub.getTxID(); }
  created(): LedgerRecord { return { schemaVersion: 1, createTxId: this.tx }; }
  supervisor(grant?: Grant) {
    check(this.caller.role === 'supervisor' && (!grant || grant.principalId === this.identity),
      'FORBIDDEN', 'owning supervisor required');
  }
  owns(g: Grant) {
    return (this.caller.role === 'supervisor' && g.principalId === this.identity) ||
      (this.caller.role === 'agent' && g.agentIdentity === this.identity);
  }
  async read<T>(key: string): Promise<T | undefined> {
    const bytes = await this.stub.getState(key);
    return bytes.length ? decode<T>(bytes) : undefined;
  }
  async require<T>(key: string): Promise<T> {
    const result = await this.read<T>(key);
    if (result === undefined) throw new ContractError('NOT_FOUND', 'record not found');
    return result;
  }
  async put<T>(key: string, record: T): Promise<T> {
    await this.stub.putState(key, Buffer.from(JSON.stringify(record)));
    return record;
  }
}
