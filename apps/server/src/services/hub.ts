import { eq } from 'drizzle-orm';
import { Page, SoundChoice, type DisplayEta, type DurationFields, type ImageOptions, type StepsPerson, type TextMessageSpecInput } from '@inkhub/protocol';
import { BOARD_PAGE_ID } from '@inkhub/render-core';
import { schema, type Db } from '../db/index.js';
import { toDto, type BoardRow, type BoardService } from './board.js';
import { STEPS_KEY, type Device, type DisplayService } from './display.js';
import type { StepsData } from '@inkhub/render-core';
import type { ImageStore, StoredImage } from './images.js';
import { KvStore } from './kv.js';
import type { MessageDto, MessageService } from './messages.js';
import { frameToPng } from './renderer.js';
import type { WebhookService } from './webhooks.js';
import { batteryHealthSummary } from './battery.js';

/**
 * Shared logic for the web and the ext API ("one service on the server, the only difference
 * is authentication"). Routes only validate the input and call in here.
 */

export interface Actor {
  /** displayed author name (signature of a note or message) */
  name: string;
  /** for the audit log: identifier of the logged-in user, `token:<name>` from the ext API */
  audit: string;
  source: 'web' | 'hermes' | 'button' | 'import' | 'voice';
}

const REFRESH_PREFIX = 'refresh:';

/** Compares names of step people ignoring diacritics and case ("Zoë" = "zoe"). */
export function personKey(name: string): string {
  return name.normalize('NFD').replace(/\p{M}/gu, '').trim().toLowerCase();
}
const SOUNDTEST_PREFIX = 'soundtest:';

export class Hub {
  readonly kv: KvStore;

  constructor(
    private readonly db: Db,
    private readonly now: () => Date,
    readonly display: DisplayService,
    readonly board: BoardService,
    readonly messages: MessageService,
    readonly images: ImageStore,
    readonly webhooks: WebhookService,
  ) {
    this.kv = new KvStore(db, now);
  }

  audit(actor: Actor | string, action: string, detail: unknown): void {
    this.db
      .insert(schema.auditLog)
      .values({ at: this.now().toISOString(), actor: typeof actor === 'string' ? actor : actor.audit, action, detail: JSON.stringify(detail) })
      .run();
  }

  eta(): DisplayEta {
    return this.display.displayEtaAll();
  }

  // ── board ──────────────────────────────────────────────────────────────────
  boardActive() {
    const items = this.board.active().map(toDto);
    return { count: items.length, messages: items };
  }

  boardAdd(input: { text: string; sender?: string; title?: string | null; sound?: string }, actor: Actor) {
    const row = this.board.add({ text: input.text, sender: input.sender ?? actor.name, title: input.title ?? null, source: actor.source, sound: input.sound ?? null });
    this.audit(actor, 'board.add', { id: row.id, text: row.text.slice(0, 200) });
    return { message: toDto(row), display_eta: this.eta() };
  }

  boardArchive(id: number, actor: Actor) {
    const row = this.board.archiveOne(id, actor.audit);
    if (row) this.audit(actor, 'board.archive', { id });
    return row ? { archived: 1, messages: [toDto(row)] } : null;
  }

  boardOnly(id: number, actor: Actor) {
    const rows = this.board.keepOnly(id, actor.audit);
    if (rows) this.audit(actor, 'board.only', { id, archived: rows.map((r) => r.id) });
    return rows ? { archived: rows.length, kept: id, messages: rows.map(toDto) } : null;
  }

  boardClear(actor: Actor) {
    const rows = this.board.clear(actor.audit);
    this.audit(actor, 'board.clear', { archived: rows.map((r) => r.id) });
    return { archived: rows.length, messages: rows.map(toDto) };
  }

  /** webhook eink.ack (payload compatible with the original Hermes integration) */
  emitAck(items: BoardRow[], by: string): void {
    this.webhooks.emit('eink.ack', {
      count: items.length,
      by,
      messages: items.map((m) => ({ id: m.id, sender: m.sender, text: m.text, created_at: m.createdAt })),
    });
  }

  /** Green button double press (the ack action): mark the board and active messages as done. */
  ackFromButton(device: Device): void {
    const rows = this.board.clear('button');
    const msgs = this.messages.ackActive();
    this.audit(`device:${device.name}`, 'device.ack', { board: rows.map((r) => r.id), messages: msgs.map((m) => m.id) });
  }

  // ── full-screen messages ───────────────────────────────────────────────────
  private messageResult(id: string) {
    const m = this.messages.get(id)!;
    return { message: this.messageDto(m.id)!, display_eta: this.eta() };
  }

  messageDto(id: string): (MessageDto & { preview_url: string }) | null {
    const m = this.messages.get(id);
    return m ? { ...this.messages.toDto(m), preview_url: `/api/ext/v1/messages/${m.id}/preview.png` } : null;
  }

  showText(spec: TextMessageSpecInput, dur: DurationFields, actor: Actor) {
    const m = this.messages.create('text', spec, { ...dur, title: spec.text.replace(/\s+/g, ' ').slice(0, 80), author: actor.name, source: actor.source });
    this.audit(actor, 'message.text', { id: m.id, text: spec.text.slice(0, 200) });
    return this.messageResult(m.id);
  }

  showPage(pageRef: string, dur: DurationFields, actor: Actor) {
    const row = this.display.findPage(pageRef);
    if (!row) return null;
    const m = this.messages.create('page', { pageId: row.id }, { ...dur, title: row.name, author: actor.name, source: actor.source });
    this.audit(actor, 'message.page', { id: m.id, page: row.id });
    return this.messageResult(m.id);
  }

  showImage(img: StoredImage, o: ImageOptions, actor: Actor) {
    const m = this.messages.create(
      'image',
      { imageId: img.id, fit: o.fit, dither: o.dither, caption: o.caption ?? null },
      { ...o, title: o.caption || 'Image', author: actor.name, source: actor.source },
    );
    this.audit(actor, 'message.image', { id: m.id, image: img.id });
    return { id: img.id, preview_url: `/api/ext/v1/images/${img.id}/preview.png`, ...this.messageResult(m.id) };
  }

  cancelMessage(id: string, actor: Actor) {
    const m = this.messages.cancel(id, actor.audit);
    if (m) this.audit(actor, 'message.cancel', { id });
    return m ? this.messageDto(m.id) : null;
  }

  /** Resend: a new message with the same content and the original duration. */
  resendMessage(id: string, actor: Actor) {
    const m = this.messages.get(id);
    if (!m) return null;
    const spec = JSON.parse(m.spec) as never;
    const minutes = m.endsAt ? Math.max(1, Math.round((Date.parse(m.endsAt) - Date.parse(m.startsAt)) / 60000)) : undefined;
    const base = { beep: m.beep, sound: (m.sound ?? undefined) as DurationFields['sound'] };
    const dur: DurationFields = m.untilAck ? { until: 'ack', ...base } : minutes ? { duration_min: Math.min(1440, minutes), ...base } : { until: 'manual', ...base };
    const copy = this.messages.create(m.kind as never, spec, { ...dur, title: m.title, author: actor.name, source: actor.source });
    this.audit(actor, 'message.resend', { id: copy.id, from: id });
    return this.messageResult(copy.id);
  }

  async messagePreview(id: string, palette: 'ideal' | 'perceived'): Promise<Buffer | null> {
    const m = this.messages.get(id);
    if (!m) return null;
    const page = this.display.messagePageFor(m);
    if (!page) return null;
    return frameToPng(this.display.renderPreview(page).frame, palette);
  }

  async pagePreview(page: Page, palette: 'ideal' | 'perceived') {
    const r = this.display.renderPreview(page);
    return { png: await frameToPng(r.frame, palette), etag: r.etag, truncated: r.truncated };
  }

  // ── steps, Push, refresh ───────────────────────────────────────────────────
  /**
   * A new steps record. Anyone missing from it (e.g. Garmin temporarily blocked the kids leaderboard) keeps
   * their last value from today and their own time – they do not disappear from the display.
   */
  /** people (lowercase) whose steps come from a connector – the ext API (Hermes) does not write them */
  stepsOwnedBy: () => Set<string> = () => new Set();

  /** Steps from the ext API (Hermes): people provided by a connector (Garmin) are skipped. */
  setStepsExt(people: StepsPerson[]) {
    const owned = this.stepsOwnedBy();
    const kept = people.filter((p) => !owned.has(personKey(p.name)));
    // nothing new (the connector provided everything): the update time does not change
    if (!kept.length && people.length) return { stored: 0, skipped: people.length, people: this.display.steps().people };
    return { ...this.setSteps(kept), skipped: people.length - kept.length };
  }

  /** `drop` = names that should disappear from the widget right away (e.g. a renamed kid from a connector). */
  setSteps(people: StepsPerson[], opts: { drop?: string[] } = {}) {
    const drop = new Set((opts.drop ?? []).map(personKey));
    const at = this.now().toISOString();
    const day = (iso: string) => new Intl.DateTimeFormat('en-CA', { timeZone: this.display.timeZone }).format(new Date(iso));
    const today = day(at);
    const fresh = new Map(people.map((p) => [p.name, { ...p, updatedAt: at }]));
    const merged: StepsData['people'] = [];
    for (const old of this.display.steps().people) {
      if (drop.has(personKey(old.name)) && !fresh.has(old.name)) continue;
      const now = fresh.get(old.name);
      if (now) {
        merged.push(now);
        fresh.delete(old.name);
      } else if (old.updatedAt && day(old.updatedAt) === today) {
        merged.push(old);
      }
    }
    merged.push(...fresh.values());
    const out = merged.slice(0, 6);
    this.kv.set(STEPS_KEY, JSON.stringify(out));
    this.display.touch('steps');
    return { stored: people.length, people: out };
  }

  getSteps() {
    const s = this.display.steps();
    return { updated_at: s.updatedAt, people: s.people };
  }

  push(key: string, value: unknown) {
    const k = `push:${key}`;
    const json = JSON.stringify(value);
    const changed = this.kv.get(k)?.value !== json;
    this.kv.set(k, json);
    // pages with a Push source have the data in bindings (cache key); wake the long-poll right away
    if (changed) this.display.touch('pages');
    return { stored: true, key };
  }

  /** Refresh (and clear) the display on the next contact. */
  requestRefresh(actor: Actor) {
    for (const d of this.devices()) this.kv.set(`${REFRESH_PREFIX}${d.id}`, '1');
    this.audit(actor, 'device.refresh', {});
    this.display.invalidate();
    return { display_eta: this.eta() };
  }

  /** true once after requestRefresh (the device gets force_refresh + clean). */
  consumeRefresh(deviceId: string): boolean {
    const k = `${REFRESH_PREFIX}${deviceId}`;
    if (!this.kv.get(k)) return false;
    this.kv.delete(k);
    return true;
  }

  /**
   * Sound test from the web: on the next sync the device redraws the display (firmware 0.1.3 plays
   * the melody only after showing a frame) and plays the jingle – even during quiet hours.
   */
  requestSoundTest(device: Device, jingle: SoundChoice, actor: Actor) {
    this.kv.set(`${SOUNDTEST_PREFIX}${device.id}`, jingle);
    this.audit(actor, 'device.sound_test', { id: device.id, jingle });
    this.display.invalidate();
    return { jingle, display_eta: this.display.displayEta(device) };
  }

  /** The test jingle once after requestSoundTest, otherwise null. */
  consumeSoundTest(deviceId: string): SoundChoice | null {
    const k = `${SOUNDTEST_PREFIX}${deviceId}`;
    const row = this.kv.get(k);
    if (!row) return null;
    this.kv.delete(k);
    const r = SoundChoice.safeParse(row.value);
    return r.success ? r.data : 'notify';
  }

  /** A refresh or sound test is waiting for the device (the long-poll returns right away). */
  hasPendingKick(deviceId: string): boolean {
    return !!this.kv.get(`${REFRESH_PREFIX}${deviceId}`) || !!this.kv.get(`${SOUNDTEST_PREFIX}${deviceId}`);
  }

  devices(): Device[] {
    return this.db.select().from(schema.devices).all().filter((d) => !d.revokedAt);
  }

  // ── status ─────────────────────────────────────────────────────────────────
  deviceStatus(d: Device) {
    let t: Record<string, unknown> = {};
    try {
      t = d.lastTelemetry ? (JSON.parse(d.lastTelemetry) as Record<string, unknown>) : {};
    } catch {
      t = {};
    }
    const target = this.display.target(d);
    return {
      id: d.id,
      name: d.name,
      online: this.display.isOnline(d),
      usb: d.lastUsb,
      battery_pct: (t.battery_pct as number | undefined) ?? null,
      battery_mv: (t.battery_mv as number | undefined) ?? null,
      temp_c: (t.temp_c as number | undefined) ?? null,
      humidity: (t.humidity as number | undefined) ?? null,
      last_seen_at: d.lastSeenAt,
      next_wake_at: d.nextWakeAt,
      shown_at: d.shownAt,
      showing: { kind: target.kind, title: target.kind === 'board' ? 'Board' : target.title },
      /** the display already shows `showing` (otherwise it waits for the wake-up / long-poll, see display_eta) */
      up_to_date: !!d.shownEtag && d.shownEtag === this.display.targetEtag(d),
      firmware: d.fw ?? null,
      display_eta: this.display.displayEta(d),
      /** battery and restarts (firmware 0.3.1): level unknown|ok|watch|bad and a sentence */
      battery_health: batteryHealthSummary(d),
    };
  }

  status() {
    const active = this.messages.active();
    return {
      devices: this.devices().map((d) => this.deviceStatus(d)),
      board: { count: this.board.active().length },
      message: active ? this.messageDto(active.id) : null,
    };
  }

  pages() {
    return {
      pages: this.display
        .publishedPages()
        .map((p) => ({ id: p.id, name: p.name, system: p.id === BOARD_PAGE_ID })),
    };
  }

  device(id: string): Device | null {
    return this.db.select().from(schema.devices).where(eq(schema.devices.id, id)).get() ?? null;
  }
}
