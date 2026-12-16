import { AuditError } from "./contract.ts";
import { readProfile } from "./profile.ts";
import { AuditReader } from "./reader.ts";
import { confirmedTrace } from "./confirmed.ts";

async function main() {
  const target = process.argv[2];
  if (!["profile", "identity", "ledger", "grant", "order"].includes(target ?? "")) throw new AuditError("INVALID_ARGUMENT");
  if ((target === "grant" || target === "order") && !process.argv[3]) throw new AuditError("INVALID_ARGUMENT");
  const config = readProfile(process.env);
  const { profile } = config;
  console.log("PROFILE_OK", profile.mspId, config.identity.alias, profile.peerHostAlias,
    profile.channel, profile.chaincode, "仅校验公开配置");
  if (target === "profile") return;
  const { connectOrgA } = await import("./orga.ts");
  const peer = connectOrgA(config);
  try {
    await peer.checkIdentity();
    console.log("IDENTITY_OK", "cpnetcheck.WhoAmI", "OrgAMSP auditor");
    if (target === "ledger") {
      await new AuditReader(peer).probe();
      console.log("LEDGER_OK", "ListRecords(Order) 可读，尚未验收具体订单");
    }
    if (target === "grant") {
      const result = await new AuditReader(peer).inspectGrant(process.argv[3]!);
      console.log("GRANT_OK", JSON.stringify(result));
    }
    if (target === "order") {
      const data = await new AuditReader(peer).audit(process.argv[3]!);
      const { order, source, missing, history } = data;
      console.log("ORDER_TRACE", JSON.stringify({
        orderId: order.orderId, status: order.status, amount: order.amount, source, missing,
        histories: Object.fromEntries(history.map(group => [group.type, group.items.length])),
        consumeTxId: data.execution?.consumeTxId, confirmTxId: order.supplierConfirmation?.confirmTxId,
      }));
      if (!confirmedTrace(data)) throw new AuditError("INVALID_STATE", "CONFIRMED_HISTORY_REQUIRED");
      console.log("ORDER_OK", "已确认订单及五类历史核对通过");
    }
  } finally {
    peer.close();
  }
}

main().catch(error => {
  console.error("CHECK_FAILED", error instanceof AuditError ? error.diagnostic : "GATEWAY_START_FAILED");
  process.exitCode = 1;
});
