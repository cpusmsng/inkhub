import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { PaletteColor } from '@inkhub/protocol';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import { CalendarError, WINDOW_DAYS, type CalendarService } from '../services/calendar.js';
import { SecretsError } from '../services/secrets.js';

/**
 * Calendar: source management (admin only), the Google OAuth connector and data for
 * picking a calendar and the widget preview (everyone logged in). Secrets (ICS address, tokens)
 * are never returned – a source shows only `urlHint` (scheme and host).
 */

type Guard = (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

const SourceId = z.object({ id: z.string().regex(/^(ics|g)_[0-9a-f]{12}$/) });
const Name = z.string().trim().min(1).max(80);
const IcsBody = z.object({ name: Name, url: z.string().trim().min(8).max(2000), color: PaletteColor.default('blue') });
const PatchBody = z.object({
  name: Name.optional(),
  url: z.string().trim().min(8).max(2000).optional(),
  calendars: z
    .array(z.object({ calendarId: z.string().min(1).max(300), enabled: z.boolean().optional(), name: z.string().trim().min(1).max(40).optional(), color: PaletteColor.optional() }))
    .max(200)
    .optional(),
});
const CallbackQuery = z.object({ code: z.string().max(2000).optional(), state: z.string().max(200).optional(), error: z.string().max(200).optional() });

/** web page after returning from Google (hash routing in apps/web) */
const WEB_CALENDAR = '/#calendar';

function actorOf(req: FastifyRequest): string {
  return req.user?.email || req.user?.name || '?';
}

function fail(reply: FastifyReply, err: unknown) {
  if (err instanceof CalendarError || err instanceof SecretsError) return reply.code(err.statusCode).send({ error: err.message });
  throw err;
}

export function calendarRoutes(app: FastifyInstance, _db: Db, service: CalendarService, auth: Guard, admin: Guard, config: Config) {
  // ── source management (admin) ──────────────────────────────────────────────
  app.get('/api/calendar/sources', { preHandler: admin }, async () => ({
    secretsReady: service.secrets.available,
    googleReady: service.googleConfigured,
    redirectUri: config.google?.redirectUri ?? null,
    sources: service.sources(),
  }));

  app.post('/api/calendar/sources/ics', { preHandler: admin }, async (req, reply) => {
    const body = IcsBody.parse(req.body);
    try {
      return reply.code(201).send(await service.addIcs(body, actorOf(req)));
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.patch('/api/calendar/sources/:id', { preHandler: admin }, async (req, reply) => {
    const { id } = SourceId.parse(req.params);
    try {
      return { source: await service.update(id, PatchBody.parse(req.body)) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.delete('/api/calendar/sources/:id', { preHandler: admin }, async (req, reply) => {
    const { id } = SourceId.parse(req.params);
    if (!(await service.remove(id))) return reply.code(404).send({ error: 'Source not found' });
    return { ok: true };
  });

  app.post('/api/calendar/sources/:id/sync', { preHandler: admin }, async (req, reply) => {
    const { id } = SourceId.parse(req.params);
    try {
      const result = await service.syncSource(id);
      return { result, source: service.source(id) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // ── Google OAuth (admin; the callback runs under login as a normal browser navigation) ──
  app.get('/api/connectors/google/start', { preHandler: admin }, async (req, reply) => {
    const { source } = z.object({ source: z.string().max(40).optional() }).parse(req.query);
    try {
      const hint = source ? (service.source(source)?.account ?? null) : null;
      return reply.redirect(service.googleAuthUrl(actorOf(req), hint));
    } catch (err) {
      if (err instanceof CalendarError || err instanceof SecretsError) return reply.redirect(`${WEB_CALENDAR}/google-error/${encodeURIComponent(err.message)}`);
      throw err;
    }
  });

  app.get('/api/connectors/google/callback', { preHandler: admin }, async (req, reply) => {
    const q = CallbackQuery.parse(req.query);
    try {
      const r = await service.googleCallback(q, actorOf(req));
      req.log.info({ sourceId: r.sourceId, created: r.created }, 'google: account connected');
      return reply.redirect(`${WEB_CALENDAR}/google-ok/${encodeURIComponent(r.sourceId)}`);
    } catch (err) {
      if (err instanceof CalendarError || err instanceof SecretsError) {
        // the message also goes to the log so it can be found later (docker logs eink-server)
        req.log.warn({ err: err.message }, 'google: connection failed');
        return reply.redirect(`${WEB_CALENDAR}/google-error/${encodeURIComponent(err.message)}`);
      }
      throw err;
    }
  });

  // ── for everyone logged in: calendar picker and preview ────────────────────
  app.get('/api/calendar/calendars', { preHandler: auth }, async () => ({ calendars: service.calendars() }));

  app.get('/api/calendar/events', { preHandler: auth }, async (req) => {
    const { days } = z.object({ days: z.coerce.number().int().min(1).max(WINDOW_DAYS).default(WINDOW_DAYS) }).parse(req.query);
    return service.data(days);
  });
}
