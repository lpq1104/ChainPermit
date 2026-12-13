import { readFileSync, statSync } from "node:fs";
import { z } from "zod";
import type { Config } from "../config.js";
import { grantSchema, quoteSchema } from "../domain/inputs.js";
import { AppError, unavailable } from "../errors.js";
import type { createLedgerBoundary } from "../ledger.js";
import type { PlanSources } from "../services/plans.js";

const readModelSchema = z.strictObject({
  schemaVersion: z.literal(1),
  grants: z.array(grantSchema),
  quotes: z.array(quoteSchema),
});
export function createPlanSources(
  config: Config,
  ledger: ReturnType<typeof createLedgerBoundary>,
): PlanSources {
  if (config.mockReadModelPath) {
    if (config.mode !== "mock")
      throw new Error("Mock read model is forbidden in real mode.");
    try {
      if (statSync(config.mockReadModelPath).size > 2 * 1024 * 1024)
        throw new Error("Large fixture.");
      const model = readModelSchema.parse(
        JSON.parse(readFileSync(config.mockReadModelPath, "utf8")),
      );
      if (
        new Set(model.grants.map((g) => g.grantId)).size !==
          model.grants.length ||
        new Set(
          model.quotes.map((q) => JSON.stringify([q.quoteId, q.quoteVersion])),
        ).size !== model.quotes.length
      )
        throw new Error("Duplicate fixture keys.");
      return {
        async getGrant(grantId) {
          const grant = model.grants.find((g) => g.grantId === grantId);
          if (!grant) throw new AppError("NOT_FOUND", "Grant not found.");
          return structuredClone(grant);
        },
        async getQuote(quoteId, version) {
          const quote = model.quotes.find(
            (q) => q.quoteId === quoteId && q.quoteVersion === version,
          );
          if (!quote)
            throw new AppError("NOT_FOUND", "Quote version not found.");
          return structuredClone(quote);
        },
      };
    } catch {
      throw new Error("Invalid mock read model configuration.");
    }
  }
  return {
    async getGrant(grantId, identity) {
      if (identity.role !== "agent")
        throw new AppError("FORBIDDEN", "Agent identity required.");
      const raw = await ledger.agent.evaluate(
        { ...identity, role: "agent" },
        "QueryGrant",
        { grantId },
      );
      const result = grantSchema.safeParse(raw);
      if (!result.success)
        throw new AppError(
          "DEPENDENCY_UNAVAILABLE",
          "Invalid Grant response.",
          true,
        );
      return result.data;
    },
    async getQuote(quoteId, version) {
      if (!config.supplierBaseUrl || !config.supplierAgentToken)
        return unavailable();
      try {
        const url = new URL(
          "/api/v1/quotes/" + encodeURIComponent(quoteId),
          config.supplierBaseUrl,
        );
        url.searchParams.set("version", version);
        const response = await fetch(url, {
          headers: { Authorization: "Bearer " + config.supplierAgentToken },
          signal: AbortSignal.timeout(config.supplierTimeoutMs),
          redirect: "error",
        });
        if (response.status === 404) {
          await response.body?.cancel();
          throw new AppError("NOT_FOUND", "Quote version not found.");
        }
        if (
          response.status !== 200 ||
          !response.headers.get("content-type")?.includes("application/json")
        ) {
          await response.body?.cancel();
          throw new Error("Invalid supplier response.");
        }
        const reader = response.body?.getReader();
        if (!reader) throw new Error("Missing response body.");
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > 1024 * 1024)
              throw new Error("Supplier response too large.");
            chunks.push(value);
          }
        } finally {
          await reader.cancel();
        }
        const envelope = z
          .object({
            ok: z.literal(true),
            data: quoteSchema,
            meta: z.object({ mode: z.enum(["mock", "real"]) }).optional(),
          })
          .parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        if (config.mode === "real" && envelope.meta?.mode === "mock")
          throw new Error("Mock supplier in real mode.");
        if (
          envelope.data.quoteId !== quoteId ||
          envelope.data.quoteVersion !== version
        )
          throw new Error("Wrong quote version.");
        return envelope.data;
      } catch (error) {
        if (error instanceof AppError && error.code === "NOT_FOUND")
          throw error;
        throw new AppError(
          "DEPENDENCY_UNAVAILABLE",
          "Supplier quote lookup failed.",
          true,
        );
      }
    },
  };
}
