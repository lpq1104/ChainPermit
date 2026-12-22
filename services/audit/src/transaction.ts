import assert from "node:assert/strict";
import { common, msp, peer } from "@hyperledger/fabric-protos";

export interface ExpectedWrite {
  txId: string;
  method: string;
  fields: Record<string, string | number>;
}

// 读取 peer 已保存的验证结果及背书身份，不在客户端重做签名验证。
export function verifyWrite(bytes: Uint8Array, channel: string, chaincode: string, expected: ExpectedWrite) {
  const result = peer.ProcessedTransaction.deserializeBinary(bytes);
  assert.equal(result.getValidationcode(), peer.TxValidationCode.VALID);
  const envelope = result.getTransactionenvelope();
  assert.ok(envelope);
  const payload = common.Payload.deserializeBinary(envelope.getPayload_asU8());
  const header = payload.getHeader();
  assert.ok(header);
  const h = common.ChannelHeader.deserializeBinary(header.getChannelHeader_asU8());
  assert.equal(h.getChannelId(), channel);
  assert.equal(h.getTxId(), expected.txId);
  assert.equal(h.getType(), common.HeaderType.ENDORSER_TRANSACTION);

  const actions = peer.Transaction.deserializeBinary(payload.getData_asU8()).getActionsList();
  assert.equal(actions.length, 1);
  const action = peer.ChaincodeActionPayload.deserializeBinary(actions[0]!.getPayload_asU8());
  const signed = action.getAction();
  assert.ok(signed);
  const orgs = signed.getEndorsementsList().map(entry => {
    assert.ok(entry.getSignature_asU8().length);
    return msp.SerializedIdentity.deserializeBinary(entry.getEndorser_asU8()).getMspid();
  });
  assert.ok(orgs.includes("OrgPMSP") && orgs.includes("OrgSMSP"));

  const proposal = peer.ChaincodeProposalPayload.deserializeBinary(action.getChaincodeProposalPayload_asU8());
  const spec = peer.ChaincodeInvocationSpec.deserializeBinary(proposal.getInput_asU8()).getChaincodeSpec();
  assert.ok(spec);
  assert.equal(spec.getChaincodeId()?.getName(), chaincode);
  const args = spec.getInput()?.getArgsList_asU8();
  assert.ok(args && args.length === 2);
  const decode = new TextDecoder("utf-8", { fatal: true });
  assert.equal(decode.decode(args[0]), expected.method);
  const input = JSON.parse(decode.decode(args[1]));
  for (const [key, value] of Object.entries(expected.fields)) assert.equal(input[key], value, key);
  return { txId: h.getTxId(), method: expected.method, validation: "VALID", endorsers: orgs.sort(),
    proposedAt: h.getTimestamp()?.toDate().toISOString() ?? null };
}
