import { createHash } from "node:crypto";
import ledger from "../fixtures/ledger.json" with { type: "json" };

const evidenceKinds = ["QUOTE_SNAPSHOT", "AGENT_TRACE", "EXECUTION_LOG"];
const registrations = [ledger.evidence];

export function listEvidence(orderId: string) {
  const records = registrations.filter((record) => record.orderId === orderId);
  const registered = records.map((record) => ({
    kind: record.kind,
    evidenceId: record.evidenceId,
    expectedHash: record.sha256,
    registrantIdentity: record.registrantIdentity,
    createTxId: record.createTxId,
    result: "REGISTERED",
  }));
  const missing = evidenceKinds
    .filter((kind) => !records.some((record) => record.kind === kind))
    .map((kind) => ({ kind, result: "MISSING", reason: "EVIDENCE_NOT_REGISTERED" }));
  return [...registered, ...missing];
}

// 参考值只取自登记记录。空文件也有摘要，只有省略文件时才缺少实算值。
export function verifyEvidence(orderId: string, evidenceId: string, content?: Uint8Array) {
  const record = registrations.find((entry) => entry.evidenceId === evidenceId);
  if (orderId !== ledger.order.orderId || (record && record.orderId !== orderId)) {
    return null;
  }
  const actualHash = content === undefined
    ? undefined
    : createHash("sha256").update(content).digest("hex");
  if (!record) {
    return { evidenceId, result: "MISSING", reason: "EVIDENCE_NOT_REGISTERED", actualHash };
  }
  const expectedHash = record.sha256;
  if (!actualHash) {
    return { evidenceId, expectedHash, result: "MISSING", reason: "CONTENT_NOT_PROVIDED" };
  }
  return {
    evidenceId,
    expectedHash,
    actualHash,
    result: actualHash === expectedHash ? "MATCH" : "MISMATCH",
  };
}
