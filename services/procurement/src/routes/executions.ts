import type { FastifyInstance } from "fastify";
import type { ExecutionService } from "../services/executions.js";
export function registerExecutionRoutes(
  app: FastifyInstance,
  service: ExecutionService,
) {
  app.post(
    "/api/v1/executions",
    { config: { roles: ["agent"] } },
    (request, reply) =>
      service.consume(request.body, request.principal!, reply),
  );
  app.get<{ Params: { requestId: string } }>(
    "/api/v1/executions/by-request/:requestId",
    { config: { roles: ["agent"] } },
    async (request) => ({
      ok: true,
      data: await service.byRequest(
        request.params.requestId,
        request.principal!,
      ),
    }),
  );
  app.get<{ Params: { executionId: string } }>(
    "/api/v1/executions/:executionId",
    { config: { roles: ["supervisor", "agent"] } },
    async (request) => ({
      ok: true,
      data: await service.byId(request.params.executionId, request.principal!),
    }),
  );
  app.get<{ Params: { orderId: string } }>(
    "/api/v1/orders/:orderId",
    { config: { roles: ["supervisor", "agent"] } },
    async (request) => ({
      ok: true,
      data: await service.order(request.params.orderId, request.principal!),
    }),
  );
}
