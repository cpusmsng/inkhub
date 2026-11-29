import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { CATEGORY_LABEL, type ConnectorRegistry } from '../services/connectors/index.js';
import { GarminError } from '../services/connectors/garmin-client.js';
import { SecretsError } from '../services/secrets.js';

/**
 * Connectors (admin only): catalog and Garmin Connect. The Garmin password is used only for
 * signing in and is never stored or logged; tokens are in the vault and never go back to the browser.
 * (Google Calendar has its own routes `/api/connectors/google/*` in `calendar.ts`.)
 */

type Guard = (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

const Login = z.object({ email: z.string().trim().min(3).max(200), password: z.string().min(1).max(200) });
const Mfa = z.object({ loginId: z.string().regex(/^[0-9a-f]{32}$/), code: z.string().trim().regex(/^\d{4,10}$/, 'The code has 6 digits') });
const Tokens = z.object({ json: z.string().min(10).max(20_000) });
const Config = z.object({
  personName: z.string().trim().max(20).optional(),
  steps: z.boolean().optional(),
  kids: z.boolean().optional(),
  /** kid id in Garmin Jr. → name in the widget (empty = name from Garmin) */
  kidNames: z.record(z.string().regex(/^\d{1,20}$/), z.string().trim().max(20)).optional(),
});

function fail(reply: FastifyReply, err: unknown) {
  if (err instanceof GarminError || err instanceof SecretsError) return reply.code(err.statusCode).send({ error: err.message, kind: err instanceof GarminError ? err.kind : 'secrets' });
  throw err;
}

export function connectorRoutes(app: FastifyInstance, registry: ConnectorRegistry, admin: Guard, audit: (req: FastifyRequest, action: string, detail: Record<string, unknown>) => void) {
  const garmin = registry.garmin;

  app.get('/api/connectors', { preHandler: admin }, async () => ({ categories: CATEGORY_LABEL, connectors: registry.catalog() }));

  app.get('/api/connectors/garmin', { preHandler: admin }, async () => garmin.view());

  app.post('/api/connectors/garmin/login', { preHandler: admin }, async (req, reply) => {
    const body = Login.parse(req.body);
    try {
      const r = await garmin.login(body.email, body.password);
      if (r.status === 'ok') audit(req, 'connector.garmin.connect', { via: 'password' });
      return r;
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post('/api/connectors/garmin/mfa', { preHandler: admin }, async (req, reply) => {
    const body = Mfa.parse(req.body);
    try {
      const connector = await garmin.verifyMfa(body.loginId, body.code);
      audit(req, 'connector.garmin.connect', { via: 'password+mfa' });
      return { status: 'ok', connector };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post('/api/connectors/garmin/tokens', { preHandler: admin }, async (req, reply) => {
    const body = Tokens.parse(req.body);
    try {
      const connector = await garmin.importTokens(body.json);
      audit(req, 'connector.garmin.connect', { via: 'tokens' });
      return { status: 'ok', connector };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post('/api/connectors/garmin/sync', { preHandler: admin }, async (_req, reply) => {
    try {
      return await garmin.sync();
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post('/api/connectors/garmin/diagnose', { preHandler: admin }, async (_req, reply) => {
    try {
      return { steps: await garmin.diagnoseKids() };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.patch('/api/connectors/garmin', { preHandler: admin }, async (req) => {
    const body = Config.parse(req.body);
    const view = garmin.setConfig(body);
    audit(req, 'connector.garmin.config', body);
    return view;
  });

  app.delete('/api/connectors/garmin', { preHandler: admin }, async (req) => {
    garmin.disconnect();
    audit(req, 'connector.garmin.disconnect', {});
    return { ok: true };
  });
}
