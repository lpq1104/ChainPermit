import { AuditError } from "./contract.ts";
import { readProfile } from "./profile.ts";
import { AuditReader } from "./reader.ts";

async function main() {
  const target = process.argv[2];
  if (!["profile", "identity", "ledger", "grant"].includes(target ?? "")) throw new AuditError("INVALID_ARGUMENT");
  if (target === "grant" && !process.argv[3]) throw new AuditError("INVALID_ARGUMENT");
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
  } finally {
    peer.close();
  }
}

main().catch(error => {
  console.error("CHECK_FAILED", error instanceof AuditError ? error.diagnostic : "GATEWAY_START_FAILED");
  process.exitCode = 1;
});
