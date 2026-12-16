import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { businessId, parseInput } from "../domain/inputs.js";
import type { AuthorizationService } from "../services/authorization.js";
export function registerAuthorizationRoutes(
  app: FastifyInstance,
  service: AuthorizationService,
) {
  app.post(
    "/api/v1/approvals",
    { config: { roles: ["supervisor"] } },
    async (request, reply) => {
      const input = parseInput(
        z.strictObject({ approvalId: businessId, planId: businessId }),
        request.body,
      );
      return service.approve(
        input.planId,
        input.approvalId,
        request.principal!,
        reply,
      );
    },
  );
  app.get<{ Params: { approvalId: string } }>(
    "/api/v1/approvals/:approvalId",
    { config: { roles: ["supervisor", "agent"] } },
    async (request) => ({
      ok: true,
      data: await service.approval(
        request.params.approvalId,
        request.principal!,
      ),
    }),
  );
  app.post<{ Params: { approvalId: string } }>(
    "/api/v1/approvals/:approvalId/permit",
    { config: { roles: ["supervisor"] } },
    async (request, reply) => {
      parseInput(z.strictObject({}), request.body ?? {});
      return service.issue(
        request.params.approvalId,
        request.principal!,
        reply,
      );
    },
  );
  app.get<{ Params: { approvalId: string } }>(
    "/api/v1/approvals/:approvalId/permit",
    { config: { roles: ["supervisor", "agent"] } },
    async (request) => ({
      ok: true,
      data: await service.approvalPermit(
        request.params.approvalId,
        request.principal!,
      ),
    }),
  );
  app.get<{ Params: { permitId: string } }>(
    "/api/v1/permits/:permitId",
    { config: { roles: ["supervisor", "agent"] } },
    async (request) => ({
      ok: true,
      data: await service.permit(request.params.permitId, request.principal!),
    }),
  );
  app.post<{ Params: { permitId: string } }>(
    "/api/v1/permits/:permitId/revoke",
    { config: { roles: ["supervisor"] } },
    async (request, reply) => {
      parseInput(z.strictObject({}), request.body ?? {});
      return service.revoke(request.params.permitId, request.principal!, reply);
    },
  );
}
