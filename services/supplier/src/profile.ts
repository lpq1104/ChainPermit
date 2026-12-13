import { readFileSync } from 'node:fs';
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
    }),
  ),
});

export function orgSettings(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const base = env.ORGS_NETWORK_DIR?.trim();
  if (!base) return env;
  const read = (file: string) => JSON.parse(readFileSync(join(base, file), 'utf8'));
  const profile = connection.parse(read('connections/orgs.json'));
  const identities = mapping.parse(read('identities/identity-map.json'));
  const supplier = profile.identities.supplier;
  const matches = identities.identities.filter((x) => x.alias === supplier.alias);
  const current = matches[0];
  if (
    matches.length !== 1 ||
    !current ||
    current.role !== 'supplier' ||
    current.supplierId !== 'supplier_01' ||
    current.mspId !== profile.mspId ||
    supplier.mspId !== profile.mspId ||
    identities.channel !== profile.channel ||
    !current.canonicalIdentity.startsWith('x509::')
  )
    throw new Error('OrgS identity mapping mismatch');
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
