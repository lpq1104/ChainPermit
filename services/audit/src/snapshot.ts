import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { AuditError, requireLedger } from "./contract.ts";
import type { AuditReader } from "./reader.ts";
import { openSession } from "./session.ts";

async function capture(reader: AuditReader, orderId: string, evidenceId?: string, content?: Buffer) {
  const data = await reader.audit(orderId);
  const evidence = await reader.list(orderId);
  const verification = evidenceId ? await reader.verify(orderId, evidenceId, content) : undefined;
  if (verification) {
    const registered = evidence.items.find(item =>
      item.result === "REGISTERED" && item.evidenceId === evidenceId);
    requireLedger((registered?.result === "REGISTERED" ? registered.expectedHash : undefined)
      === verification.expectedHash);
  }
  return { data, evidence, verification };
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { evidence: { type: "string" }, file: { type: "string" } },
  });
  const [orderId] = positionals;
  if (positionals.length !== 1 || !orderId || values.evidence === "" || (values.file !== undefined && !values.evidence)) {
    throw new AuditError("INVALID_ARGUMENT");
  }
  let content: Buffer | undefined;
  if (values.file !== undefined) {
    const stat = statSync(values.file);
    if (!stat.isFile()) throw new AuditError("INVALID_ARGUMENT");
    if (stat.size > 5 * 1024 * 1024) throw new AuditError("PAYLOAD_TOO_LARGE");
    content = readFileSync(values.file);
  }
  const session = openSession(process.env);
  try {
    const report = await capture(await session.reader(), orderId, values.evidence, content);
    const captureId = randomUUID();
    const exported = { schemaVersion: 1, captureId, meta: { mode: session.mode }, ...report };
    const dir = fileURLToPath(new URL("../output", import.meta.url));
    mkdirSync(dir, { recursive: true });
    const path = resolve(dir, session.mode + "-" + captureId + ".json");
    writeFileSync(path, JSON.stringify(exported, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    console.log(path);
  } finally {
    await session.close();
  }
}

main().catch(error => {
  console.error("EXPORT_FAILED", error instanceof AuditError ? error.diagnostic : "CHECK_INPUT_FILE_OR_CONFIG");
  process.exitCode = 1;
});
