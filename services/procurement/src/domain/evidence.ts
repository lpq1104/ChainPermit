import { createHash } from "node:crypto";
import { z } from "zod";
import { businessId } from "./inputs.js";
import { AppError } from "../errors.js";

export const MAX_EVIDENCE_BYTES = 5 * 1024 * 1024;
export const evidenceKind = z.enum([
  "QUOTE_SNAPSHOT",
  "AGENT_TRACE",
  "EXECUTION_LOG",
]);
export const evidenceInputSchema = z.strictObject({
  evidenceId: businessId,
  orderId: businessId,
  kind: evidenceKind,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export const evidenceSchema = z.strictObject({
  ...evidenceInputSchema.shape,
  schemaVersion: z.literal(1),
  registrantIdentity: z.string().min(1),
  createTxId: z.string().min(1),
});
export const uploadSchema = z.strictObject({
  evidenceId: businessId,
  kind: evidenceKind,
  contentBase64: z.string(),
});
export type EvidenceInput = z.infer<typeof evidenceInputSchema>;
export const bytesHash = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

export function decodeEvidence(content: string): Buffer {
  if (content.length > 4 * Math.ceil(MAX_EVIDENCE_BYTES / 3))
    throw new AppError("PAYLOAD_TOO_LARGE", "Evidence exceeds 5 MiB.");
  const padding = content.endsWith("==") ? 2 : content.endsWith("=") ? 1 : 0;
  if (
    content.length % 4 !== 0 ||
    /[^A-Za-z0-9+/=]/.test(content) ||
    content.slice(0, content.length - padding).includes("=")
  )
    throw new AppError(
      "INVALID_ARGUMENT",
      "Evidence must use canonical standard Base64.",
    );
  const bytes = Buffer.from(content, "base64");
  if (bytes.length > MAX_EVIDENCE_BYTES)
    throw new AppError("PAYLOAD_TOO_LARGE", "Evidence exceeds 5 MiB.");
  if (bytes.toString("base64") !== content)
    throw new AppError(
      "INVALID_ARGUMENT",
      "Evidence Base64 padding bits are invalid.",
    );
  return bytes;
}
