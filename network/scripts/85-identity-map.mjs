#!/usr/bin/env node
// 生成身份映射表：以链码 WhoAmI 返回的真实 getID() 为准（canonicalIdentity），
// 叠加证书路径、MSP、角色属性与证书指纹。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const evidence = process.argv[2] || join(root, 'evidence', 'identity-whoami.json');
const whoami = JSON.parse(readFileSync(evidence, 'utf8'));

const orgs = {
  orgp: { domain: 'orgp.example.com', mspId: 'OrgPMSP' },
  orgs: { domain: 'orgs.example.com', mspId: 'OrgSMSP' },
  orga: { domain: 'orga.example.com', mspId: 'OrgAMSP' },
};

const identities = [
  { alias: 'orgp-supervisor', org: 'orgp', role: 'supervisor', supplierId: '' },
  { alias: 'orgp-agent-01', org: 'orgp', role: 'agent', supplierId: '' },
  ...['01','02','03'].map(n => ({ alias: 'orgs-supplier-'+n, org: 'orgs', role: 'supplier', supplierId: 'supplier_'+n })),
  { alias: 'orga-auditor', org: 'orga', role: 'auditor', supplierId: '' },
];

function sha256(path) {
  const pem = readFileSync(path);
  return createHash('sha256').update(pem).digest('hex');
}

const items = identities.map((id) => {
  const { domain, mspId } = orgs[id.org];
  const base = `organizations/peerOrganizations/${domain}/users/${id.alias}@${domain}/msp`;
  const certPath = `${base}/signcerts/cert.pem`;
  const keyDir = `${base}/keystore`;
  const actual = whoami[id.alias];
  if (!actual) throw new Error(`缺少 ${id.alias} 的 WhoAmI 结果`);
  if (actual.cpRole !== id.role || (actual.cpSupplierId ?? '') !== id.supplierId)
    throw new Error('证书属性与身份配置不一致 '+id.alias);
  return {
    alias: id.alias,
    org: id.org,
    mspId,
    role: id.role,
    supplierId: id.supplierId,
    canonicalIdentity: actual.id,
    certificateAttributes: {
      'cp.role': actual.cpRole,
      'cp.supplierId': actual.cpSupplierId,
    },
    certificatePath: certPath,
    privateKeyDir: keyDir,
    certificateSha256: sha256(join(root, certPath)),
  };
});

const result = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  channel: process.env.CHANNEL_NAME || 'chainpermit',
  source: 'chaincode cpnetcheck WhoAmI (ClientIdentity.getID)',
  note: 'canonicalIdentity 由证书 DN 决定，重新生成证书后仍保持一致；私钥不入库。',
  identities: items,
};

mkdirSync(join(root, 'identities'), { recursive: true });
writeFileSync(join(root, 'identities', 'identity-map.json'), JSON.stringify(result, null, 2) + '\n');

const rows = items.map(
  (i) => `| ${i.alias} | ${i.mspId} | ${i.role} | ${i.supplierId || '-'} | \`${i.canonicalIdentity}\` |`,
);
const md = [
  '# ChainPermit 身份映射（真实值）',
  '',
  `生成时间：${result.generatedAt}`,
  `来源：${result.source}`,
  '',
  '| alias | MSP | cp.role | cp.supplierId | canonicalIdentity |',
  '|---|---|---|---|---|',
  ...rows,
  '',
  '说明：',
  '- canonicalIdentity 是链码侧 `ClientIdentity.getID()` 的输出，不是 alias；Grant.agentIdentity 必须使用该值。',
  '- 证书与私钥位于 `network/organizations/`（不入库）；证书路径见 `identity-map.json`。',
  '- 重新执行登记脚本会重新生成密钥与证书，但 DN 固定，canonicalIdentity 不变。',
  '',
].join('\n');
writeFileSync(join(root, 'identities', 'identity-map.md'), md);

console.log(`wrote identities/identity-map.json (${items.length} identities) and identity-map.md`);

