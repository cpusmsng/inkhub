import { randomUUID } from 'node:crypto';
import { type AppSettings, VOICE_LANGUAGE_RE, WARNINGS_COUNTRY_RE } from '../services/app-settings.js';
import type { WarningsService } from '../services/warnings.js';
import { readFile } from 'node:fs/promises';
import { asc, eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { BoardPost, DataSource, DurationFields, Element, ImageOptions, Page, SourceId, TextMessageSpec, WeatherElement } from '@inkhub/protocol';
import { BOARD_PAGE_ID, explodeWeather, imagePage, locationKey, messagePage } from '@inkhub/render-core';
import { skiaCanvas } from '../services/renderer.js';
import { z } from 'zod';
import { schema, type Db } from '../db/index.js';
import type { Actor, Hub } from '../services/hub.js';
import type { WeatherService } from '../services/weather.js';
import { IMAGE_MAX_BYTES, ImageError } from '../services/images.js';
import type { ScriptRun } from '../services/sandbox.js';

/**
 * Web and PWA (logged in): board, "Send a message", photos, quick messages,
 * webhook settings. The logic is in Hub, the same as for the ext API.
 */

type Guard = (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

const Palette = z.enum(['ideal', 'perceived']).default('perceived');
const IdParam = z.object({ id: z.coerce.number().int().positive() });
const MsgId = z.object({ id: z.string().max(40) });
const Limit = z.object({ limit: z.coerce.number().int().min(1).max(200).default(30) });

const TextBody = TextMessageSpec.omit({ author: true }).extend(DurationFields.shape).extend({ kind: z.literal('text') });
const PageBody = z.object({ kind: z.literal('page'), page: z.string().min(1).max(120) }).extend(DurationFields.shape);
const ImageBody = ImageOptions.extend({ kind: z.literal('image'), imageId: z.string().regex(/^img_[\w-]+$/) });
const MessageBody = z.discriminatedUnion('kind', [TextBody, PageBody, ImageBody]);

function actorOf(req: FastifyRequest): Actor {
  const u = req.user;
  return { name: u?.name || u?.email || 'web', audit: u?.email ?? '?', source: 'web' };
}

export function webRoutes(app: FastifyInstance, db: Db, hub: Hub, auth: Guard, admin: Guard, weather?: WeatherService, appSettings?: AppSettings, warnings?: WarningsService) {
  // ── data sources: values for bindings in the editor (field tree) ───────────
  app.post('/api/data/preview', { preHandler: auth }, async (req) => {
    const body = z.object({ sources: z.record(SourceId, DataSource).default({}), script: z.string().max(100000).nullable().optional() }).parse(req.body ?? {});
    const page = Page.parse({ id: 'preview', name: 'preview', sources: body.sources, script: body.script ?? null });
    // weather for new locations: fetch right away so the editor does not wait for the next preview
    for (const src of Object.values(body.sources)) if (src.type === 'weather' && weather && !weather.peek(src.location)) await weather.refresh(src.location);
    const out: { script?: ScriptRun | null } = {};
    const vars = hub.display.varsFor(page, out);
    return { vars, script: out.script ?? null };
  });

  // ── weather: place search, name of a map point, data for the editor ────────
  app.get('/api/weather/search', { preHandler: auth }, async (req, reply) => {
    const { q } = z.object({ q: z.string().trim().min(2).max(80) }).parse(req.query);
    if (!weather) return reply.code(503).send({ error: 'Weather is not available' });
    try {
      return { places: await weather.search(q) };
    } catch {
      return reply.code(502).send({ error: 'Place search is not responding' });
    }
  });
  app.get('/api/weather/reverse', { preHandler: auth }, async (req, reply) => {
    const q = z.object({ lat: z.coerce.number().min(-90).max(90), lon: z.coerce.number().min(-180).max(180) }).parse(req.query);
    if (!weather) return reply.code(503).send({ error: 'Weather is not available' });
    return { name: await weather.reverse(q.lat, q.lon) };
  });
  app.get('/api/weather', { preHandler: auth }, async (req, reply) => {
    const q = z.object({ lat: z.coerce.number().min(-90).max(90), lon: z.coerce.number().min(-180).max(180) }).parse(req.query);
    if (!weather) return reply.code(503).send({ error: 'Weather is not available' });
    const loc = { lat: q.lat, lon: q.lon, name: '' };
    if (!weather.peek(loc)) await weather.refresh(loc);
    const w = weather.peek(loc);
    return w ?? reply.code(502).send({ error: 'Open-Meteo is not responding' });
  });

  /**
   * Editor "Break into elements": the weather widget → separate texts and icons bound to the page
   * source `src`. Text is measured with Skia using current data, so it looks like the widget.
   */
  app.post('/api/editor/explode-weather', { preHandler: auth }, async (req, reply) => {
    const body = z.object({ element: WeatherElement, src: SourceId }).parse(req.body);
    if (!weather) return reply.code(503).send({ error: 'Weather is not available' });
    const loc = body.element.props.location;
    if (!weather.peek(loc)) await weather.refresh(loc);
    const w = weather.peek(loc);
    if (!w) return reply.code(409).send({ error: 'Weather data is still loading, try again in a moment' });
    const ctx = skiaCanvas(8, 8).getContext('2d')!;
    const els = explodeWeather(ctx, body.element, { now: hub.display.now(), timeZone: hub.display.timeZone, weather: new Map([[locationKey(loc), w]]) }, body.src);
    if (!els) return reply.code(409).send({ error: 'Weather data is still loading, try again in a moment' });
    return { elements: els.map((e) => Element.parse(e)) };
  });

  app.get('/api/status', { preHandler: auth }, async () => hub.status());
  app.post('/api/refresh', { preHandler: auth }, async (req) => hub.requestRefresh(actorOf(req)));

  // ── board ──────────────────────────────────────────────────────────────────
  app.get('/api/board', { preHandler: auth }, async () => hub.boardActive());
  app.get('/api/board/history', { preHandler: auth }, async (req) => {
    const { limit } = Limit.parse(req.query);
    return { messages: hub.board.history(limit).map((r) => ({ id: r.id, text: r.text, sender: r.sender, created_at: r.createdAt, shown_at: r.shownAt, archived_at: r.archivedAt, archived_by: r.archivedBy })) };
  });
  app.post('/api/board', { preHandler: auth }, async (req, reply) => {
    const body = BoardPost.omit({ sender: true }).parse(req.body);
    return reply.code(201).send(hub.boardAdd(body, actorOf(req)));
  });
  app.post('/api/board/clear', { preHandler: auth }, async (req) => hub.boardClear(actorOf(req)));
  app.post('/api/board/:id/archive', { preHandler: auth }, async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    return hub.boardArchive(id, actorOf(req)) ?? reply.code(404).send({ error: 'The note does not exist or is already done' });
  });
  app.post('/api/board/:id/only', { preHandler: auth }, async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    return hub.boardOnly(id, actorOf(req)) ?? reply.code(404).send({ error: 'The note does not exist or is already done' });
  });
  app.get('/api/board/preview.png', { preHandler: auth }, async (req, reply) => {
    const q = z.object({ palette: Palette }).parse(req.query);
    const row = hub.display.findPage(BOARD_PAGE_ID);
    if (!row) return reply.code(404).send({ error: 'The Board page does not exist' });
    const r = await hub.pagePreview(Page.parse(JSON.parse(row.published ?? row.draft)), q.palette);
    return reply.type('image/png').header('Cache-Control', 'no-store').send(r.png);
  });

  // ── full-screen messages ───────────────────────────────────────────────────
  app.get('/api/messages', { preHandler: auth }, async (req) => {
    const { limit } = Limit.parse(req.query);
    return { messages: hub.messages.list(limit).map((m) => hub.messageDto(m.id)) };
  });

  app.post('/api/messages', { preHandler: auth }, async (req, reply) => {
    const body = MessageBody.parse(req.body);
    const actor = actorOf(req);
    if (body.kind === 'text') {
      const { kind: _k, duration_min, until, starts_at, beep, sound, ...spec } = body;
      return reply.code(201).send(hub.showText(spec, { duration_min, until, starts_at, beep, sound }, actor));
    }
    if (body.kind === 'page') {
      const r = hub.showPage(body.page, body, actor);
      return r ? reply.code(201).send(r) : reply.code(404).send({ error: 'The page does not exist or is not published' });
    }
    if (!hub.images.exists(body.imageId)) return reply.code(404).send({ error: 'The image does not exist, upload it again' });
    const img = { id: body.imageId, width: 0, height: 0 };
    return reply.code(201).send(hub.showImage(img, body, actor));
  });

  /** Live preview "as on the display" before sending (saves nothing). */
  app.post('/api/messages/preview.png', { preHandler: auth }, async (req, reply) => {
    const q = z.object({ palette: Palette }).parse(req.query);
    const body = z.discriminatedUnion('kind', [TextBody.partial({ until: true }), ImageBody]).parse(req.body);
    let page: Page;
    if (body.kind === 'text') {
      const { kind: _k, duration_min: _d, until: _u, starts_at: _s, beep: _b, sound: _so, ...spec } = body;
      page = Page.parse(messagePage({ ...spec, author: actorOf(req).name }, new Date(), hub.display.timeZone, 'preview'));
    } else {
      if (!hub.images.exists(body.imageId)) return reply.code(404).send({ error: 'Image not found' });
      page = Page.parse(imagePage(body.imageId, { fit: body.fit, dither: body.dither, caption: body.caption }, 'preview'));
    }
    const r = await hub.pagePreview(page, q.palette);
    return reply.type('image/png').header('Cache-Control', 'no-store').header('X-Truncated', r.truncated.join(',')).send(r.png);
  });

  app.get('/api/messages/:id/preview.png', { preHandler: auth }, async (req, reply) => {
    const { id } = MsgId.parse(req.params);
    const q = z.object({ palette: Palette }).parse(req.query);
    const png = await hub.messagePreview(id, q.palette);
    return png ? reply.type('image/png').header('Cache-Control', 'no-store').send(png) : reply.code(404).send({ error: 'Message not found' });
  });
  app.post('/api/messages/:id/cancel', { preHandler: auth }, async (req, reply) => {
    const { id } = MsgId.parse(req.params);
    const m = hub.cancelMessage(id, actorOf(req));
    return m ? { message: m } : reply.code(404).send({ error: 'Message not found' });
  });
  app.post('/api/messages/:id/resend', { preHandler: auth }, async (req, reply) => {
    const { id } = MsgId.parse(req.params);
    const r = hub.resendMessage(id, actorOf(req));
    return r ? reply.code(201).send(r) : reply.code(404).send({ error: 'Message not found' });
  });

  // ── images (upload without showing; shown only by POST /api/messages kind=image) ──
  app.post('/api/images', { preHandler: auth, bodyLimit: 30 * 1024 * 1024 }, async (req, reply) => {
    if (!req.isMultipart()) return reply.code(415).send({ error: 'Send the image as multipart/form-data (field file)' });
    try {
      const part = await req.file({ limits: { fileSize: IMAGE_MAX_BYTES, files: 1 } });
      if (!part) return reply.code(400).send({ error: 'Missing file' });
      const buf = await part.toBuffer();
      const actor = actorOf(req);
      const img = await hub.images.ingest(buf, { author: actor.name, source: 'web', originalName: part.filename ?? null });
      hub.audit(actor, 'image.upload', { id: img.id });
      return reply.code(201).send(img);
    } catch (err) {
      if (err instanceof ImageError) return reply.code(err.statusCode).send({ error: err.message });
      if ((err as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') return reply.code(413).send({ error: 'The image is larger than 20 MB' });
      throw err;
    }
  });

  /** The stored (normalized) PNG for the editor; images do not change, so they are cached forever. */
  app.get('/api/images/:id.png', { preHandler: auth }, async (req, reply) => {
    const { id } = z.object({ id: z.string().max(40).regex(/^img_[\w-]+$/) }).parse(req.params);
    if (!hub.images.exists(id)) return reply.code(404).send({ error: 'Image not found' });
    let png: Buffer;
    try {
      // ImageStore saves to DATA_DIR/images/<id>.png (the `dir` field is private, read-only access)
      png = await readFile(hub.images.pngPath(id)!);
    } catch {
      return reply.code(404).send({ error: 'The image file is missing' });
    }
    return reply.type('image/png').header('Cache-Control', 'private, max-age=31536000, immutable').send(png);
  });

  /** Image from a public https URL (same as the ext API); returns {id, width, height}. */
  app.post('/api/images/from-url', { preHandler: auth }, async (req, reply) => {
    const { url } = z.object({ url: z.url().max(2000) }).parse(req.body);
    const actor = actorOf(req);
    try {
      const img = await hub.images.fromUrl(url, { author: actor.name, source: 'web' });
      hub.audit(actor, 'image.from_url', { id: img.id, url });
      return reply.code(201).send({ id: img.id, width: img.width, height: img.height });
    } catch (err) {
      if (err instanceof ImageError) return reply.code(err.statusCode).send({ error: err.message });
      throw err;
    }
  });

  // ── quick messages ─────────────────────────────────────────────────────────
  app.get('/api/quick-messages', { preHandler: auth }, async () =>
    db.select().from(schema.quickMessages).orderBy(asc(schema.quickMessages.sortOrder), asc(schema.quickMessages.id)).all(),
  );
  app.post('/api/quick-messages', { preHandler: auth }, async (req, reply) => {
    const { text } = z.object({ text: z.string().trim().min(1).max(200) }).parse(req.body);
    const max = db.select().from(schema.quickMessages).all().reduce((m, r) => Math.max(m, r.sortOrder), -1);
    const row = db.insert(schema.quickMessages).values({ text, sortOrder: max + 1 }).returning().get();
    hub.audit(actorOf(req), 'quick.add', { id: row.id, text });
    return reply.code(201).send(row);
  });
  app.delete('/api/quick-messages/:id', { preHandler: auth }, async (req) => {
    const { id } = IdParam.parse(req.params);
    db.delete(schema.quickMessages).where(eq(schema.quickMessages.id, id)).run();
    hub.audit(actorOf(req), 'quick.delete', { id });
    return { ok: true };
  });

  // ── steps ──────────────────────────────────────────────────────────────────
  app.get('/api/steps', { preHandler: auth }, async () => hub.getSteps());

  // ── settings (admin) ───────────────────────────────────────────────────────
  app.get('/api/settings', { preHandler: admin }, async () => ({
    webhookUrl: hub.webhooks.url(),
    webhookSigned: hub.webhooks.sign('', 0)['X-Eink-Signature'] !== undefined,
    webhooks: hub.webhooks.recent(15),
  }));
  app.put('/api/settings', { preHandler: admin }, async (req) => {
    const body = z.object({ webhookUrl: z.union([z.url({ protocol: /^https?$/ }), z.literal('')]).nullable() }).parse(req.body);
    hub.webhooks.setUrl(body.webhookUrl || null);
    hub.audit(actorOf(req), 'settings.webhook', { url: body.webhookUrl });
    return { webhookUrl: hub.webhooks.url() };
  });
  /** General settings (speech-to-text language, MeteoAlarm country); env values are the defaults. */
  app.get('/api/settings/general', { preHandler: admin }, async (_req, reply) => {
    if (!appSettings) return reply.code(404).send({ error: 'Not available' });
    return appSettings.view();
  });
  app.put('/api/settings/general', { preHandler: admin }, async (req, reply) => {
    if (!appSettings) return reply.code(404).send({ error: 'Not available' });
    const body = z
      .object({
        voiceLanguage: z.string().regex(VOICE_LANGUAGE_RE, 'Language must be a two-letter ISO 639-1 code, e.g. en').nullable().optional(),
        warningsCountry: z.string().trim().toLowerCase().regex(WARNINGS_COUNTRY_RE, 'Country must be a MeteoAlarm feed name, e.g. germany (empty = off)').nullable().optional(),
      })
      .parse(req.body);
    appSettings.set(body);
    hub.audit(actorOf(req), 'settings.general', body);
    if (body.warningsCountry !== undefined) {
      warnings?.ensure();
      hub.display.invalidate();
    }
    return appSettings.view();
  });
  /** Test delivery (event eink.test; Hermes ignores it by its event filter but answers 2xx). */
  app.post('/api/settings/webhook-test', { preHandler: admin }, async (_req, reply) => {
    const url = hub.webhooks.url();
    if (!url) return reply.code(400).send({ error: 'Webhook URL is not set' });
    const body = JSON.stringify({ event: 'eink.test', event_type: 'eink.test', at: hub.webhooks.localIso(new Date()) });
    return hub.webhooks.deliver(url, randomUUID(), 'eink.test', body);
  });
}
