import type { FastifyInstance } from "fastify";
import type { Config } from "../config.js";
import { parseInput, taskInputSchema } from "../domain/inputs.js";
import type { InputRepository } from "../repositories/inputs.js";
import type { PlanService } from "../services/plans.js";
import type { AuthorizationService } from "../services/authorization.js";

export function registerInputRoutes(
  app: FastifyInstance,
  config: Config,
  inputs: InputRepository,
  plans: PlanService,
  authorization: AuthorizationService,
): void {
  app.post(
    "/api/v1/tasks",
    { config: { roles: ["supervisor"] } },
    async (request) => {
      const input = parseInput(taskInputSchema, request.body);
      const agent = config.sessions.find(
        (session) =>
          session.identityAlias === config.defaultAgentAlias &&
          session.role === "agent",
      )!;
      const result = inputs.createTask(
        input,
        request.principal!,
        agent.canonicalIdentity,
      );
      return {
        ok: true,
        data: result.data,
        ...(result.replayed ? { replayed: true } : {}),
      };
    },
  );
  app.post<{ Params: { taskId: string } }>(
    "/api/v1/tasks/:taskId/edit",
    { config: { roles: ["supervisor"] } },
    async (request) => ({
      ok: true,
      data: inputs.editTask(request.params.taskId, parseInput(taskInputSchema, request.body), request.principal!),
    }),
  );
  app.post<{ Params: { taskId: string } }>(
    "/api/v1/tasks/:taskId/delete",
    { config: { roles: ["supervisor"] }, schema: { body: { type: "object", maxProperties: 0 } } },
    async (request) => ({
      ok: true,
      data: inputs.deleteTask(request.params.taskId, request.principal!),
    }),
  );
  app.get(
    "/api/v1/tasks",
    { config: { roles: ["supervisor"] } },
    async (request) => ({ ok: true, data: inputs.recentTasks(request.principal!) }),
  );
  app.get<{ Params: { taskId: string } }>(
    "/api/v1/tasks/:taskId",
    { config: { roles: ["supervisor", "agent"] } },
    async (request) => ({
      ok: true,
      data: inputs.getTask(request.params.taskId, request.principal!),
    }),
  );
  app.post(
    "/api/v1/plans",
    { config: { roles: ["agent"] } },
    async (request) => {
      const result = await plans.submit(request.body, request.principal!);
      return {
        ok: true,
        data: await authorization.plan(result.data.planId, request.principal!),
        ...(result.replayed ? { replayed: true } : {}),
      };
    },
  );
  app.get<{ Params: { planId: string } }>(
    "/api/v1/plans/:planId",
    { config: { roles: ["supervisor", "agent"] } },
    async (request) => ({
      ok: true,
      data: await authorization.plan(request.params.planId, request.principal!),
    }),
  );
}
