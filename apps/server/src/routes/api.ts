import { and, desc, eq, gt, isNull, max } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ButtonOverrides, ClockTime, FirmwareVersion, MAX_RULES, Page, PlaylistItem, Rotation, ScheduleRule, SoundChoice } from '@inkhub/protocol';
import { parsePlaylist } from '../services/schedule.js';
import { BOARD_PAGE_ID, decodeEif, IndexedFrame } from '@inkhub/render-core';
import { z } from 'zod';
import { schema, type Db } from '../db/index.js';
import type { Device, DisplayService } from '../services/display.js';
import type { Hub } from '../services/hub.js';
import { frameToPng } from '../services/renderer.js';

type Guard = (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

const Palette = z.enum(['ideal', 'perceived']).default('perceived');

/** System pages: cannot be deleted or unpublished from the display. */
const SYSTEM_PAGES = new Set<string>([BOARD_PAGE_ID]);
const PAGE_ID_MAX = 48;
const PageIdParam = z.object({ id: z.string().min(1).max(64) });
const NewPageBody = z.object({ name: z.string().trim().min(1).max(120), orientation: z.enum(['landscape', 'portrait']).optional() });

/** "Morning Café page" → "morning-cafe-page" (no diacritics, lowercase, hyphens, max 48 characters). */
export function slugify(name: string): string {
  const slug = name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, PAGE_ID_MAX)
    .replace(/-+$/, '');
  return slug || 'page';
}

function publicDevice(d: Device, display: DisplayService) {
  let telemetry: unknown = null;
  try {
    telemetry = d.lastTelemetry ? JSON.parse(d.lastTelemetry) : null;
  } catch {
    telemetry = null;
  }
  const target = display.target(d);
  return {
    id: d.id,
    name: d.name,
    mac: d.mac,
    model: d.model,
    fw: d.fw,
    createdAt: d.createdAt,
    revoked: !!d.revokedAt,
    lastSeenAt: d.lastSeenAt,
    nextWakeAt: d.nextWakeAt,
    shownEtag: d.shownEtag,
    shownAt: d.shownAt,
    targetEtag: display.targetEtag(d),
    targetPage: { kind: target.kind, id: target.kind === 'message' ? null : target.frameOwner, name: target.kind === 'board' ? 'Board' : target.title, reason: target.reason ?? null },
    online: display.isOnline(d),
    displayEta: display.displayEta(d),
    boardFirst: d.boardFirst,
    soundNew: d.soundNew,
    quietStart: d.quietStart,
    quietEnd: d.quietEnd,
    powerMode: d.powerMode,
    syncIntervalS: d.syncIntervalS,
    minRefreshS: d.minRefreshS,
    panelInit: d.panelInit,
    cleanOnRefresh: d.cleanOnRefresh,
    playlist: parsePlaylist(d.playlist),
    playlistIndex: d.playlistIndex,
    rotation: d.rotation,
    rules: display.rulesOf(d),
    overridePage: d.overridePage,
    overrideUntil: d.overrideUntil,
    buttons: display.buttonsOf(d),
    quietSleep: d.quietSleep,
    batterySaver: d.batterySaver,
    lowBatteryBadge: d.lowBatteryBadge,
    saver: display.saver(d).level,
    otaTarget: d.otaTarget,
    otaMinBattery: d.otaMinBattery,
    usb: d.lastUsb,
    telemetry,
  };
}

export function apiRoutes(app: FastifyInstance, db: Db, display: DisplayService, hub: Hub, auth: Guard, admin: Guard, now: () => Date) {
  const audit = (req: FastifyRequest, action: string, detail: unknown) =>
    db.insert(schema.auditLog).values({ at: now().toISOString(), actor: req.user?.email ?? '?', action, detail: JSON.stringify(detail) }).run();

  // ── devices ────────────────────────────────────────────────────────────────
  app.get('/api/devices', { preHandler: auth }, async () =>
    db.select().from(schema.devices).where(isNull(schema.devices.revokedAt)).all().map((d) => publicDevice(d, display)),
  );

  const deviceOr404 = (id: string, reply: FastifyReply) => {
    const d = display.getDevice(id);
    if (!d || d.revokedAt) {
      void reply.code(404).send({ error: 'Device not found' });
      return null;
    }
    return d;
  };

  /** Frame image: what is really on the display (shown) or what should be there (target). */
  app.get('/api/devices/:id/frame.png', { preHandler: auth }, async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const q = z.object({ which: z.enum(['shown', 'target']).default('shown'), palette: Palette }).parse(req.query);
    const d = deviceOr404(id, reply);
    if (!d) return;
    const etag = q.which === 'shown' ? d.shownEtag : display.targetEtag(d);
    const eif = etag ? display.getFrame(etag) : null;
    if (!eif) return reply.code(404).send({ error: 'Frame not available' });
    const { header, raw } = decodeEif(eif);
    const png = await frameToPng(IndexedFrame.unpackNative(raw, header.width, header.height), q.palette);
    return reply.header('Content-Type', 'image/png').header('Cache-Control', 'no-store').send(png);
  });

  app.patch('/api/devices/:id', { preHandler: admin }, async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const body = z
      .object({
        name: z.string().min(1).max(60).optional(),
        powerMode: z.enum(['auto', 'always_online', 'battery']).optional(),
        syncIntervalS: z.number().int().min(60).max(86400).optional(),
        minRefreshS: z.number().int().min(0).max(3600).optional(),
        /** new shape `[{pageId, durationS}]`; the old one (array of ids) is still accepted */
        playlist: z.array(z.union([z.string().min(1).max(64).transform((pageId) => ({ pageId, durationS: null })), PlaylistItem])).max(200).optional(),
        rotation: Rotation.optional(),
        rules: z.array(ScheduleRule).max(MAX_RULES).optional(),
        buttons: ButtonOverrides.optional(),
        quietSleep: z.boolean().optional(),
        batterySaver: z.boolean().optional(),
        lowBatteryBadge: z.boolean().optional(),
        /** null = follow the global target, 'none' = no OTA, otherwise a version */
        otaTarget: z.union([FirmwareVersion, z.literal('none')]).nullable().optional(),
        otaMinBattery: z.number().int().min(0).max(100).optional(),
        panelInit: z.enum(['seeed', 'short']).optional(),
        cleanOnRefresh: z.boolean().optional(),
        boardFirst: z.boolean().optional(),
        soundNew: SoundChoice.optional(),
        quietStart: ClockTime.optional(),
        quietEnd: ClockTime.optional(),
      })
      .parse(req.body);
    const d = deviceOr404(id, reply);
    if (!d) return;
    const patch: Partial<Device> = { configRev: d.configRev + 1 };
    if (body.name !== undefined) patch.name = body.name;
    if (body.powerMode !== undefined) patch.powerMode = body.powerMode;
    if (body.syncIntervalS !== undefined) patch.syncIntervalS = body.syncIntervalS;
    if (body.minRefreshS !== undefined) patch.minRefreshS = body.minRefreshS;
    if (body.panelInit !== undefined) patch.panelInit = body.panelInit;
    if (body.cleanOnRefresh !== undefined) patch.cleanOnRefresh = body.cleanOnRefresh;
    if (body.boardFirst !== undefined) patch.boardFirst = body.boardFirst;
    if (body.soundNew !== undefined) patch.soundNew = body.soundNew;
    if (body.quietStart !== undefined) patch.quietStart = body.quietStart;
    if (body.quietEnd !== undefined) patch.quietEnd = body.quietEnd;
    if (body.playlist !== undefined) {
      patch.playlist = JSON.stringify(body.playlist);
      // the order changed: the index stays on the same page if it is still in the playlist
      const current = display.playlistPage(d)?.id;
      const i = body.playlist.findIndex((x) => x.pageId === current);
      patch.playlistIndex = i >= 0 ? i : 0;
    }
    if (body.rotation !== undefined && body.rotation !== d.rotation) {
      patch.rotation = body.rotation;
      patch.playlistStartedAt = now().toISOString();
    }
    if (body.rules !== undefined) {
      const ids = new Set(body.rules.map((r) => r.id));
      if (ids.size !== body.rules.length) return reply.code(400).send({ error: 'The rules have duplicate ids' });
      patch.rules = JSON.stringify(body.rules);
    }
    if (body.buttons !== undefined) {
      const bad = Object.entries(body.buttons).find(([k, b]) => (b.action === 'page' && !b.pageId) || (b.action === 'voice' && !k.endsWith('.long')));
      if (bad) return reply.code(400).send({ error: bad[1].action === 'page' ? 'The "Show page" action needs a page' : 'Voice note is only for a long press' });
      patch.buttons = JSON.stringify(body.buttons);
    }
    if (body.quietSleep !== undefined) patch.quietSleep = body.quietSleep;
    if (body.batterySaver !== undefined) patch.batterySaver = body.batterySaver;
    if (body.lowBatteryBadge !== undefined) patch.lowBatteryBadge = body.lowBatteryBadge;
    if (body.otaTarget !== undefined) {
      patch.otaTarget = body.otaTarget;
      // a new version selection = a new attempt even after failures
      Object.assign(patch, { otaFailVersion: null, otaFailCount: 0, otaFailAt: null });
    }
    if (body.otaMinBattery !== undefined) patch.otaMinBattery = body.otaMinBattery;
    db.update(schema.devices).set(patch).where(eq(schema.devices.id, id)).run();
    audit(req, 'device.update', { id, ...body });
    display.invalidate();
    return publicDevice(display.getDevice(id)!, display);
  });

  /**
   * Show a specific page: in the playlist it moves the index (and pauses the current rule),
   * otherwise it shows it for an hour (then back to the rules and the playlist).
   */
  /** "Up next" on Home: now + changes in the next hours (services/schedule.ts). */
  app.get('/api/devices/:id/upcoming', { preHandler: auth }, async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const q = z.object({ hours: z.coerce.number().int().min(1).max(48).default(12) }).parse(req.query);
    const d = deviceOr404(id, reply);
    if (!d) return;
    return { items: display.upcoming(d, q.hours) };
  });

  app.post('/api/devices/:id/show', { preHandler: auth }, async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const { pageId } = z.object({ pageId: z.string() }).parse(req.body);
    const d = deviceOr404(id, reply);
    if (!d) return;
    if (!display.publishedPages().some((p) => p.id === pageId)) return reply.code(400).send({ error: 'The page does not exist or is not published' });
    db.update(schema.devices).set(display.showPagePatch(d, pageId)).where(eq(schema.devices.id, id)).run();
    display.clearBoardFocus(id);
    display.markManual(id);
    audit(req, 'device.show', { id, pageId });
    display.invalidate();
    return publicDevice(display.getDevice(id)!, display);
  });

  app.post('/api/devices/:id/revoke', { preHandler: admin }, async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const d = deviceOr404(id, reply);
    if (!d) return;
    db.update(schema.devices).set({ revokedAt: now().toISOString() }).where(eq(schema.devices.id, id)).run();
    audit(req, 'device.revoke', { id });
    return { ok: true };
  });

  // ── pairing ────────────────────────────────────────────────────────────────
  app.get('/api/pairings', { preHandler: admin }, async () =>
    db
      .select({ mac: schema.pairings.mac, createdAt: schema.pairings.createdAt, approved: schema.pairings.approvedAt })
      .from(schema.pairings)
      .where(gt(schema.pairings.expiresAt, now().toISOString()))
      .all(),
  );

  /** "Add device": the 6-digit code from the display. The device picks up the token itself. */
  app.post('/api/pairings/approve', { preHandler: admin }, async (req, reply) => {
    const body = z.object({ code: z.string().regex(/^\d{6}$/), name: z.string().min(1).max(60).default('reTerminal') }).parse(req.body);
    const rows = db
      .select()
      .from(schema.pairings)
      .where(and(eq(schema.pairings.code, body.code), gt(schema.pairings.expiresAt, now().toISOString()), isNull(schema.pairings.approvedAt)))
      .all();
    if (rows.length === 0) return reply.code(404).send({ error: 'Unknown or expired code. Restart pairing on the device.' });
    if (rows.length > 1) return reply.code(409).send({ error: 'The code is ambiguous, restart pairing on the device.' });
    db.update(schema.pairings)
      .set({ approvedAt: now().toISOString(), approvedBy: req.user?.email ?? '?', deviceName: body.name })
      .where(eq(schema.pairings.id, rows[0]!.id))
      .run();
    audit(req, 'pairing.approve', { mac: rows[0]!.mac, name: body.name });
    return { ok: true, mac: rows[0]!.mac };
  });

  // ── pages ──────────────────────────────────────────────────────────────────
  app.get('/api/pages', { preHandler: auth }, async () =>
    db
      .select()
      .from(schema.pages)
      .orderBy(schema.pages.sortOrder)
      .all()
      .map((p) => ({
        id: p.id,
        name: p.name,
        sortOrder: p.sortOrder,
        publishedVersion: p.publishedVersion,
        updatedAt: p.updatedAt,
        published: p.published !== null,
        system: SYSTEM_PAGES.has(p.id),
        // the draft differs from what is on the display (unpublished page: false)
        draftChanged: p.published !== null && p.draft !== p.published,
      })),
  );

  const pageRow = (id: string) => db.select().from(schema.pages).where(eq(schema.pages.id, id)).get();

  /** Unique id from the name slug: "morning-page", "morning-page-2"… */
  const uniquePageId = (name: string) => {
    const base = slugify(name);
    if (!pageRow(base)) return base;
    for (let i = 2; ; i++) {
      const id = `${base}-${i}`;
      if (!pageRow(id)) return id;
    }
  };

  /** A new unpublished page (draft only), at the end of the order. */
  const createDraft = (req: FastifyRequest, input: Omit<Page, 'id'>) => {
    const id = uniquePageId(input.name);
    const page = Page.parse({ ...input, id });
    const json = JSON.stringify(page);
    const top = db.select({ m: max(schema.pages.sortOrder) }).from(schema.pages).get()?.m ?? -1;
    db.insert(schema.pages)
      .values({ id, name: page.name, sortOrder: top + 1, published: null, publishedVersion: 0, draft: json, updatedAt: now().toISOString(), updatedBy: req.user?.email ?? null })
      .run();
    return page;
  };

  /**
   * New page: `{name, orientation?}` = empty (white background), or a whole `Page` JSON (import;
   * the original id is ignored). Not published.
   */
  app.post('/api/pages', { preHandler: auth, bodyLimit: 2 * 1024 * 1024 }, async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const isImport = typeof body === 'object' && ('elements' in body || 'schemaVersion' in body);
    let input: Omit<Page, 'id'>;
    if (isImport) {
      const { id: _id, ...rest } = Page.parse({ ...body, id: 'import' });
      input = rest;
    } else {
      const b = NewPageBody.parse(body);
      const { id: _id, ...rest } = Page.parse({ id: 'new', name: b.name, orientation: b.orientation, background: 'white', elements: [] });
      input = rest;
    }
    const page = createDraft(req, input);
    audit(req, isImport ? 'page.import' : 'page.create', { id: page.id, name: page.name });
    return reply.code(201).send({ id: page.id, name: page.name });
  });

  /** A copy of the draft under a new id, unpublished. */
  app.post('/api/pages/:id/duplicate', { preHandler: auth }, async (req, reply) => {
    const { id } = PageIdParam.parse(req.params);
    const { name } = z.object({ name: z.string().trim().min(1).max(120).optional() }).parse(req.body ?? {});
    const p = pageRow(id);
    if (!p) return reply.code(404).send({ error: 'Page not found' });
    const { id: _id, ...rest } = Page.parse(JSON.parse(p.draft));
    const page = createDraft(req, { ...rest, name: name ?? `${p.name} (copy)`.slice(0, 120) });
    audit(req, 'page.duplicate', { from: id, id: page.id });
    return reply.code(201).send({ id: page.id, name: page.name });
  });

  /** Deletes the page and its versions and removes it from device playlists. */
  app.delete('/api/pages/:id', { preHandler: admin }, async (req, reply) => {
    const { id } = PageIdParam.parse(req.params);
    if (SYSTEM_PAGES.has(id)) return reply.code(400).send({ error: 'A system page cannot be deleted' });
    const p = pageRow(id);
    if (!p) return reply.code(404).send({ error: 'Page not found' });
    db.transaction((tx) => {
      tx.delete(schema.pageVersions).where(eq(schema.pageVersions.pageId, id)).run();
      tx.delete(schema.pages).where(eq(schema.pages.id, id)).run();
      for (const d of tx.select({ id: schema.devices.id, playlist: schema.devices.playlist }).from(schema.devices).all()) {
        let ids: unknown;
        try {
          ids = JSON.parse(d.playlist);
        } catch {
          continue;
        }
        const items = parsePlaylist(d.playlist);
        if (!Array.isArray(ids) || !items.some((x) => x.pageId === id)) continue;
        tx.update(schema.devices)
          .set({ playlist: JSON.stringify(items.filter((x) => x.pageId !== id)) })
          .where(eq(schema.devices.id, d.id))
          .run();
      }
    });
    audit(req, 'page.delete', { id, name: p.name });
    display.touch('pages');
    return { ok: true };
  });

  /** Rename, order, unpublish (the display stops showing the page). */
  app.patch('/api/pages/:id', { preHandler: auth }, async (req, reply) => {
    const { id } = PageIdParam.parse(req.params);
    const body = z
      .object({
        name: z.string().trim().min(1).max(120).optional(),
        sortOrder: z.number().int().min(-1000).max(100000).optional(),
        unpublish: z.literal(true).optional(),
      })
      .parse(req.body ?? {});
    const p = pageRow(id);
    if (!p) return reply.code(404).send({ error: 'Page not found' });
    if (body.unpublish && SYSTEM_PAGES.has(id)) return reply.code(400).send({ error: 'A system page cannot be unpublished' });
    const patch: Partial<typeof schema.pages.$inferInsert> = { updatedAt: now().toISOString(), updatedBy: req.user?.email ?? null };
    if (body.name !== undefined) {
      patch.name = body.name;
      // the name also in the JSON of the draft and the published version (otherwise a rename would look like a draft change)
      patch.draft = JSON.stringify({ ...(JSON.parse(p.draft) as object), name: body.name });
      if (p.published) patch.published = JSON.stringify({ ...(JSON.parse(p.published) as object), name: body.name });
    }
    if (body.sortOrder !== undefined) patch.sortOrder = body.sortOrder;
    if (body.unpublish) patch.published = null;
    db.update(schema.pages).set(patch).where(eq(schema.pages.id, id)).run();
    audit(req, 'page.update', { id, ...body });
    display.touch('pages');
    const r = pageRow(id)!;
    return { id: r.id, name: r.name, sortOrder: r.sortOrder, published: r.published !== null, publishedVersion: r.publishedVersion, updatedAt: r.updatedAt };
  });

  app.get('/api/pages/:id', { preHandler: auth }, async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const p = db.select().from(schema.pages).where(eq(schema.pages.id, id)).get();
    if (!p) return reply.code(404).send({ error: 'Page not found' });
    return { ...p, draft: JSON.parse(p.draft), published: p.published ? JSON.parse(p.published) : null };
  });

  /** Saving the draft (autosave). The display shows only the published version. */
  app.put('/api/pages/:id', { preHandler: auth, bodyLimit: 2 * 1024 * 1024 }, async (req) => {
    const { id } = z.object({ id: z.string().min(1).max(64) }).parse(req.params);
    const page = Page.parse({ ...(req.body as object), id });
    const at = now().toISOString();
    const json = JSON.stringify(page);
    db.insert(schema.pages)
      .values({ id, name: page.name, draft: json, updatedAt: at, updatedBy: req.user?.email ?? null })
      .onConflictDoUpdate({ target: schema.pages.id, set: { name: page.name, draft: json, updatedAt: at, updatedBy: req.user?.email ?? null } })
      .run();
    return { ok: true, updatedAt: at };
  });

  app.post('/api/pages/:id/publish', { preHandler: auth }, async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    // show: also show the page on the devices right away (the "Publish to display" button)
    const { show } = z.object({ show: z.boolean().optional() }).parse(req.body ?? {});
    const p = db.select().from(schema.pages).where(eq(schema.pages.id, id)).get();
    if (!p) return reply.code(404).send({ error: 'Page not found' });
    const version = p.publishedVersion + 1;
    const at = now().toISOString();
    db.transaction((tx) => {
      tx.update(schema.pages).set({ published: p.draft, publishedVersion: version }).where(eq(schema.pages.id, id)).run();
      tx.insert(schema.pageVersions).values({ pageId: id, version, json: p.draft, createdAt: at, createdBy: req.user?.email ?? null }).run();
    });
    audit(req, 'page.publish', { id, version, show: !!show });
    display.touch('pages');
    const shownOn = show ? display.showEverywhere(id) : 0;
    return { ok: true, version, shown_on: shownOn, display_eta: hub.eta() };
  });

  /**
   * "Publish to display" from the page list: publishes only if the draft changed (or
   * the page is not published yet), and shows the page on all devices right away.
   */
  app.post('/api/pages/:id/show', { preHandler: auth }, async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const p = db.select().from(schema.pages).where(eq(schema.pages.id, id)).get();
    if (!p) return reply.code(404).send({ error: 'Page not found' });
    let version = p.publishedVersion;
    const publishNow = p.published === null || p.published !== p.draft;
    if (publishNow) {
      version = p.publishedVersion + 1;
      const at = now().toISOString();
      db.transaction((tx) => {
        tx.update(schema.pages).set({ published: p.draft, publishedVersion: version }).where(eq(schema.pages.id, id)).run();
        tx.insert(schema.pageVersions).values({ pageId: id, version, json: p.draft, createdAt: at, createdBy: req.user?.email ?? null }).run();
      });
      audit(req, 'page.publish', { id, version, show: true });
      display.touch('pages');
    }
    const shownOn = display.showEverywhere(id);
    audit(req, 'page.show', { id, devices: shownOn });
    return { ok: true, version, published_now: publishNow, shown_on: shownOn, display_eta: hub.eta() };
  });

  app.get('/api/pages/:id/versions', { preHandler: auth }, async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    return db
      .select({ version: schema.pageVersions.version, createdAt: schema.pageVersions.createdAt, createdBy: schema.pageVersions.createdBy })
      .from(schema.pageVersions)
      .where(eq(schema.pageVersions.pageId, id))
      .orderBy(desc(schema.pageVersions.version))
      .all();
  });

  const versionRow = (id: string, version: number) =>
    db
      .select()
      .from(schema.pageVersions)
      .where(and(eq(schema.pageVersions.pageId, id), eq(schema.pageVersions.version, version)))
      .get();
  const VersionParams = PageIdParam.extend({ version: z.coerce.number().int().min(1) });

  /** Content of one published version (preview before restoring). */
  app.get('/api/pages/:id/versions/:version', { preHandler: auth }, async (req, reply) => {
    const { id, version } = VersionParams.parse(req.params);
    const v = versionRow(id, version);
    if (!v) return reply.code(404).send({ error: 'Version not found' });
    return { version: v.version, createdAt: v.createdAt, createdBy: v.createdBy, page: Page.parse(JSON.parse(v.json)) };
  });

  /** Restores a version into the draft (does not publish; the id and the current page name stay). */
  app.post('/api/pages/:id/restore', { preHandler: auth }, async (req, reply) => {
    const { id } = PageIdParam.parse(req.params);
    const { version } = z.object({ version: z.number().int().min(1) }).parse(req.body);
    const p = pageRow(id);
    if (!p) return reply.code(404).send({ error: 'Page not found' });
    const v = versionRow(id, version);
    if (!v) return reply.code(404).send({ error: 'Version not found' });
    const page = Page.parse({ ...(JSON.parse(v.json) as object), id, name: p.name });
    const at = now().toISOString();
    db.update(schema.pages).set({ draft: JSON.stringify(page), updatedAt: at, updatedBy: req.user?.email ?? null }).where(eq(schema.pages.id, id)).run();
    audit(req, 'page.restore', { id, version });
    return { ok: true, version, updatedAt: at, draft: page };
  });

  /** Preview of a saved page (the published version, otherwise the draft). */
  app.get('/api/pages/:id/preview.png', { preHandler: auth }, async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const q = z.object({ palette: Palette, source: z.enum(['published', 'draft']).default('published') }).parse(req.query);
    const p = db.select().from(schema.pages).where(eq(schema.pages.id, id)).get();
    if (!p) return reply.code(404).send({ error: 'Page not found' });
    const json = q.source === 'published' && p.published ? p.published : p.draft;
    const r = await hub.pagePreview(Page.parse(JSON.parse(json)), q.palette);
    const png = r.png;
    return reply.header('Content-Type', 'image/png').header('X-Frame-Etag', r.etag).header('Cache-Control', 'no-store').send(png);
  });

  /**
   * "As on the display" preview: the server renders the posted draft with the same code
   * that goes to the device. Saves nothing.
   */
  app.post('/api/render/preview.png', { preHandler: auth, bodyLimit: 2 * 1024 * 1024 }, async (req, reply) => {
    const q = z.object({ palette: Palette }).parse(req.query);
    const page = Page.parse(req.body);
    const r = await hub.pagePreview(page, q.palette);
    const png = r.png;
    return reply
      .header('Content-Type', 'image/png')
      .header('X-Frame-Etag', r.etag)
      .header('X-Truncated', r.truncated.join(','))
      .header('Cache-Control', 'no-store')
      .send(png);
  });
}
