import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { WarningsService } from '../services/warnings.js';

/**
 * Weather warnings (MeteoAlarm) for the editor: the list of regions to pick in the widget and current data
 * (preview). Rendering for the device goes through `DisplayService` and the service cache, not these routes.
 */

type Guard = (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

export function warningsRoutes(app: FastifyInstance, service: WarningsService, auth: Guard) {
  app.get('/api/warnings/regions', { preHandler: auth }, async () => ({ regions: service.regions() }));

  app.get('/api/warnings', { preHandler: auth }, async (_req, reply) => {
    // first time the editor opens: wait for the download; otherwise from cache (and refresh in the background)
    if (!service.has()) await service.refresh();
    else service.ensure();
    if (!service.has()) return reply.code(502).send({ error: 'MeteoAlarm is not responding' });
    return service.data();
  });
}
