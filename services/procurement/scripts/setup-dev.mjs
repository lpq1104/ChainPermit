import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const sessions = ["supervisor", "agent"].map((role) => ({
  token: randomBytes(32).toString("hex"),
  role,
  organization: "OrgP",
  identityAlias: role === "agent" ? "orgp-agent-01" : "orgp-supervisor",
  canonicalIdentity:
    role === "agent" ? "mock:orgp-agent-01" : "mock:orgp-supervisor",
}));

try {
  writeFileSync(
    fileURLToPath(new URL("../.env", import.meta.url)),
    [
      "HOST=127.0.0.1",
      "PORT=3101",
      "SERVICE_MODE=mock",
      "DATABASE_PATH=./data/procurement.sqlite",
      "DEFAULT_AGENT_ALIAS=orgp-agent-01",
      "CORS_ALLOWED_ORIGINS=http://localhost:5173",
      "COMMIT_WAIT_MS=10000",
      `AUTH_SESSIONS_JSON='${JSON.stringify(sessions)}'`,
      "",
    ].join("\n"),
    { flag: "wx", mode: 0o600 },
  );
  console.info(
    "Created local .env with random mock credentials. Tokens were not printed.",
  );
} catch (error) {
  if (error.code === "EEXIST") {
    console.error(".env already exists; left unchanged.");
  } else {
    console.error("Cannot create local .env. Check directory permissions.");
  }
  process.exitCode = 1;
}
