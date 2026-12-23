import { createHash, createPrivateKey, X509Certificate } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

// Opt-in only. Read the two public JSON documents produced by the network team.
// Local paths for the actual identity and TLS material always remain explicit.
const text = z.string().min(1);
const connection = z.object({
  schemaVersion: z.literal(1),
  channel: text,
  chaincode: text,
  mspId: text,
  peerEndpoint: text,
  peerHostAlias: text,
  identities: z.object({ supplier: z.object({ alias: text, mspId: text }) }),
});
const mapping = z.object({
  schemaVersion: z.literal(1),
  channel: text,
  identities: z.array(
    z.object({
      alias: text,
      mspId: text,
      role: text,
      supplierId: z.string().optional(),
      canonicalIdentity: text,
      certificatePath: text.optional(), privateKeyDir: text.optional(), certificateSha256: text.optional(),
    }),
  ),
});

export function orgSettings(env: NodeJS.ProcessEnv, supplierId = 'supplier_01'): NodeJS.ProcessEnv {
  const base = env.ORGS_NETWORK_DIR?.trim();
  if (!base) {
    if (supplierId !== 'supplier_01') throw new Error('Missing OrgS network directory');
    return env;
  }
  const read = (file: string) => JSON.parse(readFileSync(join(base, file), 'utf8'));
  const profile = connection.parse(read('connections/orgs.json'));
  const identities = mapping.parse(read('identities/identity-map.json'));
  const supplier = profile.identities.supplier;
  const alias = supplierId === 'supplier_01' ? supplier.alias : 'orgs-'+supplierId.replace('_','-');
  const matches = identities.identities.filter((x) => x.alias === alias);
  const current = matches[0];
  if (
    matches.length !== 1 ||
    !current ||
    current.role !== 'supplier' ||
    current.supplierId !== supplierId ||
    current.mspId !== profile.mspId ||
    supplier.mspId !== profile.mspId ||
    identities.channel !== profile.channel ||
    !current.canonicalIdentity.startsWith('x509::')
  )
    throw new Error('OrgS identity mapping mismatch');
  if (supplierId !== 'supplier_01') {
    if (!current.certificatePath || !current.privateKeyDir) throw new Error('Missing supplier files');
    const certPath = join(base,current.certificatePath);
    const dir = join(base,current.privateKeyDir);
    const keys = readdirSync(dir).filter(k=>k.endsWith('_sk'));
    const cert = readFileSync(certPath);
    if (keys.length !== 1 || createHash('sha256').update(cert).digest('hex') !== current.certificateSha256)
      throw new Error('Invalid supplier credentials');
    const keyPath = join(dir,keys[0]!);
    if (!new X509Certificate(cert).checkPrivateKey(createPrivateKey(readFileSync(keyPath))))
      throw new Error('Supplier key mismatch');
    env = {...env, ORGS_CERT_PATH:certPath, ORGS_KEY_PATH:keyPath, ORGS_CANONICAL_IDENTITY:current.canonicalIdentity};
  }
  const mapped: Record<string, string> = {
    ORGS_CANONICAL_IDENTITY: current.canonicalIdentity,
    ORGS_PEER_ALIAS: profile.peerHostAlias,
    ORGS_TLS_HOSTNAME: profile.peerHostAlias,
    ORGS_MSP_ID: profile.mspId,
    CHANNEL_NAME: profile.channel,
    CHAINCODE_NAME: profile.chaincode,
  };
  for (const [key, value] of Object.entries(mapped)) {
    if (env[key]?.trim() && env[key]!.trim() !== value) throw new Error('OrgS profile conflict: ' + key);
  }
  return {
    ...env,
    ...mapped,
    ORGS_PEER_ENDPOINT: env.ORGS_PEER_ENDPOINT?.trim() || profile.peerEndpoint,
  };
}
