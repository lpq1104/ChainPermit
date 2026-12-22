import assert from "node:assert/strict";
import { Client, credentials } from "@grpc/grpc-js";
import { connect, signers } from "@hyperledger/fabric-gateway";
import { id } from "../src/contract.ts";
import { confirmedTrace } from "../src/confirmed.ts";
import { connectOrgA } from "../src/orga.ts";
import { credentialsFor, readProfile } from "../src/profile.ts";
import { AuditReader } from "../src/reader.ts";
import { type ExpectedWrite, verifyWrite } from "../src/transaction.ts";

// 仅验收时使用 OrgA 的 QSCC 读权限，不给 A6 增加系统链码或写入入口。
async function writes(reader: AuditReader, orderId: string) {
  const data = await reader.audit(orderId);
  const { order, execution, grant, permit, approval } = data;
  assert.ok(confirmedTrace(data) && execution && grant && permit && approval && order.supplierConfirmation);
  const { grantId, taskId } = grant;
  const { approvalId, planHash } = approval;
  const { permitId, amount, supplierId } = permit;
  const { confirmationId, confirmTxId } = order.supplierConfirmation;
  const list: ExpectedWrite[] = [
    { txId: grant.createTxId, method: "CreateGrant", fields: { grantId, taskId, budgetLimit: grant.budgetLimit } },
    { txId: approval.createTxId, method: "ApprovePlan", fields: { approvalId, grantId, planHash } },
    { txId: permit.createTxId, method: "IssuePermit", fields: { approvalId } },
    { txId: execution.consumeTxId, method: "ConsumePermitAndCreateOrder",
      fields: { requestId: execution.requestId, permitId, planHash, amount, supplierId, action: permit.action } },
    { txId: confirmTxId, method: "ConfirmOrder", fields: { orderId, confirmationId } },
  ];
  for (const record of (await reader.list(orderId)).items) {
    if (record.result === "REGISTERED") list.push({
      txId: record.createTxId, method: "RegisterEvidence",
      fields: { orderId, evidenceId: record.evidenceId, kind: record.kind, sha256: record.expectedHash },
    });
  }
  assert.equal(new Set(list.map(v => v.txId)).size, list.length);
  return list;
}

async function main() {
  const orders = process.argv.slice(2).map(v => id.parse(v));
  assert.ok(orders.length);
  const config = readProfile(process.env);
  const { profile: p } = config;
  const { ca, certificate, key } = credentialsFor(config);
  const audit = connectOrgA(config);
  const client = new Client(p.peerEndpoint, credentials.createSsl(ca), {
    "grpc.ssl_target_name_override": p.peerHostAlias,
  });
  try {
    const reader = new AuditReader(audit);
    await audit.checkIdentity();
    const gateway = connect({
      client, identity: { mspId: p.mspId, credentials: certificate }, signer: signers.newPrivateKeySigner(key),
      evaluateOptions: () => ({ deadline: Date.now() + config.timeout }),
    });
    try {
      const qscc = gateway.getNetwork(p.channel).getContract("qscc");
      for (const orderId of orders) {
        const verified = [];
        for (const entry of await writes(reader, orderId)) {
          assert.match(entry.txId, /^[0-9a-f]{64}$/);
          const raw = await qscc.evaluate("GetTransactionByID", {
            arguments: [p.channel, entry.txId], endorsingOrganizations: [p.mspId],
          });
          verified.push(verifyWrite(raw, p.channel, p.chaincode, entry));
        }
        console.log("COMMITS_OK", JSON.stringify({ orderId, peer: p.peerHostAlias, count: verified.length, verified }));
      }
    } finally {
      gateway.close();
    }
  } finally {
    client.close();
    audit.close();
  }
}

main().catch(() => {
  console.error("COMMITS_FAILED 请核对已确认订单、OrgA 的 QSCC 读权限、交易输入、验证结果和背书组织");
  process.exitCode = 1;
});
