import { createHash } from 'node:crypto';
import { eq, lt } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { BoardPost, ImageJsonPost, ImageOptions, Page, ShowPage, ShowText, StepsPost } from '@inkhub/protocol';
import { imagePage } from '@inkhub/render-core';
import { z } from 'zod';
import { requireExtToken, type ExtTokenValidator } from '../auth/ext-token.js';
import { schema, type Db } from '../db/index.js';
import type { Actor, Hub } from '../services/hub.js';
import { SavingsError, type SavingsService } from '../services/savings.js';
import { IMAGE_MAX_BYTES, ImageError } from '../services/images.js';
import { frameToPng } from '../services/renderer.js';

/**
 * Ext API for Hermes and other machines (docs/API-EXT.md). Bearer token from EXT_API_TOKENS,
 * Idempotency-Key for POST (24 h), limit 120 requests per minute per token.
 */

const PREFIX = '/api/ext/v1';
const IDEMPOTENCY_TTL_MS = 24 * 3600_000;
const RATE_MAX = 120;

const IdParam = z.object({ id: z.coerce.number().int().positive() });
const Limit = z.object({ limit: z.coerce.number().int().min(1).max(200).default(20) });

function actorOf(req: FastifyRequest, sender?: string): Actor {
  return { name: sender?.trim() || 'Hermes', audit: `token:${req.ext?.userId ?? '?'}`, source: 'hermes' };
}

export function extRoutes(app: FastifyInstance, db: Db, hub: Hub, validator: ExtTokenValidator, now: () => Date, savings?: SavingsService) {
  const auth = requireExtToken(validator);
  const hits = new Map<string, number[]>();

  const rateLimit = async (req: FastifyRequest, reply: FastifyReply) => {
    const key = req.ext!.tokenKey;
    const t = Date.now();
    const list = (hits.get(key) ?? []).filter((x) => t - x < 60_000);
    if (list.length >= RATE_MAX) return reply.code(429).send({ error: 'Too many requests, try again in a moment' });
    list.push(t);
    hits.set(key, list);
    if (hits.size > 1000) hits.clear();
  };

  const idemKey = (req: FastifyRequest): string | null => {
    const h = req.headers['idempotency-key'];
    const v = Array.isArray(h) ? h[0] : h;
    if (!v || req.method !== 'POST' || !req.ext) return null;
    return createHash('sha256').update(`${req.ext.tokenKey}\n${req.routeOptions.url}\n${v.slice(0, 200)}`).digest('hex');
  };

  /** A repeated POST with the same Idempotency-Key returns the stored response. */
  const idempotency = async (req: FastifyRequest, reply: FastifyReply) => {
    const key = idemKey(req);
    if (!key) return;
    const row = db.select().from(schema.idempotency).where(eq(schema.idempotency.key, key)).get();
    if (row && Date.parse(row.createdAt) > now().getTime() - IDEMPOTENCY_TTL_MS) {
      return reply.code(row.status).header('Idempotent-Replay', 'true').type('application/json').send(row.body);
    }
  };

  app.register(async (ext) => {
    // Actions without a body (refresh, mark as done, cancel…): Python urllib adds
    // `Content-Type: application/x-www-form-urlencoded` to an empty POST and other clients send empty JSON.
    // Fastify would return 415/400 – so an empty body counts as "no body".
    const bad = (msg: string, statusCode: number) => Object.assign(new Error(msg), { statusCode });
    ext.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
      if (!String(body).trim()) return done(null, undefined);
      done(bad('Send the body as JSON (Content-Type: application/json)', 415), undefined);
    });
    ext.removeContentTypeParser('application/json');
    ext.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
      const text = String(body);
      if (!text.trim()) return done(null, undefined);
      try {
        done(null, JSON.parse(text));
      } catch {
        done(bad('Invalid JSON in the request body', 400), undefined);
      }
    });
    // token and limit already in onRequest: the body (up to 30 MB for images) is not read without a valid token
    ext.addHook('onRequest', auth);
    ext.addHook('onRequest', rateLimit);
    ext.addHook('preHandler', idempotency);
    ext.addHook('onSend', async (req, reply, payload) => {
      const key = idemKey(req);
      if (key && reply.statusCode < 500 && reply.getHeader('Idempotent-Replay') !== 'true' && typeof payload === 'string') {
        db.delete(schema.idempotency).where(lt(schema.idempotency.createdAt, new Date(now().getTime() - IDEMPOTENCY_TTL_MS).toISOString())).run();
        db.insert(schema.idempotency).values({ key, status: reply.statusCode, body: payload, createdAt: now().toISOString() }).onConflictDoNothing().run();
      }
      return payload;
    });

    // ── status and pages ─────────────────────────────────────────────────────
    ext.get(`${PREFIX}/status`, async () => hub.status());
    ext.get(`${PREFIX}/pages`, async () => hub.pages());
    ext.post(`${PREFIX}/refresh`, async (req) => hub.requestRefresh(actorOf(req)));

    // ── board ────────────────────────────────────────────────────────────────
    ext.get(`${PREFIX}/board`, async () => hub.boardActive());
    ext.get(`${PREFIX}/board/history`, async (req) => {
      const { limit } = Limit.parse(req.query);
      return { messages: hub.board.history(limit).map((r) => ({ id: r.id, text: r.text, sender: r.sender, title: r.title, created_at: r.createdAt, shown_at: r.shownAt, archived_at: r.archivedAt })) };
    });
    ext.post(`${PREFIX}/board`, async (req, reply) => {
      const body = BoardPost.parse(req.body);
      return reply.code(201).send(hub.boardAdd(body, actorOf(req, body.sender)));
    });
    ext.post(`${PREFIX}/board/clear`, async (req) => ({ ...hub.boardClear(actorOf(req)), display_eta: hub.eta() }));
    ext.post(`${PREFIX}/board/:id/archive`, async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const r = hub.boardArchive(id, actorOf(req));
      return r ? { ...r, display_eta: hub.eta() } : reply.code(404).send({ error: 'The note does not exist or is already done' });
    });
    ext.post(`${PREFIX}/board/:id/only`, async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const r = hub.boardOnly(id, actorOf(req));
      return r ? { ...r, display_eta: hub.eta() } : reply.code(404).send({ error: 'The note does not exist or is already done' });
    });

    // ── full-screen messages ─────────────────────────────────────────────────
    ext.post(`${PREFIX}/show`, async (req, reply) => {
      const raw = (req.body ?? {}) as Record<string, unknown>;
      if (typeof raw.page === 'string') {
        const body = ShowPage.parse(raw);
        const r = hub.showPage(body.page, body, actorOf(req));
        return r ? reply.code(201).send(r) : reply.code(404).send({ error: `Page "${body.page}" does not exist or is not published` });
      }
      const body = ShowText.parse(raw);
      const { duration_min, until, starts_at, beep, sound, ...spec } = body;
      return reply.code(201).send(hub.showText(spec, { duration_min, until, starts_at, beep, sound }, actorOf(req)));
    });
    ext.get(`${PREFIX}/messages`, async (req) => {
      const { limit } = Limit.parse(req.query);
      return { messages: hub.messages.list(limit).map((m) => hub.messageDto(m.id)) };
    });
    ext.post(`${PREFIX}/messages/:id/cancel`, async (req, reply) => {
      const { id } = z.object({ id: z.string().max(40) }).parse(req.params);
      const m = hub.cancelMessage(id, actorOf(req));
      return m ? { message: m, display_eta: hub.eta() } : reply.code(404).send({ error: 'Message not found' });
    });
    ext.get(`${PREFIX}/messages/:id/preview.png`, async (req, reply) => {
      const { id } = z.object({ id: z.string().max(40) }).parse(req.params);
      const png = await hub.messagePreview(id, 'perceived');
      return png ? reply.type('image/png').header('Cache-Control', 'no-store').send(png) : reply.code(404).send({ error: 'Message not found' });
    });

    // ── images ───────────────────────────────────────────────────────────────
    ext.post(`${PREFIX}/images`, { bodyLimit: 30 * 1024 * 1024 }, async (req, reply) => {
      const actor = actorOf(req);
      try {
        if (req.isMultipart()) {
          let file: Buffer | null = null;
          let name: string | null = null;
          const fields: Record<string, string> = {};
          for await (const part of req.parts({ limits: { fileSize: IMAGE_MAX_BYTES, files: 1, fields: 20 } })) {
            if (part.type === 'file') {
              file = await part.toBuffer();
              name = part.filename ?? null;
            } else {
              fields[part.fieldname] = String(part.value);
            }
          }
          if (!file) return reply.code(400).send({ error: 'Missing file in the field file' });
          const opts = ImageOptions.parse(fields);
          const img = await hub.images.ingest(file, { author: actor.name, source: actor.source, originalName: name });
          return reply.code(201).send(hub.showImage(img, opts, actor));
        }
        const body = ImageJsonPost.parse(req.body);
        const img = body.url
          ? await hub.images.fromUrl(body.url, { author: actor.name, source: actor.source })
          : await hub.images.ingest(Buffer.from(body.base64!.replace(/^data:[^,]*,/, ''), 'base64'), { author: actor.name, source: actor.source });
        return reply.code(201).send(hub.showImage(img, body, actor));
      } catch (err) {
        if (err instanceof ImageError) return reply.code(err.statusCode).send({ error: err.message });
        if ((err as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') return reply.code(413).send({ error: 'The image is larger than 20 MB' });
        throw err;
      }
    });
    ext.get(`${PREFIX}/images/:id/preview.png`, async (req, reply) => {
      const { id } = z.object({ id: z.string().max(40) }).parse(req.params);
      const q = z.object({ fit: z.enum(['cover', 'contain']).default('cover'), dither: ImageOptions.shape.dither }).parse(req.query);
      if (!hub.images.exists(id)) return reply.code(404).send({ error: 'Image not found' });
      // the last message with this image sets fit/dither/caption
      const m = hub.messages.list(200).find((x) => x.kind === 'image' && (JSON.parse(x.spec) as { imageId: string }).imageId === id);
      const png = m ? await hub.messagePreview(m.id, 'perceived') : null;
      if (png) return reply.type('image/png').header('Cache-Control', 'no-store').send(png);
      const r = hub.display.renderPreview(Page.parse(imagePage(id, { fit: q.fit, dither: q.dither })));
      return reply.type('image/png').header('Cache-Control', 'no-store').send(await frameToPng(r.frame, 'perceived'));
    });

    // ── steps and Push ───────────────────────────────────────────────────────
    ext.post(`${PREFIX}/steps`, async (req) => hub.setStepsExt(StepsPost.parse(req.body).people));
    ext.get(`${PREFIX}/steps`, async () => hub.getSteps());

    // ── kids savings: "Anna saved 5 €" (negative amount = withdrawal) ──────────
    ext.get(`${PREFIX}/savings`, async () => ({
      kids: (savings?.kids() ?? []).map((k) => ({ id: k.id, name: k.name, balance: k.balanceCents / 100, goal: k.goal ? { name: k.goal.name, amount: k.goal.targetCents / 100 } : null, level: k.level.name, streak_weeks: k.streakWeeks, badges: k.badges.map((b) => b.name) })),
    }));
    ext.post(`${PREFIX}/savings`, async (req, reply) => {
      if (!savings) return reply.code(503).send({ error: 'Savings are not available' });
      const body = z
        .object({
          kid: z.string().trim().min(1).max(40),
          amount: z.coerce.number().refine((n) => Math.abs(n) <= 10_000, 'Amount at most €10,000'),
          /** `set` = new piggy bank balance (amount = balance), the adjustment does not count toward levels */
          kind: z.enum(['deposit', 'withdraw', 'bonus', 'goal', 'set']).optional(),
          note: z.string().trim().max(80).optional(),
        })
        .parse(req.body);
      const kidId = savings.findKid(body.kid);
      if (!kidId) return reply.code(404).send({ error: `Kid "${body.kid}" is not in savings` });
      if (body.kind === 'set') {
        if (body.amount < 0) return reply.code(400).send({ error: 'The balance cannot be negative' });
        try {
          const r = savings.setBalance(kidId, Math.round(body.amount * 100), actorOf(req).name, body.note);
          hub.audit(actorOf(req), 'savings.balance', { kid: kidId, amount: body.amount });
          return reply.code(201).send({ kid: r.kid.name, balance: r.kid.balanceCents / 100, diff: r.diffCents / 100, unlocked: [], display_eta: hub.eta() });
        } catch (err) {
          if (err instanceof SavingsError) return reply.code(err.statusCode).send({ error: err.message });
          throw err;
        }
      }
      if (body.amount === 0) return reply.code(400).send({ error: 'Amount from €0.01 to €10,000' });
      const kind = body.kind ?? (body.amount < 0 ? 'withdraw' : 'deposit');
      try {
        const r = savings.addTx({ kidId, kind, amountCents: Math.round(Math.abs(body.amount) * 100), note: body.note }, actorOf(req).name);
        hub.audit(actorOf(req), 'savings.tx', { kid: kidId, kind, amount: body.amount });
        return reply.code(201).send({ kid: r.kid.name, balance: r.kid.balanceCents / 100, unlocked: r.unlocked, display_eta: hub.eta() });
      } catch (err) {
        if (err instanceof SavingsError) return reply.code(err.statusCode).send({ error: err.message });
        throw err;
      }
    });
    ext.post(`${PREFIX}/push/:key`, async (req) => {
      const { key } = z.object({ key: z.string().regex(/^[\w.-]{1,64}$/) }).parse(req.params);
      return hub.push(key, req.body ?? null);
    });
  });
}
