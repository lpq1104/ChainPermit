import { createHash } from "node:crypto";
import { kinds, type Evidence } from "./contract.ts";

export function listEvidence(records: Evidence[]) {
  const registered = records.map((record) => ({
    kind: record.kind,
    evidenceId: record.evidenceId,
    expectedHash: record.sha256,
    registrantIdentity: record.registrantIdentity,
    createTxId: record.createTxId,
    result: "REGISTERED" as const,
  }));
  const missing = kinds
    .filter((kind) => !records.some((record) => record.kind === kind))
    .map((kind) => ({ kind, result: "MISSING" as const, reason: "EVIDENCE_NOT_REGISTERED" }));
  return [...registered, ...missing];
}

// 参考值只取自登记记录。空文件也有摘要，只有省略文件时才缺少实算值。
export function verifyEvidence(evidenceId: string, record: Evidence | null, content?: Uint8Array) {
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
