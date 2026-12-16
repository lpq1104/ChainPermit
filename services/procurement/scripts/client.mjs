import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig } from "../dist/src/config.js";

export function client(env = process.env) {
  const config = loadConfig(env);
  const base = new URL(
    env.PROCUREMENT_BASE_URL || `http://127.0.0.1:${config.port}`,
  );
  if (
    !["http:", "https:"].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.pathname !== "/" ||
    base.search ||
    base.hash
  )
    throw new Error("CLIENT_ORIGIN_INVALID");
  const sessions = new Map(
    ["supervisor", "agent"].map((role) => [
      role,
      config.sessions.find((s) =>
        role === "agent"
          ? s.identityAlias === config.defaultAgentAlias
          : s.role === role,
      ),
    ]),
  );
  if ([...sessions.values()].some((s) => !s))
    throw new Error("CLIENT_SESSIONS_MISSING");
  const secrets = config.sessions
    .map((s) => s.token)
    .concat(env.SUPPLIER_AGENT_TOKEN || [])
    .filter(Boolean);
  const redact = (value) => {
    let output = JSON.stringify(value, null, 2);
    for (const secret of secrets)
      output = output.replaceAll(secret, "[REDACTED]");
    return output;
  };
  async function request(role, method, path, payload) {
    if (
      !sessions.has(role) ||
      !["GET", "POST"].includes(method) ||
      !/^\/(?:health|api\/v1\/[A-Za-z0-9/_-]+)$/.test(path)
    )
      throw new Error("CLIENT_ARGUMENT_INVALID");
    try {
      const response = await fetch(new URL(path, base), {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(120000),
        headers:
          path === "/health"
            ? {}
            : {
                authorization: `Bearer ${sessions.get(role).token}`,
                "content-type": "application/json",
              },
        ...(method === "POST" ? { body: JSON.stringify(payload ?? {}) } : {}),
      });
      return { status: response.status, body: await response.json() };
    } catch {
      throw new Error("CLIENT_REQUEST_FAILED");
    }
  }
  return { config, base: base.origin, sessions, request, redact };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    const [role, method, path, file, ...extra] = process.argv.slice(2);
    if (extra.length || !role || !method || !path || (method === "GET" && file))
      throw new Error(
        "Usage: npm run call -- supervisor|agent GET|POST /api/v1/path [request.json]",
      );
    const api = client();
    const payload = file ? JSON.parse(readFileSync(file, "utf8")) : undefined;
    const result = await api.request(role, method, path, payload);
    console.info(api.redact(result));
    process.exitCode = result.status === 202 ? 2 : result.status >= 400 ? 1 : 0;
  } catch (error) {
    console.error(
      error.message.startsWith("CLIENT_") || error.message.startsWith("Usage:")
        ? error.message
        : "CLIENT_CONFIGURATION_OR_INPUT_INVALID",
    );
    process.exitCode = 1;
  }
}
