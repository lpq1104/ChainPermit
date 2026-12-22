import assert from "node:assert/strict";
import test from "node:test";
import { common, msp, peer } from "@hyperledger/fabric-protos";
import { verifyWrite } from "../src/transaction.ts";

const expected = { txId: "1".repeat(64), method: "IssuePermit", fields: { approvalId: "a_1" } };

// 人工构造最小 Protobuf，专门验证解码和拒收规则，不包含真实签名。
function sample(code = 0, orgs = ["OrgSMSP", "OrgPMSP"]) {
  const cc = new peer.ChaincodeID();
  cc.setName("chainpermit");
  const input = new peer.ChaincodeInput();
  input.setArgsList([Buffer.from(expected.method), Buffer.from(JSON.stringify(expected.fields))]);
  const spec = new peer.ChaincodeSpec();
  spec.setChaincodeId(cc);
  spec.setInput(input);
  const invocation = new peer.ChaincodeInvocationSpec();
  invocation.setChaincodeSpec(spec);
  const proposal = new peer.ChaincodeProposalPayload();
  proposal.setInput(invocation.serializeBinary());
  const signed = new peer.ChaincodeEndorsedAction();
  for (const name of orgs) {
    const identity = new msp.SerializedIdentity();
    identity.setMspid(name);
    const entry = signed.addEndorsements();
    entry.setEndorser(identity.serializeBinary());
    entry.setSignature(Buffer.from("test"));
  }
  const cap = new peer.ChaincodeActionPayload();
  cap.setChaincodeProposalPayload(proposal.serializeBinary());
  cap.setAction(signed);
  const transaction = new peer.Transaction();
  transaction.addActions().setPayload(cap.serializeBinary());
  const channel = new common.ChannelHeader();
  channel.setType(common.HeaderType.ENDORSER_TRANSACTION);
  channel.setChannelId("chainpermit");
  channel.setTxId(expected.txId);
  const header = new common.Header();
  header.setChannelHeader(channel.serializeBinary());
  const payload = new common.Payload();
  payload.setHeader(header);
  payload.setData(transaction.serializeBinary());
  const envelope = new common.Envelope();
  envelope.setPayload(payload.serializeBinary());
  const processed = new peer.ProcessedTransaction();
  processed.setTransactionenvelope(envelope);
  processed.setValidationcode(code);
  return processed.serializeBinary();
}

test("交易复核要求 VALID、采购和供应商背书，并绑定通道、链码、交易号、方法与关键输入", () => {
  const bytes = sample();
  const check = (data: Uint8Array, request = expected) => verifyWrite(data, "chainpermit", "chainpermit", request);
  assert.deepEqual(check(bytes).endorsers, ["OrgPMSP", "OrgSMSP"]);
  assert.throws(() => check(sample(peer.TxValidationCode.MVCC_READ_CONFLICT)));
  assert.throws(() => check(sample(0, ["OrgPMSP", "OrgPMSP"])));
  assert.throws(() => check(new Uint8Array()));
  assert.throws(() => check(bytes, { ...expected, txId: "2".repeat(64) }));
  assert.throws(() => check(bytes, { ...expected, method: "RevokePermit" }));
  assert.throws(() => check(bytes, { ...expected, fields: { approvalId: "a_2" } }));
  assert.throws(() => verifyWrite(bytes, "other", "chainpermit", expected));
  assert.throws(() => verifyWrite(bytes, "chainpermit", "other", expected));
});
