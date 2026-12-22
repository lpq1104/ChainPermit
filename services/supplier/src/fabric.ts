import { Client, credentials } from '@grpc/grpc-js';
import { connect, signers, StatusCode } from '@hyperledger/fabric-gateway';
import { gateway, msp, common, peer } from '@hyperledger/fabric-protos';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { codes, Fault, type Code, type OrgS } from './contracts.js';

function translate(err: unknown): never {
  const detail = err as { message?: string; details?: { message?: string }[] };
  const messages = [
    detail.message,
    ...(Array.isArray(detail.details) ? detail.details : []).map((x) => x.message),
  ];
  for (const m of messages) {
    const code = m?.match(/CP_ERROR:([A-Z_]+):/)?.[1];
    if (code && Object.hasOwn(codes, code)) throw new Fault(code as Code);
  }
  throw new Fault('DEPENDENCY_UNAVAILABLE');
}
export function connectOrgS(env: NodeJS.ProcessEnv): OrgS {
  const need = (k: string) => {
    const v = env[k]?.trim();
    if (!v) throw new Error('Missing ' + k);
    return v;
  };
  const identity = need('ORGS_CANONICAL_IDENTITY');
  const peerAlias = need('ORGS_PEER_ALIAS');
  const mspId = env.ORGS_MSP_ID || 'OrgSMSP';
  const channel = env.CHANNEL_NAME || 'chainpermit';
  const timeout = Number(env.COMMIT_WAIT_MS || 10000);
  if (
    !Number.isSafeInteger(timeout) ||
    timeout < 1 ||
    timeout > 120000 ||
    !identity.startsWith('x509::')
  )
    throw new Error('Invalid OrgS configuration');
  const cert = readFileSync(need('ORGS_CERT_PATH'));
  const key = createPrivateKey(readFileSync(need('ORGS_KEY_PATH')));
  if (!new X509Certificate(cert).checkPrivateKey(key)) throw new Error('OrgS configuration mismatch');
  const tls = credentials.createSsl(readFileSync(need('ORGS_TLS_CERT_PATH')));
  const client = new Client(
    need('ORGS_PEER_ENDPOINT'),
    tls,
    env.ORGS_TLS_HOSTNAME ? { 'grpc.ssl_target_name_override': env.ORGS_TLS_HOSTNAME } : {},
  );
  const deadline = () => ({ deadline: Date.now() + timeout });
  const gw = connect({
    client,
    identity: { mspId, credentials: cert },
    signer: signers.newPrivateKeySigner(key),
    evaluateOptions: deadline,
    endorseOptions: deadline,
    submitOptions: deadline,
    commitStatusOptions: deadline,
  });
  const contract = gw.getNetwork(channel).getContract(env.CHAINCODE_NAME || 'chainpermit');
  const times = new Map<string,string>();
  const creator = new msp.SerializedIdentity();
  creator.setMspid(mspId);
  creator.setIdBytes(cert);
  return {
    identity,
    peerAlias,
    async transactionTime(txId) {
      if (times.has(txId)) return times.get(txId)!;
      const bytes = await gw.getNetwork(channel).getContract('qscc').evaluate('GetTransactionByID', {
        arguments: [channel, txId], endorsingOrganizations: [mspId],
      });
      const tx = peer.ProcessedTransaction.deserializeBinary(bytes);
      const envelope = tx.getTransactionenvelope();
      if (!envelope || tx.getValidationcode() !== peer.TxValidationCode.VALID) return null;
      const head = common.Payload.deserializeBinary(envelope.getPayload_asU8()).getHeader();
      if (!head) return null;
      const h = common.ChannelHeader.deserializeBinary(head.getChannelHeader_asU8());
      if (h.getChannelId() !== channel || h.getTxId() !== txId) return null;
      const time = h.getTimestamp()?.toDate().toISOString();
      if (time) times.set(txId, time);
      return time ?? null;
    },
    async evaluate(method, args) {
      try {
        return JSON.parse(
          Buffer.from(
            await contract.evaluate(method, {
              arguments: [JSON.stringify(args)],
              endorsingOrganizations: [mspId],
            }),
          ).toString('utf8'),
        );
      } catch (e) {
        translate(e);
      }
    },
    async prepare(method, args) {
      try {
        const tx = await contract.newProposal(method, { arguments: [JSON.stringify(args)] }).endorse();
        return {
          txId: tx.getTransactionId(),
          async submit() {
            await tx.submit();
          },
        };
      } catch (e) {
        translate(e);
      }
    },
    async status(txId) {
      // Recreate a status request after restart. Never create a new transaction to find a result.
      const req = new gateway.CommitStatusRequest();
      req.setIdentity(creator.serializeBinary());
      req.setChannelId(channel);
      req.setTransactionId(txId);
      const signed = new gateway.SignedCommitStatusRequest();
      signed.setRequest(req.serializeBinary());
      try {
        const status = await gw.newCommit(signed.serializeBinary()).getStatus();
        if (status.transactionId !== txId) return { status: 'UNKNOWN' };
        return status.successful
          ? { status: 'VALID', validationCode: 'VALID' }
          : {
              status: 'INVALID',
              validationCode:
                Object.entries(StatusCode).find(([, v]) => v === status.code)?.[0] ??
                String(status.code),
            };
      } catch {
        return { status: 'UNKNOWN' };
      }
    },
    async health() {
      try {
        await this.evaluate('ListRecords', { type: 'Order', limit: 1 });
        return true;
      } catch {
        return false;
      }
    },
    close() {
      gw.close();
      client.close();
    },
  };
}
