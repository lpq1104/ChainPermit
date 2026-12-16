import type { FastifyInstance } from "fastify";
import type { EvidenceService } from "../services/evidence.js";
export function registerEvidenceRoutes(
  app: FastifyInstance,
  service: EvidenceService,
) {
  app.post<{ Params: { orderId: string } }>(
    "/api/v1/orders/:orderId/evidence",
    { config: { roles: ["supervisor"] }, bodyLimit: 8 * 1024 * 1024 },
    (request, reply) =>
      service.upload(
        request.params.orderId,
        request.body,
        request.principal!,
        reply,
      ),
  );
  app.get<{ Params: { evidenceId: string } }>(
    "/api/v1/evidence/:evidenceId/content",
    { config: { roles: ["supervisor", "agent"] } },
    async (request) => ({
      ok: true,
      data: await service.download(
        request.params.evidenceId,
        request.principal!,
      ),
    }),
  );
}
