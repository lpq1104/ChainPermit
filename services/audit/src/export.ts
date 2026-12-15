import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ledger from "../fixtures/ledger.json" with { type: "json" };
import { evidenceSchema } from "./contract.ts";
import { verifyEvidence } from "./evidence.ts";
import { mockAuditOrder } from "./mock.ts";

const moduleRoot = fileURLToPath(new URL("../", import.meta.url));

function readQuote(scenario: string) {
  try {
    return readFileSync(join(moduleRoot, "fixtures", scenario, "quote.json"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function exportSamples(reference: string) {
  const audit = mockAuditOrder(reference);
  if (!audit.ok) {
    console.error(audit.error.code, audit.error.message);
    process.exitCode = 1;
    return;
  }
  const { order } = audit.data;
  const { evidenceId, kind, registrantIdentity, createTxId } = ledger.evidence;
  const reports = ["original", "changed", "missing"].map((scenario) => {
    const verification = verifyEvidence(evidenceId, evidenceSchema.parse(ledger.evidence), readQuote(scenario));
    return {
      ...audit,
      caseId: ledger.caseId,
      scenario,
      evidence: {
        kind,
        registrantIdentity,
        createTxId,
        algorithm: "SHA-256",
        quoteId: order.planSnapshot.quoteId,
        quoteVersion: order.planSnapshot.quoteVersion,
        ...verification,
      },
    };
  });

  const output = join(moduleRoot, "output");
  mkdirSync(output, { recursive: true });
  for (const report of reports) {
    const name = `${ledger.caseId}-${report.scenario}.json`;
    const destination = join(output, name);
    const temp = join(output, randomUUID() + ".tmp");
    try {
      writeFileSync(temp, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
      renameSync(temp, destination);
    } finally {
      rmSync(temp, { force: true });
    }
    console.log("mock", name, report.evidence.result, report.evidence.reason ?? "");
  }
}

if (process.env.SERVICE_MODE && process.env.SERVICE_MODE !== "mock") {
  console.error("仅供 mock 样例。真实导出请使用 npm run snapshot -- 订单号");
  process.exitCode = 1;
} else {
  exportSamples(process.argv[2] ?? ledger.caseId);
}
