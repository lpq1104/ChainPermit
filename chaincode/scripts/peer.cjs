// Real network only. Use the existing CLI container and existing MSP directories.
// Never load a private key into this process. No retries on uncertain submission.
const run = require('node:util').promisify(require('node:child_process').execFile);
const assert = require('node:assert/strict');
const { identities: primary } = require('../../network/identities/identity-map.json');
const identities = [...primary, ...['supplier', 'supervisor'].map(role => ({
  ...primary.find(i => i.role === role), role: 'other-' + role,
  alias: role === 'supplier' ? 'orgs-supplier-02' : 'orgp-supervisor-02',
}))];
const org = { orgp: 7051, orgs: 9051, orga: 11051 };
const peer = name => 'peer0.' + name + '.example.com';
const tls = name => '/work/organizations/peerOrganizations/' + name + '.example.com/peers/' + peer(name) + '/tls/ca.crt';
async function call(role, method, input, write = false, wait = '45s', quiet = false) {
  // Optional second client in an isolated test deployment, never used to submit writes.
  const second = role === 'secondaryAgent';
  if (second) assert.equal(write, false);
  const identity = identities.find(r => r.role === (second ? 'agent' : role));
  const { org: name, mspId } = identity;
  const alias = second ? 'orgp-agent-02' : identity.alias;
  const domain = name + '.example.com';
  if (role.startsWith('other-')) assert.equal(write, false);
  const args = ['exec', '-e', 'CORE_PEER_TLS_ENABLED=true', '-e', 'CORE_PEER_LOCALMSPID=' + mspId,
    '-e', 'CORE_PEER_MSPCONFIGPATH=/work/organizations/peerOrganizations/' + domain + '/users/' + alias + '@' + domain + '/msp',
    '-e', 'CORE_PEER_ADDRESS=' + peer(name) + ':' + org[name], '-e', 'CORE_PEER_TLS_ROOTCERT_FILE=' + tls(name),
    'chainpermit-cli', 'peer', 'chaincode', write ? 'invoke' : 'query', '-C', 'chainpermit', '-n', 'chainpermit',
    '-c', JSON.stringify({ Args: [method, JSON.stringify(input)] })];
  if (write) {
    args.push('-o', 'orderer.example.com:7050', '--tls', '--cafile',
      '/work/organizations/ordererOrganizations/orderer.example.com/msp/cacerts/ca.orderer.example.com-cert.pem',
      '--waitForEvent', '--waitForEventTimeout', wait);
    for (const endorser of ['orgp', 'orgs']) args.push('--peerAddresses', peer(endorser) + ':' + org[endorser],
      '--tlsRootCertFiles', tls(endorser));
  }
  if (!quiet) console.log(role, method, JSON.stringify(input));
  let result;
  try {
    result = await run('docker', args, { timeout: 120000 });
  } catch (err) {
    if (write) console.error(err.stderr || 'UNKNOWN: no commit status received');
    throw err;
  }
  const { stdout: output, stderr } = result;
  if (write) {
    const confirmations = stderr?.split('\n').filter(line => line.includes('committed with status')) || [];
    for (const line of confirmations) console.log(input.requestId || method, line);
    if (!confirmations.length) console.log('No commit status observed. Check proposal and peer before retry.');
    assert.ok(confirmations.length >= 2 && confirmations.every(line => /\bVALID\b/.test(line)),
      'expected VALID from both peers');
    const txIds = confirmations.map(line => /txid \[([a-f0-9]{64})\]/i.exec(line)?.[1]);
    assert.ok(txIds[0] && txIds.every(id => id === txIds[0]), 'inconsistent commit IDs');
    return txIds[0];
  }
  if (!write) {
    const result = JSON.parse(output);
    if (!quiet) console.log(JSON.stringify(result));
    return result;
  }
}
module.exports = { call };
