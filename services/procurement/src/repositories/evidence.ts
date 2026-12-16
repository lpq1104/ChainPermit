import type { DatabaseSync } from "node:sqlite";
import { AppError } from "../errors.js";
import {
  bytesHash,
  MAX_EVIDENCE_BYTES,
  evidenceInputSchema,
  type EvidenceInput,
} from "../domain/evidence.js";

export class EvidenceRepository {
  constructor(private readonly db: DatabaseSync) {}
  find(evidenceId: string) {
    const row = this.db
      .prepare("SELECT * FROM evidence_files WHERE evidence_id=?")
      .get(evidenceId);
    if (!row) throw new AppError("NOT_FOUND", "Evidence content not found.");
    if (!(row.content instanceof Uint8Array))
      throw new AppError(
        "DEPENDENCY_UNAVAILABLE",
        "Invalid evidence storage.",
        true,
      );
    const input = evidenceInputSchema.safeParse({
      evidenceId: row.evidence_id,
      orderId: row.order_id,
      kind: row.kind,
      sha256: row.sha256,
    });
    if (!input.success)
      throw new AppError(
        "DEPENDENCY_UNAVAILABLE",
        "Invalid evidence metadata.",
        true,
      );
    return {
      ...input.data,
      ownerIdentity: String(row.owner_identity),
      content: Buffer.from(row.content),
    };
  }
  verified(evidenceId: string) {
    const file = this.find(evidenceId);
    if (
      file.content.length > MAX_EVIDENCE_BYTES ||
      bytesHash(file.content) !== file.sha256
    )
      throw new AppError(
        "DEPENDENCY_UNAVAILABLE",
        "Stored evidence integrity check failed.",
        true,
      );
    return file;
  }
  save(input: EvidenceInput, ownerIdentity: string, content: Buffer) {
    if (
      content.length > MAX_EVIDENCE_BYTES ||
      bytesHash(content) !== input.sha256
    )
      throw new AppError(
        "INVALID_ARGUMENT",
        "Evidence bytes do not match metadata.",
      );
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db
        .prepare("SELECT evidence_id FROM evidence_files WHERE evidence_id=?")
        .get(input.evidenceId);
      if (existing) {
        const file = this.verified(input.evidenceId);
        if (file.ownerIdentity !== ownerIdentity)
          throw new AppError("NOT_FOUND", "Evidence content not found.");
        if (
          file.orderId !== input.orderId ||
          file.kind !== input.kind ||
          file.sha256 !== input.sha256 ||
          !file.content.equals(content)
        )
          throw new AppError(
            "IDEMPOTENCY_CONFLICT",
            "Evidence ID is bound to different bytes or metadata.",
          );
      } else
        this.db
          .prepare("INSERT INTO evidence_files VALUES(?,?,?,?,?,?,?)")
          .run(
            input.evidenceId,
            input.orderId,
            input.kind,
            input.sha256,
            ownerIdentity,
            content,
            new Date().toISOString(),
          );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
