import { randomBytes } from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { DataSource, Element, Page, SourceId } from '@inkhub/protocol';
import { IndexedFrame } from '@inkhub/render-core';
import { z } from 'zod';
import { schema, type Db } from '../db/index.js';
import type { Hub } from '../services/hub.js';
import type { PageTemplate } from '../services/page-templates.js';
import { frameToPng } from '../services/renderer.js';

/**
 * F6: "My widgets" (save a selection/group as a reusable widget, including
 * data bindings) and the page template gallery. Anyone logged in can save and insert;
 * the author or an admin can rename and delete (pages are deleted only by an admin, a widget is more personal).
 */

type Guard = (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

const Palette = z.enum(['ideal', 'perceived']).default('perceived');
const WidgetId = z.object({ id: z.string().regex(/^w_[a-z0-9]{6,32}$/) });
const WidgetBody = z.object({
  name: z.string().trim().min(1).max(80),
  /** elements shifted so the top left corner of the selection is (0, 0) */
  elements: z.array(Element).min(1).max(500),
  /** page sources the elements refer to (added on insert when missing) */
  sources: z.record(SourceId, DataSource).default({}),
  w: z.number().min(1).max(2000),
  h: z.number().min(1).max(2000),
});
type WidgetJson = Omit<z.infer<typeof WidgetBody>, 'name'>;

type Row = typeof schema.widgets.$inferSelect;

function dto(r: Row) {
  const j = JSON.parse(r.json) as WidgetJson;
  return { id: r.id, name: r.name, createdBy: r.createdBy, createdAt: r.createdAt, updatedAt: r.updatedAt, ...j };
}

export function widgetRoutes(app: FastifyInstance, db: Db, hub: Hub, auth: Guard, now: () => Date, templates: PageTemplate[]) {
  const actor = (req: FastifyRequest) => ({ name: req.user?.name || req.user?.email || 'web', audit: req.user?.email ?? '?', source: 'web' as const });
  const row = (id: string) => db.select().from(schema.widgets).where(eq(schema.widgets.id, id)).get();
  const mayEdit = (req: FastifyRequest, r: Row) => !!req.user?.isAdmin || (!!r.createdBy && r.createdBy === req.user?.email);

  app.get('/api/widgets', { preHandler: auth }, async () => db.select().from(schema.widgets).orderBy(asc(schema.widgets.name)).all().map(dto));

  app.post('/api/widgets', { preHandler: auth, bodyLimit: 2 * 1024 * 1024 }, async (req, reply) => {
    const { name, ...rest } = WidgetBody.parse(req.body);
    const at = now().toISOString();
    const id = `w_${randomBytes(6).toString('hex')}`;
    db.insert(schema.widgets).values({ id, name, json: JSON.stringify(rest), createdAt: at, createdBy: req.user?.email ?? null, updatedAt: at }).run();
    hub.audit(actor(req), 'widget.create', { id, name, elements: rest.elements.length });
    return reply.code(201).send(dto(row(id)!));
  });

  app.patch('/api/widgets/:id', { preHandler: auth }, async (req, reply) => {
    const { id } = WidgetId.parse(req.params);
    const { name } = z.object({ name: z.string().trim().min(1).max(80) }).parse(req.body);
    const r = row(id);
    if (!r) return reply.code(404).send({ error: 'Widget not found' });
    if (!mayEdit(req, r)) return reply.code(403).send({ error: 'Only the author or an admin can rename it' });
    db.update(schema.widgets).set({ name, updatedAt: now().toISOString() }).where(eq(schema.widgets.id, id)).run();
    hub.audit(actor(req), 'widget.rename', { id, name });
    return dto(row(id)!);
  });

  app.delete('/api/widgets/:id', { preHandler: auth }, async (req, reply) => {
    const { id } = WidgetId.parse(req.params);
    const r = row(id);
    if (!r) return reply.code(404).send({ error: 'Widget not found' });
    if (!mayEdit(req, r)) return reply.code(403).send({ error: 'Only the author or an admin can delete it' });
    db.delete(schema.widgets).where(eq(schema.widgets.id, id)).run();
    hub.audit(actor(req), 'widget.delete', { id, name: r.name });
    return { ok: true };
  });

  /** Widget preview cropped to its size (rendered by the server with current data). */
  app.get('/api/widgets/:id/preview.png', { preHandler: auth }, async (req, reply) => {
    const { id } = WidgetId.parse(req.params);
    const q = z.object({ palette: Palette }).parse(req.query);
    const r = row(id);
    if (!r) return reply.code(404).send({ error: 'Widget not found' });
    const j = JSON.parse(r.json) as WidgetJson;
    const page = Page.parse({ id: 'widget', name: r.name, elements: j.elements, sources: j.sources });
    const full = hub.display.renderPreview(page).frame;
    const w = Math.max(1, Math.min(full.width, Math.ceil(j.w))), h = Math.max(1, Math.min(full.height, Math.ceil(j.h)));
    const crop = new IndexedFrame(w, h);
    for (let y = 0; y < h; y++) crop.data.set(full.data.subarray(y * full.width, y * full.width + w), y * w);
    return reply.type('image/png').header('Cache-Control', 'no-store').send(await frameToPng(crop, q.palette));
  });

  // ── page template gallery ──────────────────────────────────────────────────
  const byId = new Map(templates.map((t) => [t.id, t]));
  app.get('/api/page-templates', { preHandler: auth }, async () =>
    templates.map((t) => ({ id: t.id, name: t.name, description: t.description, needs: t.needs, orientation: t.page.orientation, sources: Object.keys(t.page.sources) })),
  );
  app.get('/api/page-templates/:id', { preHandler: auth }, async (req, reply) => {
    const { id } = z.object({ id: z.string().max(40) }).parse(req.params);
    const t = byId.get(id);
    return t ?? reply.code(404).send({ error: 'Template not found' });
  });
  app.get('/api/page-templates/:id/preview.png', { preHandler: auth }, async (req, reply) => {
    const { id } = z.object({ id: z.string().max(40) }).parse(req.params);
    const q = z.object({ palette: Palette }).parse(req.query);
    const t = byId.get(id);
    if (!t) return reply.code(404).send({ error: 'Template not found' });
    const r = await hub.pagePreview(t.page, q.palette);
    return reply.type('image/png').header('Cache-Control', 'no-store').send(r.png);
  });
}
