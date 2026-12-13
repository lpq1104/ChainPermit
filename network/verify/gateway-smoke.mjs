#!/usr/bin/env node
// ChainPermit 网络连接冒烟：用 fabric-gateway 以指定业务身份连接本组织 peer，
// 查询 cpnetcheck 的 WhoAmI，可选执行一次写入。
//
// 用法：
//   node gateway-smoke.mjs orgp supervisor            # 查询
//   node gateway-smoke.mjs orgp agent --invoke        # 额外提交一次写入（双组织背书）
import { readFileSync } from 'node:fs';
import { createPrivateKey } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as grpc from '@grpc/grpc-js';
import { connect, signers } from '@hyperledger/fabric-gateway';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const connections = join(root, 'connections');

const org = process.argv[2] || 'orgp';
const role = process.argv[3] || 'supervisor';
const doInvoke = process.argv.includes('--invoke');

const profile = JSON.parse(readFileSync(join(connections, `${org}.json`), 'utf8'));
const identity = profile.identities[role];
if (!identity) throw new Error(`connections/${org}.json 中没有角色 ${role}`);

const repoRoot = join(root, '..');
const certPath = join(repoRoot, identity.certPath);
const keyDir = join(repoRoot, identity.keyDir);
const tlsCertPath = join(repoRoot, profile.tlsCACertPath);

const { readdirSync } = await import('node:fs');
const keyFile = readdirSync(keyDir).find((name) => name.endsWith('_sk') || name.endsWith('.pem')) ||
  readdirSync(keyDir)[0];
const privateKey = createPrivateKey(readFileSync(join(keyDir, keyFile)));
const certificate = readFileSync(certPath);
const tlsRoot = readFileSync(tlsCertPath);

const client = new grpc.Client(profile.peerEndpoint, grpc.credentials.createSsl(tlsRoot));
const gateway = connect({
  client,
  identity: { mspId: profile.mspId, credentials: certificate },
  signer: signers.newPrivateKeySigner(privateKey),
});

try {
  const network = gateway.getNetwork(profile.channel);
  const contract = network.getContract('cpnetcheck');
  const who = await contract.evaluateTransaction('WhoAmI');
  console.log(`[${org}/${role}] WhoAmI -> ${Buffer.from(who).toString('utf8')}`);

  if (doInvoke) {
    const key = `gateway_smoke_${Date.now()}`;
    const result = await contract.submitTransaction('Put', key, 'ok');
    console.log(`[${org}/${role}] Put ${key} -> ${Buffer.from(result).toString('utf8')}`);
  }
  console.log('gateway smoke OK');
} finally {
  gateway.close();
  client.close();
}
