import { resolve } from "node:path";
import { z } from "zod";

export const sessionSchema = z.strictObject({
  token: z
    .string()
    .min(32)
    .max(256)
    .regex(/^[A-Za-z0-9_-]+$/),
  role: z.enum(["supervisor", "agent"]),
  organization: z.literal("OrgP"),
  identityAlias: z.string().regex(/^[A-Za-z0-9_-]{1,96}$/),
  canonicalIdentity: z.string().min(1).max(4096),
});

export type Session = z.infer<typeof sessionSchema>;
export type Role = Session["role"];
export type Principal = Omit<Session, "token">;
export interface Config {
  host: string;
  port: number;
  mode: "mock" | "real";
  databasePath: string;
  defaultAgentAlias: string;
  corsOrigins: string[];
  commitWaitMs: number;
  sessions: Session[];
  mockReadModelPath?: string;
  supplierBaseUrl?: string;
  supplierAgentToken?: string;
  supplierTimeoutMs: number;
  orgpConnectionProfile?: string;
  recoveryIntervalMs: number;
  recoveryBatchSize: number;
}

function integer(value: string, min: number, max: number): number {
  if (!/^\d+$/.test(value)) throw new Error("Invalid numeric configuration.");
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error("Numeric configuration out of range.");
  }
  return parsed;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Never include environment values or Zod issue inputs in startup errors.
  try {
    const mode = z.enum(["mock", "real"]).parse(env.SERVICE_MODE ?? "mock");
    const sessions = z
      .array(sessionSchema)
      .min(2)
      .max(100)
      .parse(JSON.parse(env.AUTH_SESSIONS_JSON ?? ""));
    for (const key of [
      "token",
      "identityAlias",
      "canonicalIdentity",
    ] as const) {
      if (new Set(sessions.map((s) => s[key])).size !== sessions.length) {
        throw new Error("Duplicate identity configuration.");
      }
    }
    if (sessions.some((s) => /REPLACE|CHANGE_ME|PLACEHOLDER/i.test(s.token))) {
      throw new Error("Placeholder credentials.");
    }
    if (
      mode === "real" &&
      sessions.some((s) => s.canonicalIdentity.startsWith("mock:"))
    ) {
      throw new Error("Mock identity in real mode.");
    }
    const defaultAgentAlias = env.DEFAULT_AGENT_ALIAS ?? "orgp-agent-01";
    if (
      !sessions.some((s) => s.role === "supervisor") ||
      !sessions.some(
        (s) => s.role === "agent" && s.identityAlias === defaultAgentAlias,
      )
    ) {
      throw new Error("Missing supervisor or bound default agent.");
    }
    const corsOrigins = (env.CORS_ALLOWED_ORIGINS ?? "http://localhost:5173")
      .split(",")
      .map((s) => s.trim());
    if (
      corsOrigins.some((s) => {
        const url = new URL(s);
        return !["http:", "https:"].includes(url.protocol) || url.origin !== s;
      })
    )
      throw new Error("Invalid CORS origin.");
    const databasePath = env.DATABASE_PATH ?? "./data/procurement.sqlite";
    if (!databasePath.trim() || databasePath === ":memory:") {
      throw new Error("Server requires file-backed persistence.");
    }
    const mockReadModelPath = env.MOCK_READ_MODEL_PATH?.trim();
    const orgpConnectionProfile = env.ORGP_CONNECTION_PROFILE?.trim();
    if (orgpConnectionProfile && mode !== "real")
      throw new Error("OrgP credentials require real mode.");
    if (mode === "real" && mockReadModelPath)
      throw new Error("Mock source in real mode.");
    const supplierBaseUrl = env.SUPPLIER_BASE_URL?.trim();
    const supplierAgentToken = env.SUPPLIER_AGENT_TOKEN?.trim();
    if (mockReadModelPath && supplierBaseUrl)
      throw new Error("Choose one plan validation source mode.");
    if (supplierBaseUrl) {
      const url = new URL(supplierBaseUrl);
      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        !["", "/"].includes(url.pathname)
      )
        throw new Error("Invalid supplier URL.");
    }
    if (Boolean(supplierBaseUrl) !== Boolean(supplierAgentToken))
      throw new Error("Incomplete supplier configuration.");
    if (supplierAgentToken) {
      sessionSchema.shape.token.parse(supplierAgentToken);
      if (/REPLACE|CHANGE_ME|PLACEHOLDER/i.test(supplierAgentToken))
        throw new Error("Placeholder supplier token.");
    }
    return {
      ...(orgpConnectionProfile
        ? { orgpConnectionProfile: resolve(orgpConnectionProfile) }
        : {}),
      ...(mockReadModelPath
        ? { mockReadModelPath: resolve(mockReadModelPath) }
        : {}),
      ...(supplierBaseUrl
        ? { supplierBaseUrl: new URL(supplierBaseUrl).origin }
        : {}),
      ...(supplierAgentToken ? { supplierAgentToken } : {}),
      supplierTimeoutMs: integer(env.SUPPLIER_TIMEOUT_MS ?? "5000", 100, 30000),
      recoveryIntervalMs: integer(
        env.RECOVERY_INTERVAL_MS ?? "2000",
        100,
        60000,
      ),
      recoveryBatchSize: integer(env.RECOVERY_BATCH_SIZE ?? "20", 1, 100),
      host: z
        .string()
        .min(1)
        .parse(env.HOST ?? "127.0.0.1"),
      port: integer(env.PORT ?? "3101", 1, 65535),
      mode,
      databasePath: resolve(databasePath),
      defaultAgentAlias,
      corsOrigins,
      commitWaitMs: integer(env.COMMIT_WAIT_MS ?? "10000", 100, 120000),
      sessions,
    };
  } catch {
    throw new Error(
      "Invalid procurement configuration. Check .env.example; no values were logged.",
    );
  }
}
