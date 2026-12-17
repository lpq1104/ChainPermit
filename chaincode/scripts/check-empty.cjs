// Run before the first business write on a fresh local Fabric channel.
const assert = require('node:assert/strict');
const { call } = require('./peer.cjs');

async function main() {
  for (const [role, type] of [['supervisor', 'Grant'], ['agent', 'Grant'], ['supplier', 'Order'],
    ['auditor', 'Order'], ['auditor', 'Execution']]) {
    assert.deepEqual(await call(role, 'ListRecords', { type, limit: 1 }), { items: [], bookmark: '' });
  }
  for (const [service, port] of [['procurement', 3101], ['supplier', 3102], ['audit', 3103]]) {
    const response = await fetch('http://127.0.0.1:' + port + '/health', { signal: AbortSignal.timeout(15000) });
    const { data } = await response.json();
    console.log(service, '/health', response.status, data?.mode);
    assert.equal(response.status, 200);
    assert.equal(data.service, service);
    assert.equal(data.mode, 'real');
  }
  console.log('PASS AC-06 empty ledger and real service health');
}
main().catch(err => { console.error(err.stderr || err.stack); process.exitCode = 1; });
