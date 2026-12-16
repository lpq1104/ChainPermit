import Fastify from "fastify";
import cors from "@fastify/cors";
import { z } from "zod";
import type { Config, Principal, Role } from "./config.js";
import { createAuthenticator, requireRole } from "./auth.js";
import { AppError } from "./errors.js";
import { createLedgerBoundary } from "./ledger.js";
import { bindStorageMode, openStorage, claimStorage } from "./storage.js";
import { RecoveryCoordinator } from "./services/recovery.js";
import { grantSchema } from "./domain/inputs.js";
import { fingerprint } from "./operations.js";
import { OperationRepository } from "./operations.js";
import { InputRepository } from "./repositories/inputs.js";
import { ApprovalRepository } from "./repositories/approvals.js";
import { PlanService } from "./services/plans.js";
import { createPlanSources } from "./integrations/plan-sources.js";
import { registerInputRoutes } from "./routes/inputs.js";
import { registerGrantRoutes } from "./routes/grants.js";
import { registerAuthorizationRoutes } from "./routes/authorization.js";
import { AuthorizationService } from "./services/authorization.js";
import { ExecutionService } from "./services/executions.js";
import { registerExecutionRoutes } from "./routes/executions.js";
import { EvidenceRepository } from "./repositories/evidence.js";
import { EvidenceService } from "./services/evidence.js";
import { registerEvidenceRoutes } from "./routes/evidence.js";

declare module "fastify" {
  interface FastifyRequest {
    principal: Principal | null;
  }
  interface FastifyContextConfig {
    roles?: readonly Role[];
  }
}

export async function buildApp(config: Config) {
  const app = Fastify({
    logger: false,
    requestIdHeader: false,
    bodyLimit: 1024 * 1024,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
  });
  const db = openStorage(config.databasePath);
  let releaseStorage: (() => void) | undefined;
  let recovery: RecoveryCoordinator | undefined;
  let sources: ReturnType<typeof createPlanSources>;
  const ledger = createLedgerBoundary(config);
  try {
    releaseStorage = claimStorage(db);
    bindStorageMode(db, config.mode);
    sources = createPlanSources(config, ledger);
  } catch (error) {
    ledger.close();
    releaseStorage?.();
    db.close();
    throw error;
  }
  app.addHook("onClose", async () => {
    const stopped = recovery?.stop();
    ledger.close();
    await stopped;
    releaseStorage?.();
    db.close();
  });
  const operations = new OperationRepository(db);
  operations.recoverInterrupted();
  const inputs = new InputRepository(db);
  const approvals = new ApprovalRepository(db, inputs, operations);
  const plans = new PlanService(inputs, sources);
  const authenticate = createAuthenticator(config.sessions);
  app.decorateRequest("principal", null);
  await app.register(cors, {
    origin: config.corsOrigins,
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Authorization", "Content-Type"],
    credentials: false,
  });

  app.addHook("onRequest", async (request) => {
    if (request.method === "OPTIONS") return;
    const isHealth =
      request.routeOptions.url === "/health" && request.method === "GET";
    if (!isHealth)
      request.principal = authenticate(request.headers.authorization);
    if (
      Object.keys(request.headers).some((h) =>
        ["x-role", "x-identity", "x-org-id"].includes(h),
      )
    ) {
      throw new AppError(
        "INVALID_ARGUMENT",
        "Caller-controlled identity headers are not supported.",
      );
    }
    if (
      request.method === "GET" &&
      (Number(request.headers["content-length"] ?? 0) > 0 ||
        request.headers["transfer-encoding"])
    ) {
      throw new AppError(
        "INVALID_ARGUMENT",
        "GET requests must not contain a body.",
      );
    }
    if (request.principal && request.routeOptions.config.roles) {
      requireRole(request.principal, request.routeOptions.config.roles);
    }
  });
  app.addHook("preValidation", async (request) => {
    if (request.method === "OPTIONS") return;
    if (Object.keys(request.query as object).length) {
      throw new AppError("INVALID_ARGUMENT", "Unknown query parameters.");
    }
    const params = request.params as Record<string, string>;
    if (
      request.routeOptions.url?.startsWith("/api/v1/") &&
      Object.values(params).some(
        (value) => !/^[A-Za-z0-9_-]{1,96}$/.test(value),
      )
    ) {
      throw new AppError("INVALID_ARGUMENT", "Invalid business ID.");
    }
    if (request.method === "GET" && request.body !== undefined) {
      throw new AppError(
        "INVALID_ARGUMENT",
        "GET requests must not contain a body.",
      );
    }
  });

  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("cache-control", "no-store");
    reply.header("x-content-type-options", "nosniff");
    if (config.mode !== "mock" || typeof payload !== "string") return payload;
    if (
      !reply.getHeader("content-type")?.toString().includes("application/json")
    )
      return payload;
    const value: unknown = JSON.parse(payload);
    if (value && typeof value === "object") {
      return JSON.stringify({ ...value, meta: { mode: "mock" } });
    }
    return payload;
  });

  app.setErrorHandler((error, request, reply) => {
    const raw = error as {
      code?: string;
      statusCode?: number;
      validation?: unknown;
    };
    let safe: AppError;
    if (error instanceof AppError) safe = error;
    else if (raw.statusCode === 413)
      safe = new AppError("PAYLOAD_TOO_LARGE", "Request body too large.");
    else if (
      raw.validation ||
      raw.statusCode === 400 ||
      raw.statusCode === 415
    ) {
      safe = new AppError(
        "INVALID_ARGUMENT",
        "Invalid request body or content type.",
      );
    } else {
      safe = new AppError("INTERNAL_ERROR", "Internal service error.");
      // Deliberately exclude request headers, bodies, URLs and original errors.
      console.error(
        JSON.stringify({
          event: "request_failed",
          requestId: request.id,
          code: safe.code,
        }),
      );
    }
    reply.code(safe.statusCode).send({
      ok: false,
      error: {
        code: safe.code,
        message: safe.message,
        retryable: safe.retryable,
      },
    });
  });
  app.setNotFoundHandler(async () => {
    throw new AppError("NOT_FOUND", "Route not found.");
  });

  app.get("/health", async (_request, reply) => {
    let databaseUp = true;
    try {
      db.prepare("SELECT 1").get();
    } catch {
      databaseUp = false;
    }
    const data = {
      service: "procurement",
      mode: config.mode,
      dependencies: {
        database: { status: databaseUp ? "UP" : "DOWN" },
        fabric: await ledger.probe(),
      },
    };
    // In mock mode this probes only local foundation readiness; Fabric stays
    // visibly NOT_CONFIGURED. Real mode cannot pass without the real Gateway.
    if (
      !databaseUp ||
      (config.mode === "real" && data.dependencies.fabric.status !== "UP")
    ) {
      return reply.code(503).send({
        ok: false,
        data,
        error: {
          code: "DEPENDENCY_UNAVAILABLE",
          message: "A required dependency is unavailable.",
          retryable: true,
        },
      });
    }
    return { ok: true, data };
  });

  app.get("/api/v1/operations/:operationId", async (request) => {
    const { operationId } = z
      .object({ operationId: z.string() })
      .parse(request.params);
    return {
      ok: true,
      data: await recovery!.refreshOwned(operationId, request.principal!),
    };
  });

  const authorization = new AuthorizationService(
    config,
    ledger,
    inputs,
    approvals,
    operations,
  );
  registerInputRoutes(app, config, inputs, plans, authorization);
  registerGrantRoutes(app, inputs, operations, ledger);
  registerAuthorizationRoutes(app, authorization);
  const executions = new ExecutionService(
    ledger,
    operations,
    inputs,
    authorization,
  );
  registerExecutionRoutes(app, executions);
  const evidence = new EvidenceService(
    ledger,
    operations,
    new EvidenceRepository(db),
    inputs,
    executions,
  );
  registerEvidenceRoutes(app, evidence);
  recovery = new RecoveryCoordinator(
    config,
    ledger,
    operations,
    async (record, principal) => {
      const payload = record.payload as Record<string, unknown>;
      if (record.action === "RegisterEvidence") {
        await evidence.recover(payload, principal);
        return;
      }
      if (record.action === "CreateGrant" || record.action === "RevokeGrant") {
        const grantId = String(payload.grantId);
        const task = inputs.getTaskByGrant(grantId, principal);
        const binding = inputs.taskBinding(task.taskId, principal);
        const grant = grantSchema.parse(
          await ledger.supervisor.evaluate(
            { ...principal, role: "supervisor" },
            "QueryGrant",
            { grantId },
          ),
        );
        if (
          grant.grantId !== grantId ||
          grant.taskId !== task.taskId ||
          grant.budgetLimit !== task.budgetLimit ||
          grant.principalId !== binding.ownerIdentity ||
          grant.agentIdentity !== binding.agentIdentity
        )
          throw new Error("grant binding");
        if (record.action === "RevokeGrant" && grant.status !== "Revoked")
          throw new Error("revocation pending");
        if (
          record.action === "CreateGrant" &&
          fingerprint(
            Object.fromEntries(
              Object.keys(payload).map((key) => [key, Reflect.get(grant, key)]),
            ),
          ) !== record.parameterHash
        )
          throw new Error("grant input mismatch");
        return;
      }
      if (record.action === "ConsumePermitAndCreateOrder") {
        await executions.recover(payload, principal);
        return;
      }
      let approvalId: string;
      if (record.action === "RevokePermit") {
        const permit = await authorization.permit(
          String(payload.permitId),
          principal,
        );
        if (permit.status !== "Revoked")
          throw new Error("permit revocation pending");
        approvalId = permit.approvalId;
      } else if (
        record.action === "ApprovePlan" ||
        record.action === "IssuePermit"
      ) {
        approvalId = String(payload.approvalId);
        if (record.action === "IssuePermit")
          await authorization.approvalPermit(approvalId, principal);
      } else throw new Error("unsupported recovery action");
      const plan = approvals.planForApproval(approvalId, principal);
      const repaired = await authorization.plan(plan.planId, principal);
      if (repaired.approvalId !== approvalId || repaired.status !== "Approved")
        throw new Error("approval association pending");
      if (record.action === "IssuePermit" && !repaired.permitId)
        throw new Error("permit association pending");
    },
  );

  try {
    await app.ready();
  } catch (error) {
    await app.close();
    throw error;
  }
  recovery.start();
  return { app, operations, inputs, approvals, recovery };
}
