import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { SecretsError } from '../services/secrets.js';
import { CreateSource, CustomSourceService, HOOK_MAX_BYTES, PatchSource, SourceError, TestSource } from '../services/sources.js';
import { SOURCE_TEMPLATES } from '../services/source-templates.js';

/**
 * Custom data sources.
 *
 * - `/api/sources/*` – management (admin only); the auth secret is never returned, only `secretSet`.
 *   The webhook token can be shown on purpose (`GET …/token`) so the address can be copied again.
 * - `/api/sources/options` – list for the editor (everyone logged in), without configuration.
 * - `POST /api/hook/<id>` – incoming webhook without login: token in `Authorization: Bearer`
 *   or `?token=`, JSON body up to 256 kB, limit 60 requests per minute per source and IP.
 */

type Guard = (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

const IdParam = z.object({ id: z.string().regex(/^src_[0-9a-f]{12}$/) });
const HOOK_RATE_MAX = 60;

function actorOf(req: FastifyRequest): string {
  return req.user?.email || req.user?.name || '?';
}

function fail(reply: FastifyReply, err: unknown) {
  if (err instanceof SourceError || err instanceof SecretsError) return reply.code(err.statusCode).send({ error: err.message });
  throw err;
}

export function sourcesRoutes(app: FastifyInstance, service: CustomSourceService, auth: Guard, admin: Guard) {
  // ── management (admin) ─────────────────────────────────────────────────────
  app.get('/api/sources', { preHandler: admin }, async () => ({
    secretsReady: service.secrets.available,
    sources: service.list(),
    templates: SOURCE_TEMPLATES,
  }));

  app.post('/api/sources', { preHandler: admin }, async (req, reply) => {
    const body = CreateSource.parse(req.body);
    try {
      return reply.code(201).send(await service.create(body, actorOf(req)));
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.patch('/api/sources/:id', { preHandler: admin }, async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    try {
      return await service.update(id, PatchSource.parse(req.body));
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.delete('/api/sources/:id', { preHandler: admin }, async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    if (!service.remove(id)) return reply.code(404).send({ error: 'Source not found' });
    return { ok: true };
  });

  /** fetch a saved HTTP source now and store the result */
  app.post('/api/sources/:id/sync', { preHandler: admin }, async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    try {
      const result = await service.syncSource(id);
      return { result, source: service.view(id) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  /** "Test" a draft from the form (saves nothing) */
  app.post('/api/sources/test', { preHandler: admin }, async (req, reply) => {
    try {
      return { result: await service.test(TestSource.parse(req.body ?? {})) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get('/api/sources/:id/payload', { preHandler: admin }, async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    try {
      return service.lastPayload(id);
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.get('/api/sources/:id/token', { preHandler: admin }, async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    try {
      return { token: service.hookToken(id) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.post('/api/sources/:id/token', { preHandler: admin }, async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    try {
      return { token: service.regenerateToken(id) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  // ── editor (everyone logged in) ────────────────────────────────────────────
  app.get('/api/sources/options', { preHandler: auth }, async () => ({ sources: service.options() }));

  // ── incoming webhook (no login, token) ─────────────────────────────────────
  const hits = new Map<string, number[]>();
  app.register(async (hook) => {
    // form (application/x-www-form-urlencoded) from simple senders → object
    hook.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: HOOK_MAX_BYTES }, (_req, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(String(body))));
    });

    hook.post('/api/hook/:id', { bodyLimit: HOOK_MAX_BYTES }, async (req, reply) => {
      const parsed = IdParam.safeParse(req.params);
      if (!parsed.success) return reply.code(404).send({ error: 'Source not found' });
      const { id } = parsed.data;

      const key = `${id}|${req.ip}`;
      const t = Date.now();
      const list = (hits.get(key) ?? []).filter((x) => t - x < 60_000);
      if (list.length >= HOOK_RATE_MAX) return reply.code(429).send({ error: 'Too many requests, try again in a moment' });
      list.push(t);
      hits.set(key, list);
      if (hits.size > 1000) hits.clear();

      const header = req.headers.authorization;
      const bearer = header?.match(/^Bearer\s+(\S+)$/i)?.[1];
      const query = (req.query as Record<string, unknown> | undefined)?.token;
      const token = bearer ?? (typeof query === 'string' ? query : null);
      const check = service.checkHookToken(id, token);
      if (check === 'not_found') return reply.code(404).send({ error: 'Source not found' });
      if (check === 'bad_token') return reply.code(401).send({ error: 'Missing or wrong token' });

      const out = service.receive(id, req.body ?? null, req.headers['content-type'] ?? null);
      if (!out.ok) return reply.code(422).send({ ok: false, error: out.error });
      return { ok: true };
    });
  });
}
