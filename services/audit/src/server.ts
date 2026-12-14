import { createServer, type IncomingMessage } from "node:http";
import { listEvidence, verifyEvidence } from "./evidence.ts";
import { mockSource, queryAudit } from "./mock.ts";

const MiB = 1024 * 1024;
const verifyPath = "/api/v1/audit/verify-evidence";
const statuses = {
  INVALID_ARGUMENT: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  PAYLOAD_TOO_LARGE: 413,
  INTERNAL_ERROR: 500,
  DEPENDENCY_UNAVAILABLE: 503,
};

class RequestError extends Error {
  constructor(readonly code: keyof typeof statuses) {
    super(code);
  }
}

function businessId(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,96}$/.test(value)) {
    throw new RequestError("INVALID_ARGUMENT");
  }
  return value;
}

async function readUpload(req: IncomingMessage) {
  const mediaType = req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (mediaType !== "application/json") throw new RequestError("INVALID_ARGUMENT");
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 8 * MiB) throw new RequestError("PAYLOAD_TOO_LARGE");
    parts.push(chunk);
  }

  let body: unknown;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts));
    body = JSON.parse(text);
  } catch {
    throw new RequestError("INVALID_ARGUMENT");
  }
  const fields = ["orderId", "evidenceId", "contentBase64"];
  if (!body || typeof body !== "object" || Object.keys(body).some((key) => !fields.includes(key))) {
    throw new RequestError("INVALID_ARGUMENT");
  }
  const input = body as Record<string, unknown>;
  const orderId = businessId(input.orderId);
  const evidenceId = businessId(input.evidenceId);
  const encoded = input.contentBase64;
  if (encoded === undefined) return { orderId, evidenceId, content: undefined };
  if (typeof encoded !== "string") throw new RequestError("INVALID_ARGUMENT");
  const content = Buffer.from(encoded, "base64");
  if (content.length > 5 * MiB) throw new RequestError("PAYLOAD_TOO_LARGE");
  // Buffer 解码会容忍空格、缺失填充和 URL 安全字符，重新编码后严格比较。
  if (content.toString("base64") !== encoded) throw new RequestError("INVALID_ARGUMENT");
  return { orderId, evidenceId, content };
}

export function createAuditServer(env: NodeJS.ProcessEnv) {
  const mode = env.SERVICE_MODE ?? "mock";
  const scenario = env.MOCK_SCENARIO ?? "normal";
  if (mode !== "mock" && mode !== "real") throw new Error("SERVICE_MODE 配置错误");
  if (!["normal", "missing-approval", "unavailable"].includes(scenario)) {
    throw new Error("MOCK_SCENARIO 配置错误");
  }
  const auditor = env.AUDITOR_TOKEN?.trim();
  const supervisor = env.MOCK_SUPERVISOR_TOKEN?.trim();
  if (!auditor || auditor === supervisor) throw new Error("请配置独立的 AUDITOR_TOKEN");
  const origins = (env.CORS_ALLOWED_ORIGINS ?? "http://localhost:5173")
    .split(",").map((origin) => origin.trim());
  // D2 仅提供模拟账本。真实适配器就绪前，real 模式必须明确返回依赖不可用。
  const available = mode === "mock" && scenario !== "unavailable";
  const dependencies = {
    fabric: { status: "NOT_CONFIGURED" },
    ...(mode === "mock" && { mockLedger: { status: available ? "UP" : "DOWN" } }),
  };

  return createServer(async (req, res) => {
    const origin = req.headers.origin;
    res.setHeader("Vary", "Origin");
    if (origin && origins.includes(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }
    function reply(status: number, body: object) {
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify({ ...body, meta: { mode } }));
    }
    function fail(code: keyof typeof statuses, data?: object) {
      reply(statuses[code], {
        ok: false,
        error: { code, message: code, retryable: code === "DEPENDENCY_UNAVAILABLE" },
        data,
      });
    }
    try {
      const [path, query] = (req.url ?? "").split("?");
      const health = req.method === "GET" && path === "/health";
      if (!health) {
        const token = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization ?? "")?.[1];
        if (token && token === supervisor) throw new RequestError("FORBIDDEN");
        if (!token || token !== auditor) throw new RequestError("UNAUTHENTICATED");
      }
      const identityHeaders = ["x-role", "x-identity", "x-signer", "x-org-id", "x-caller-identity"];
      if (identityHeaders.some((name) => name in req.headers)) throw new RequestError("FORBIDDEN");
      const length = Number(req.headers["content-length"] ?? 0);
      const verify = req.method === "POST" && path === verifyPath;
      if (length > (verify ? 8 : 1) * MiB) throw new RequestError("PAYLOAD_TOO_LARGE");
      if (!path || query !== undefined ||
          (req.method === "GET" && (length > 0 || req.headers["transfer-encoding"]))) {
        throw new RequestError("INVALID_ARGUMENT");
      }
      if (health) {
        const data = { service: "audit", mode, dependencies };
        if (!available) return fail("DEPENDENCY_UNAVAILABLE", data);
        return reply(200, { ok: true, data });
      }
      if (!available) throw new RequestError("DEPENDENCY_UNAVAILABLE");
      if (verify) {
        const { orderId, evidenceId, content } = await readUpload(req);
        const data = verifyEvidence(orderId, evidenceId, content);
        if (!data) throw new RequestError("NOT_FOUND");
        return reply(200, { ok: true, data });
      }
      const route = /^\/api\/v1\/audit\/orders\/([^/]+)(\/evidence)?$/.exec(path);
      if (req.method !== "GET" || !route) throw new RequestError("NOT_FOUND");
      const orderId = businessId(route[1]);
      const result = queryAudit(orderId, scenario === "missing-approval");
      if (!result.ok) return reply(404, result);
      if (route[2]) {
        const data = { orderId, items: listEvidence(orderId), source: mockSource() };
        return reply(200, { ok: true, data });
      }
      reply(200, result);
    } catch (error) {
      req.resume();
      fail(error instanceof RequestError ? error.code : "INTERNAL_ERROR");
    }
  });
}
