import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { loadConfig, type Config } from "../src/config.js";

export function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "chainpermit-procurement-"));
  const sessions = [
    {
      token: randomBytes(32).toString("hex"),
      role: "supervisor",
      organization: "OrgP",
      identityAlias: "orgp-supervisor",
      canonicalIdentity: "mock:supervisor",
    },
    {
      token: randomBytes(32).toString("hex"),
      role: "agent",
      organization: "OrgP",
      identityAlias: "orgp-agent-01",
      canonicalIdentity: "mock:agent",
    },
    {
      token: randomBytes(32).toString("hex"),
      role: "supervisor",
      organization: "OrgP",
      identityAlias: "other-supervisor",
      canonicalIdentity: "mock:other",
    },
  ];
  const env = {
    RECOVERY_INTERVAL_MS: "60000",
    AUTH_SESSIONS_JSON: JSON.stringify(sessions),
    DATABASE_PATH: join(directory, "local.sqlite"),
  };
  const config: Config = loadConfig(env);
  const authorization = (index: number) => ({
    authorization: `Bearer ${sessions[index]!.token}`,
  });
  return {
    directory,
    config,
    env,
    sessions,
    authorization,
    cleanup() {
      const target = resolve(directory);
      if (
        dirname(target) !== resolve(tmpdir()) ||
        !basename(target).startsWith("chainpermit-procurement-")
      ) {
        throw new Error("Unsafe test cleanup target.");
      }
      rmSync(target, { recursive: true, force: true });
    },
  };
}
