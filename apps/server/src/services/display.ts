import { randomUUID } from 'node:crypto';
import { asc, eq, isNotNull } from 'drizzle-orm';
import {
  DEVICE_API_PREFIX,
  Page,
  WAIT_MAX_S,
  buttonMap,
  voiceKeys,
  ButtonOverrides,
  type ButtonBinding,
  type ButtonKey,
  type PlaylistItem,
  type Rotation,
  type ScheduleRule,
  type WakeReason,
  type DisplayEta,
  inQuietHours,
  tuneOf,
  type SoundChoice,
  type PressType,
  type SyncResponse,
  type Telemetry,
  type TextMessageSpecInput,
} from '@inkhub/protocol';
import {
  BOARD_PAGE_ID,
  boardPage,
  formatTime,
  imagePage,
  calendarTimeKey,
  localDateKey,
  messagePage,
  STEPS_PAGE_ID,
  timeKey,
  type RasterImage,
  type RenderData,
  type StepsData,
  locationKey,
  type WeatherData,
  albumImageId,
  TIME_ELEMENT_TYPES,
  usesBindings,
  type ButtonHints,
} from '@inkhub/render-core';
import type { Db } from '../db/index.js';
import { schema } from '../db/index.js';
import type { BoardService } from './board.js';
import type { ImageStore } from './images.js';
import type { WeatherService } from './weather.js';
import { buildVars } from './vars.js';
import { createHash } from 'node:crypto';
import type { ImageSpec, MessageRow, MessageService, PageSpec } from './messages.js';
import { placeholderPage, SEED_PAGES } from './seed.js';
import { renderToEif } from './renderer.js';
import type { ScriptRun } from './sandbox.js';
/** a voice note keeps the board in front at most this long */
export const BOARD_FOCUS_MIN = 60;
const BOARD_FOCUS_PREFIX = 'boardFocus:';
/** time of the last manual page selection (web, button, publishing) */
const MANUAL_PREFIX = 'manualAt:';

import {
  activeRule,
  advanceByTime,
  batterySaver,
  nextRuleBoundary,
  parsePlaylist,
  parseRules,
  quietEndsAt,
  quietStartsAt,
  ruleWindowEnd,
} from './schedule.js';

export type Device = typeof schema.devices.$inferSelect;

/** An "Up next" item (GET /api/devices/:id/upcoming). */
export interface UpcomingItem {
  at: string;
  until: string | null;
  pageId: string | null;
  pageName: string;
  reason: 'playlist' | 'rule' | 'quiet' | 'board' | 'message' | 'manual';
}
type PageRow = typeof schema.pages.$inferSelect;

export type Clock = () => Date;

/** What happens on a press; defaults and mapping in `@inkhub/protocol` schedule.ts. */
export type ButtonAction = ButtonBinding['action'];

/** A manually selected page (the "show page" button, web) stays this long, then back. */
export const OVERRIDE_S = 60 * 60;
/** Wake-up after quiet hours end: a margin so the end has passed. */
const QUIET_MARGIN_S = 30;

export interface SyncOptions {
  feedback?: SyncResponse['feedback'];
  /** redraw even the same frame (refresh, sound test) */
  force?: boolean;
  /** the change was triggered by a person (button): ignores quiet hours */
  human?: boolean;
  /** wake-up reason from telemetry (rotation "on every wake-up") */
  wake?: WakeReason | null;
  /** sound test from the web: the melody regardless of quiet hours */
  testSound?: SoundChoice | null;
}

export const STEPS_KEY = 'steps';
/** below this battery percentage a badge in the display corner (the device `lowBatteryBadge` switch) */
export const LOW_BATTERY_PCT = 20;

/**
 * Low battery badge at the very edge of the top right corner: white background (readable on
 * any background), red 12 px text. A portrait page has a 480 × 800 canvas.
 */
export function withLowBatteryBadge(page: Page, label: string): Page {
  const w = 104;
  const h = 18;
  const pageW = page.orientation === 'portrait' ? 480 : 800;
  const badge = {
    id: '__low_battery',
    name: 'Low battery',
    type: 'text' as const,
    x: pageW - w,
    y: 0,
    w,
    h,
    rotation: 0,
    locked: true,
    hidden: false,
    groupId: null,
    style: { fill: 'white' as const, pattern: null, stroke: null, strokeWidth: 0, radius: 0, dash: null },
    bindings: {},
    visibleIf: null,
    render: { mode: 'crisp' as const, threshold: 128, dither: null },
    props: { text: label, font: 'DejaVu Sans' as const, size: 12, bold: true, italic: false, color: 'red' as const, align: 'right' as const, valign: 'middle' as const, lineHeight: 1, padding: 3, wrap: false, autoscale: false, minSize: 12, ellipsis: false },
  };
  return { ...page, elements: [...page.elements, badge] };
}

/** A device on battery is offline when it does not check in within 10 min after the planned wake-up. */
const OFFLINE_GRACE_MS = 10 * 60_000;
/** On USB it holds a long-poll (max 50 s), silence longer than 2 min = offline. */
const OFFLINE_USB_MS = 2 * 60_000;

interface Waiter {
  deviceId: string;
  wake: () => void;
}

export interface Target {
  kind: 'message' | 'board' | 'page' | 'placeholder';
  /** why the page is up (UI): playlist, time rule, manual selection */
  reason?: 'playlist' | 'rule' | 'override' | 'board-focus';
  title: string;
  /** frame cache key; same key = same image */
  cacheKey: string;
  /** for frames.page_id: page id, `board`, `msg:<id>` */
  frameOwner: string | null;
  build: () => { page: Page; data: RenderData };
  message?: MessageRow;
}

export interface DisplayDeps {
  timeZone: string;
  images: ImageStore;
  weather?: WeatherService;
  /** weather icons `<set>/<name>` (loaded at startup) */
  icons?: ReadonlyMap<string, unknown>;
  /** Push source data (`POST /api/ext/v1/push/{key}`) */
  push?: (key: string) => unknown;
  /** calendar and warnings (the services are attached in app.ts when they exist) */
  calendar?: () => import('@inkhub/render-core').CalendarData | null;
  warnings?: () => import('@inkhub/render-core').WarningsData | null;
  /** warnings key: also changes when a warning takes effect ("from 16:00" → "until …") */
  warningsKey?: () => string;
  /** calendar key without the sync time (otherwise a new frame every 5 min) */
  calendarKey?: () => string;
  /** custom source data (HTTP/webhook); it is in bindings, so it changes the cache key via the value hash */
  custom?: (id: string) => unknown;
  /** Garmin connector (page source `garmin`) */
  garmin?: () => import('./connectors/garmin.js').GarminData | null;
  garminKidName?: (k: { id: string; name: string }) => string;
  /** kids savings (element and source `savings`) */
  savings?: () => import('@inkhub/render-core').SavingsData | null;
  /** page script `prepare(data, ctx)`: the result is added to the binding values */
  pageScript?: (page: Page, vars: Record<string, unknown>) => { vars: Record<string, unknown>; run: ScriptRun | null };
}

/**
 * The core: what belongs on the device (message > board > playlist), its frame (etag) and the
 * sync response. Frames are content-addressed; same content = same etag = no refresh.
 */
export class DisplayService {
  private frameCache = new Map<string, string>();
  private waiters = new Set<Waiter>();
  private rev = { board: 0, steps: 0 };
  private board?: BoardService;
  private messages?: MessageService;
  /** the ack action (green button double press): mark the board and messages as done (wired in app.ts) */
  onAck: (device: Device) => void = () => {};
  /** a button with the "custom webhook" action (wired in app.ts) */
  onButtonWebhook: (device: Device, key: ButtonKey, press: PressType, tag: string) => void = () => {};
  /** OTA offer for the device (wired in app.ts, firmware service) */
  otaOffer: (device: Device) => SyncResponse['ota'] = () => null;
  /** is a one-off action (refresh, sound test) waiting for the device? /wait then returns right away */
  pendingKick: (deviceId: string) => boolean = () => false;
  private lastTimeKey = '';

  constructor(
    private readonly db: Db,
    readonly now: Clock = () => new Date(),
    private readonly deps: DisplayDeps,
  ) {}

  attach(board: BoardService, messages: MessageService): void {
    this.board = board;
    this.messages = messages;
  }

  get timeZone(): string {
    return this.deps.timeZone;
  }

  // ── pages ──────────────────────────────────────────────────────────────────
  seedIfEmpty(): void {
    const any = this.db.select({ id: schema.pages.id }).from(schema.pages).limit(1).all();
    if (!any.length) SEED_PAGES.forEach((input, i) => this.insertPage(input, i));
    this.ensureSystemPages();
  }

  private insertPage(input: unknown, sortOrder: number): void {
    const at = this.now().toISOString();
    const page = Page.parse(input);
    const json = JSON.stringify(page);
    this.db
      .insert(schema.pages)
      .values({ id: page.id, name: page.name, sortOrder, published: json, publishedVersion: 1, draft: json, updatedAt: at, updatedBy: 'seed' })
      .run();
    this.db.insert(schema.pageVersions).values({ pageId: page.id, version: 1, json, createdAt: at, createdBy: 'seed' }).run();
  }

  /**
   * The board always exists (F4); it is created in an older DB too. Steps is a normal
   * page (the Steps widget goes on any page) – it can be deleted and is not created again.
   */
  private ensureSystemPages(): void {
    for (const [i, input] of [boardPage()].entries()) {
      const exists = this.db.select({ id: schema.pages.id }).from(schema.pages).where(eq(schema.pages.id, input.id)).get();
      if (!exists) this.insertPage(input, -2 + i);
    }
  }

  publishedPages(): PageRow[] {
    return this.db.select().from(schema.pages).where(isNotNull(schema.pages.published)).orderBy(asc(schema.pages.sortOrder), asc(schema.pages.name)).all();
  }

  /**
   * Items in the rotation with durations: the playlist, or all published pages (the board is shown
   * by a rule, not the rotation). Unpublished and deleted pages are skipped.
   */
  playlistEntries(device: Device): { row: PageRow; durationS: number | null }[] {
    const all = this.publishedPages();
    const items: PlaylistItem[] = parsePlaylist(device.playlist);
    if (!items.length) {
      return all.filter((p) => !device.boardFirst || p.id !== BOARD_PAGE_ID).map((row) => ({ row, durationS: null as number | null }));
    }
    const byId = new Map(all.map((p) => [p.id, p]));
    return items.flatMap((it) => {
      const row = byId.get(it.pageId);
      return row ? [{ row, durationS: it.durationS }] : [];
    });
  }

  /** Pages in the rotation (playlist order). */
  playlistFor(device: Device): PageRow[] {
    return this.playlistEntries(device).map((e) => e.row);
  }

  private playlistEntry(device: Device): { row: PageRow; durationS: number | null } | null {
    const list = this.playlistEntries(device);
    if (!list.length) return null;
    const i = ((device.playlistIndex % list.length) + list.length) % list.length;
    return list[i] ?? null;
  }

  playlistPage(device: Device): PageRow | null {
    return this.playlistEntry(device)?.row ?? null;
  }

  rulesOf(device: Device): ScheduleRule[] {
    return parseRules(device.rules);
  }

  /** The active time rule (regardless of a pause by button). */
  ruleNow(device: Device, at = this.now()): { rule: ScheduleRule; row: PageRow } | null {
    const rules = this.rulesOf(device);
    if (!rules.length) return null;
    const byId = new Map(this.publishedPages().map((p) => [p.id, p]));
    const rule = activeRule(rules, at, this.deps.timeZone, (id) => byId.has(id));
    return rule ? { rule, row: byId.get(rule.pageId)! } : null;
  }

  private overrideActive(device: Device, at = this.now()): boolean {
    return !!device.overrideUntil && Date.parse(device.overrideUntil) > at.getTime();
  }

  private effectiveRotation(device: Device): Rotation {
    const r = (['manual', 'wake', 'time'] as const).find((x) => x === device.rotation) ?? 'manual';
    // on USB there are no wake-ups: "on every wake-up" follows the item durations
    return r === 'wake' && this.stays(device) ? 'time' : r;
  }

  /**
   * Advances the playlist rotation (on sync and in tick). `wake`: by one on a timer wake-up;
   * `time`: by item durations (default: the device interval). Returns the updated device.
   */
  rotate(device: Device, wake: WakeReason | null = null): Device {
    const mode = this.effectiveRotation(device);
    if (mode === 'manual') return device;
    const list = this.playlistEntries(device);
    if (list.length < 2) return device;
    const now = this.now();
    let patch: Partial<Device> | null = null;
    if (mode === 'wake') {
      if (wake === 'timer') patch = { playlistIndex: (device.playlistIndex + 1) % list.length, playlistStartedAt: now.toISOString() };
    } else if (!device.playlistStartedAt) {
      patch = { playlistStartedAt: now.toISOString() };
    } else {
      const r = advanceByTime(device.playlistIndex, new Date(device.playlistStartedAt), now, list.map((e) => e.durationS ?? device.syncIntervalS));
      if (r.index !== device.playlistIndex || r.startedAt.toISOString() !== device.playlistStartedAt) {
        patch = { playlistIndex: r.index, playlistStartedAt: r.startedAt.toISOString() };
      }
    }
    if (!patch) return device;
    this.db.update(schema.devices).set(patch).where(eq(schema.devices.id, device.id)).run();
    return { ...device, ...patch };
  }

  /** Seconds left for the current item in time rotation (otherwise null). */
  private rotationRemainingS(device: Device): number | null {
    if (this.effectiveRotation(device) !== 'time' || !device.playlistStartedAt) return null;
    const list = this.playlistEntries(device);
    if (list.length < 2) return null;
    const r = advanceByTime(device.playlistIndex, new Date(device.playlistStartedAt), this.now(), list.map((e) => e.durationS ?? device.syncIntervalS));
    return Number.isFinite(r.remainingS) ? r.remainingS : null;
  }

  /** Quiet hours with "do not refresh": when they end, otherwise null. */
  quietUntil(device: Device, at = this.now()): Date | null {
    if (!device.quietSleep) return null;
    return quietEndsAt(at, device.quietStart, device.quietEnd, this.deps.timeZone);
  }

  private batteryOf(device: Device): number | null {
    try {
      const t = device.lastTelemetry ? (JSON.parse(device.lastTelemetry) as { battery_pct?: number | null }) : {};
      return t.battery_pct ?? null;
    } catch {
      return null;
    }
  }

  /** Battery saver level and the interval after applying it. */
  saver(device: Device, intervalS = device.syncIntervalS) {
    if (!device.batterySaver) return { intervalS, level: 'off' as const };
    return batterySaver(intervalS, this.batteryOf(device), this.stays(device) ? true : device.lastUsb);
  }

  /**
   * In how many seconds a device on battery should wake up: the interval (or the page
   * duration with "on wake-up" rotation) × battery saver, shortened to the next event
   * (message, rule, end of a manual selection, next page); during quiet hours until they end.
   */
  nextWakeS(device: Device, t: Target, now = this.now()): number {
    let base = device.syncIntervalS;
    if (this.effectiveRotation(device) === 'wake' && t.reason === 'playlist') base = this.playlistEntry(device)?.durationS ?? base;
    const saver = this.saver(device, base);
    let next = saver.intervalS;
    if (saver.level !== 'critical') {
      const secs = (d: Date | null) => (d ? Math.ceil((d.getTime() - now.getTime()) / 1000) + 5 : Infinity);
      const candidates = [
        secs(this.messages?.nextBoundary(now) ?? null),
        secs(nextRuleBoundary(this.rulesOf(device), now, this.deps.timeZone)),
        this.overrideActive(device, now) ? secs(new Date(device.overrideUntil!)) : Infinity,
        this.rotationRemainingS(device) ?? Infinity,
      ];
      next = Math.max(60, Math.min(next, ...candidates));
    }
    // quiet hours now or at wake-up time → sleep until they end
    const quietNow = this.quietUntil(device, now);
    const quietThen = quietNow ?? this.quietUntil(device, new Date(now.getTime() + next * 1000));
    if (quietThen) next = Math.max(next, Math.ceil((quietThen.getTime() - now.getTime()) / 1000) + QUIET_MARGIN_S);
    return Math.min(next, 86400);
  }

  findPage(idOrName: string): PageRow | null {
    const all = this.publishedPages();
    const n = idOrName.trim().toLowerCase();
    return all.find((p) => p.id === idOrName) ?? all.find((p) => p.name.toLowerCase() === n) ?? null;
  }

  // ── data for rendering ─────────────────────────────────────────────────────
  boardItems() {
    return (this.board?.active() ?? []).map((r) => ({ id: r.id, text: r.text, sender: r.sender, createdAt: r.createdAt }));
  }

  steps(): StepsData {
    const row = this.db.select().from(schema.kv).where(eq(schema.kv.key, STEPS_KEY)).get();
    if (!row) return { people: [], updatedAt: null };
    try {
      return { people: JSON.parse(row.value) as StepsData['people'], updatedAt: row.updatedAt };
    } catch {
      return { people: [], updatedAt: null };
    }
  }

  private imagesFor(page: Page): Map<string, RasterImage> {
    const out = new Map<string, RasterImage>();
    for (const el of page.elements) {
      // album: only the photo shown right now (F6)
      const id = el.type === 'image' ? el.props.imageId : el.type === 'album' ? albumImageId(el.props, this.now(), this.deps.timeZone) : null;
      if (!id || out.has(id)) continue;
      const img = this.deps.images.load(id);
      if (img) out.set(id, img);
    }
    return out;
  }

  /** weather locations on the page (fetched in the background when stale) */
  private weatherLocations(page: Page) {
    return page.elements.filter((e): e is Extract<Page['elements'][number], { type: 'weather' }> => e.type === 'weather').map((e) => e.props.location);
  }

  /** The page uses bindings `{{ … }}`, `visibleIf` or data sources. */
  private usesVars(page: Page): boolean {
    return Object.keys(page.sources).length > 0 || page.elements.some((e) => !!e.visibleIf || usesBindings(e));
  }

  /** Telemetry of the most recently active device (the "Device" source). */
  private deviceVars(): Record<string, unknown> | null {
    const d = this.db.select().from(schema.devices).all().filter((x) => !x.revokedAt && x.lastSeenAt).sort((a, b) => (b.lastSeenAt ?? '').localeCompare(a.lastSeenAt ?? ''))[0];
    if (!d) return null;
    let t: Record<string, unknown> = {};
    try {
      t = d.lastTelemetry ? (JSON.parse(d.lastTelemetry) as Record<string, unknown>) : {};
    } catch {
      t = {};
    }
    return { name: d.name, temperature: t.temp_c ?? null, humidity: t.humidity ?? null, battery: t.battery_pct ?? null, voltage: t.battery_mv ?? null, usb: t.usb ?? null, wifi: t.rssi ?? null, firmware: t.fw ?? null, last_seen: d.lastSeenAt };
  }

  /**
   * Binding values; the weather of the sources is fetched in the background at the same time. The page
   * script adds to them; its output (logs, error) goes to `out.script` (preview in the editor).
   */
  varsFor(page: Page, out?: { script?: ScriptRun | null }): Record<string, unknown> {
    for (const src of Object.values(page.sources)) if (src.type === 'weather') this.deps.weather?.ensure(src.location);
    const vars = buildVars(page.sources, {
      now: this.now(),
      timeZone: this.deps.timeZone,
      weather: (loc) => this.deps.weather?.peek(loc) ?? null,
      device: () => this.deviceVars(),
      board: () => this.boardItems(),
      steps: () => this.steps(),
      push: (key) => this.deps.push?.(key),
      calendar: this.deps.calendar,
      warnings: this.deps.warnings,
      custom: this.deps.custom,
      garmin: this.deps.garmin,
      garminKidName: this.deps.garminKidName,
      savings: this.deps.savings,
    });
    if (!page.script?.trim() || !this.deps.pageScript) return vars;
    const r = this.deps.pageScript(page, vars);
    if (out) out.script = r.run;
    return r.vars;
  }

  private dataFor(page: Page, device?: Device | null): RenderData {
    const types = new Set(page.elements.map((e) => e.type));
    let weather: Map<string, WeatherData> | undefined;
    if (types.has('weather') && this.deps.weather) {
      weather = new Map();
      for (const loc of this.weatherLocations(page)) {
        this.deps.weather.ensure(loc);
        const w = this.deps.weather.peek(loc);
        if (w) weather.set(locationKey(loc), w);
      }
    }
    return {
      now: this.now(),
      timeZone: this.deps.timeZone,
      board: types.has('board') ? this.boardItems() : undefined,
      steps: types.has('steps') ? this.steps() : undefined,
      savings: types.has('savings') ? (this.deps.savings?.() ?? null) : undefined,
      images: types.has('image') || types.has('album') ? this.imagesFor(page) : undefined,
      weather,
      icons: types.has('weather') || types.has('icon') || types.has('warnings') ? this.deps.icons : undefined,
      calendar: types.has('calendar') ? (this.deps.calendar?.() ?? undefined) : undefined,
      warnings: types.has('warnings') ? (this.deps.warnings?.() ?? undefined) : undefined,
      vars: this.usesVars(page) ? this.varsFor(page) : undefined,
      // the "Buttons" element and the board footer (◀ previous / next ▶)
      buttons: types.has('buttons') || types.has('board') ? this.buttonHints(device ?? this.primaryDevice()) : undefined,
    };
  }

  /** The most recently active device (editor previews, messages without a device). */
  private primaryDevice(): Device | null {
    return (
      this.db
        .select()
        .from(schema.devices)
        .all()
        .filter((d) => !d.revokedAt)
        .sort((a, b) => (b.lastSeenAt ?? '').localeCompare(a.lastSeenAt ?? ''))[0] ?? null
    );
  }

  /**
   * What a short press of the buttons shows (the "Buttons" element): next/previous by the
   * current position in the playlist – exactly what `handleButton` does.
   */
  buttonHints(device: Device | null): ButtonHints | null {
    if (!device) return null;
    const map = this.buttonsOf(device);
    const list = this.playlistFor(device);
    const n = list.length;
    const i = n ? ((device.playlistIndex % n) + n) % n : 0;
    const label = (key: 'KEY0' | 'KEY1' | 'KEY2'): string | null => {
      const b = map[key].short;
      switch (b.action) {
        case 'next':
          return n ? list[(i + 1) % n]!.name : null;
        case 'prev':
          return n ? list[(i - 1 + n) % n]!.name : null;
        case 'playlist':
          return n ? list[0]!.name : null;
        case 'page':
          return this.publishedPages().find((p) => p.id === b.pageId)?.name ?? null;
        case 'refresh':
          return 'Refresh';
        case 'ack':
          return 'Done';
        case 'webhook':
          return b.tag || null;
        default:
          return null;
      }
    };
    return { left: label('KEY2'), right: label('KEY1'), green: label('KEY0') };
  }


  /** The part of the cache key from the data the page really shows (the date changes the frame once a day). */
  private dataKey(page: Page, device?: Device | null): string {
    const types = new Set(page.elements.map((e) => e.type));
    let k = '';
    // button hints: change with the playlist position and the button map
    if (types.has('buttons') || types.has('board')) k += `:k${hash(JSON.stringify(this.buttonHints(device ?? this.primaryDevice())))}`;
    if (types.has('board')) k += `:b${this.rev.board}`;
    if (types.has('steps')) k += `:s${this.rev.steps}`;
    if (types.has('board') || types.has('steps')) k += `:${localDateKey(this.now(), this.deps.timeZone)}`;
    if (types.has('weather') && this.deps.weather) {
      // new weather data = new frame; also fetches stale data in the background
      for (const loc of this.weatherLocations(page)) {
        this.deps.weather.ensure(loc);
        k += `:w${this.deps.weather.peek(loc)?.fetchedAt ?? '-'}`;
      }
      k += `:${localDateKey(this.now(), this.deps.timeZone)}:${new Date(this.now()).getUTCHours()}`;
    }
    // date/time and day counter: a new frame only when the shown text changes (e.g. after midnight)
    if ([...types].some((t) => TIME_ELEMENT_TYPES.has(t))) k += `:t${timeKey(page.elements, this.now(), this.deps.timeZone)}`;
    // savings: balances and streak (the streak also changes with the week, so it is in the data)
    if (types.has('savings')) k += `:g${hash(JSON.stringify(this.deps.savings?.() ?? null))}`;
    if (types.has('calendar')) {
      // "Today"/the highlighted day and "Next event" change with time even without a new sync
      k += `:c${this.deps.calendarKey?.() ?? hash(JSON.stringify(this.deps.calendar?.() ?? null))}${calendarTimeKey(page.elements, this.now(), this.deps.calendar?.(), this.deps.timeZone)}`;
    }
    if (types.has('warnings')) {
      const data = this.deps.warnings?.() ?? null;
      // date: "tomorrow" in the text becomes today after midnight
      k += `:x${this.deps.warningsKey?.() ?? hash(JSON.stringify(data))}:${localDateKey(this.now(), this.deps.timeZone)}`;
    }
    // bindings: key from the values (without the current second – `time.now` changes all the time)
    if (this.usesVars(page)) {
      const v = this.varsFor(page);
      const { now: _now, ...clock } = v.time as Record<string, unknown>;
      k += `:v${hash(JSON.stringify({ ...v, time: clock }))}`;
    }
    return k;
  }

  /** Data change: a new revision (different cache key) and wake the long-poll. */
  touch(what: 'board' | 'steps' | 'messages' | 'pages'): void {
    if (what === 'board' || what === 'steps') this.rev[what] += 1;
    this.invalidate();
  }

  // ── what is up next ────────────────────────────────────────────────────────
  messagePageFor(m: MessageRow): Page | null {
    const spec = JSON.parse(m.spec) as unknown;
    if (m.kind === 'text') return Page.parse(messagePage(spec as TextMessageSpecInput, new Date(m.createdAt), this.deps.timeZone, `msg:${m.id}`));
    if (m.kind === 'image') {
      const s = spec as ImageSpec;
      return Page.parse(imagePage(s.imageId, { fit: s.fit, dither: s.dither, caption: s.caption }, `msg:${m.id}`));
    }
    const row = this.db.select().from(schema.pages).where(eq(schema.pages.id, (spec as PageSpec).pageId)).get();
    return row ? Page.parse(JSON.parse(row.published ?? row.draft)) : null;
  }

  private pageTarget(row: PageRow, kind: Target['kind'], device?: Device): Target {
    const page = Page.parse(JSON.parse(row.published ?? row.draft));
    return {
      kind,
      title: row.name,
      cacheKey: `p:${row.id}:${row.publishedVersion}${this.dataKey(page, device)}`,
      frameOwner: row.id,
      build: () => ({ page, data: this.dataFor(page, device) }),
    };
  }

  /**
   * The device target with an overlay: below {@link LOW_BATTERY_PCT} % battery (and not on USB) a small badge
   * in the top right corner, on every screen. Percentages round up to 5 ("≤ 15 %"),
   * so the frame (and the panel refresh) changes only when crossing a step, not on every percent.
   */
  target(device: Device): Target {
    const t = this.baseTarget(device);
    const label = this.lowBatteryLabel(device);
    if (!label) return t;
    return {
      ...t,
      cacheKey: `${t.cacheKey}|bat:${label}`,
      build: () => {
        const b = t.build();
        return { ...b, page: withLowBatteryBadge(b.page, label) };
      },
    };
  }

  /** Low battery badge text, or null (off, USB, battery ≥ 20 %, unknown). */
  lowBatteryLabel(device: Device): string | null {
    if (!device.lowBatteryBadge || device.lastUsb) return null;
    const pct = this.batteryOf(device);
    if (pct === null || pct >= LOW_BATTERY_PCT) return null;
    return `battery ≤ ${Math.max(5, Math.ceil(Math.max(0, pct) / 5) * 5)} %`;
  }

  private baseTarget(device: Device): Target {
    const m = this.messages?.active();
    if (m) {
      const page = this.messagePageFor(m);
      if (page) {
        const dk = m.kind === 'page' ? this.dataKey(page, device) : '';
        return { kind: 'message', title: m.title, cacheKey: `m:${m.id}${dk}`, frameOwner: `msg:${m.id}`, build: () => ({ page, data: this.dataFor(page, device) }), message: m };
      }
    }
    // voice note: the board right away and before rules/playlist, even when
    // "Board when not empty" is off (decision 2026-11-08)
    if (this.boardFocusActive(device)) {
      const row = this.db.select().from(schema.pages).where(eq(schema.pages.id, BOARD_PAGE_ID)).get();
      if (row) return { ...this.pageTarget(row, 'board', device), reason: 'board-focus' };
    }
    if (this.boardFirstActive(device)) {
      const row = this.db.select().from(schema.pages).where(eq(schema.pages.id, BOARD_PAGE_ID)).get();
      if (row) return this.pageTarget(row, 'board', device);
    }
    const kindOf = (row: PageRow) => (row.id === BOARD_PAGE_ID ? 'board' : 'page') as Target['kind'];
    // a manually selected page (button, web) for OVERRIDE_S; without a page = rules paused
    const override = this.overrideActive(device);
    if (override && device.overridePage) {
      const row = this.publishedPages().find((p) => p.id === device.overridePage);
      if (row) return { ...this.pageTarget(row, kindOf(row), device), reason: 'override' };
    }
    // day and time rules win over the rotation
    const rule = override ? null : this.ruleNow(device);
    if (rule) return { ...this.pageTarget(rule.row, kindOf(rule.row), device), reason: 'rule' };
    const row = this.playlistPage(device);
    if (row) return { ...this.pageTarget(row, kindOf(row), device), reason: 'playlist' };
    const page = Page.parse(placeholderPage(device.name));
    return { kind: 'placeholder', title: 'No page', cacheKey: `ph:${device.name}`, frameOwner: null, build: () => ({ page, data: this.dataFor(page) }) };
  }

  /**
   * What will be on the display in the next `hours` hours: now (the real target) and changes from
   * rules, quiet hours, the end of a manual selection and time rotation of the playlist. The future
   * is computed without messages and board focus (those cannot be predicted). Changes nothing in the DB.
   */
  upcoming(device: Device, hours = 12, max = 12): UpcomingItem[] {
    const now = this.now();
    const end = new Date(now.getTime() + hours * 3600_000);
    const tz = this.deps.timeZone;
    const t = this.target(device);
    const mapReason = (): UpcomingItem['reason'] => {
      if (t.kind === 'message') return 'message';
      if (t.kind === 'board') return t.reason === 'override' ? 'manual' : 'board';
      if (t.reason === 'override') return 'manual';
      if (t.reason === 'rule') return 'rule';
      return 'playlist';
    };
    const nowPageId = t.kind === 'message' ? null : t.frameOwner;
    const quietNow = device.quietSleep ? quietEndsAt(now, device.quietStart, device.quietEnd, tz) : null;
    const first: UpcomingItem = quietNow
      ? { at: now.toISOString(), until: null, pageId: null, pageName: 'Quiet hours', reason: 'quiet' }
      : { at: now.toISOString(), until: null, pageId: nowPageId, pageName: t.title, reason: mapReason() };
    // message / board: the end is unknown → now only
    if (!quietNow && ['message', 'board'].includes(first.reason)) return [first];

    const published = this.publishedPages();
    const byId = new Map(published.map((p) => [p.id, p]));
    const rules = this.rulesOf(device);
    const list = this.playlistEntries(device);
    const durations = list.map((e) => e.durationS ?? device.syncIntervalS);
    const timeRotation = this.effectiveRotation(device) === 'time' && list.length > 1 && !!device.playlistStartedAt;
    const overrideUntil = device.overrideUntil ? new Date(device.overrideUntil) : null;

    /** What would be on the display at `at` (without messages). */
    const stateAt = (at: Date): Omit<UpcomingItem, 'until'> => {
      if (device.quietSleep && quietEndsAt(at, device.quietStart, device.quietEnd, tz)) return { at: at.toISOString(), pageId: null, pageName: 'Quiet hours', reason: 'quiet' };
      const override = !!overrideUntil && overrideUntil.getTime() > at.getTime();
      if (override && device.overridePage) {
        const row = byId.get(device.overridePage);
        if (row) return { at: at.toISOString(), pageId: row.id, pageName: row.name, reason: 'manual' };
      }
      if (!override) {
        const rule = activeRule(rules, at, tz, (id) => byId.has(id));
        if (rule) return { at: at.toISOString(), pageId: rule.pageId, pageName: byId.get(rule.pageId)!.name, reason: 'rule' };
      }
      if (!list.length) return { at: at.toISOString(), pageId: null, pageName: 'No page', reason: 'playlist' };
      const n = list.length;
      const i = timeRotation ? advanceByTime(device.playlistIndex, new Date(device.playlistStartedAt!), at, durations).index : ((device.playlistIndex % n) + n) % n;
      const row = list[i]!.row;
      return { at: at.toISOString(), pageId: row.id, pageName: row.name, reason: 'playlist' };
    };

    // moments when something may change
    const times = new Set<number>();
    const add = (d: Date | null) => {
      if (d && d.getTime() > now.getTime() && d.getTime() <= end.getTime()) times.add(d.getTime());
    };
    for (let at = now, i = 0; i < 60; i++) {
      const b = nextRuleBoundary(rules, at, tz);
      if (!b || b.getTime() > end.getTime()) break;
      add(b);
      at = b;
    }
    if (device.quietSleep) {
      for (let at = now, i = 0; i < 4; i++) {
        const s = quietStartsAt(at, device.quietStart, device.quietEnd, tz);
        const e = quietEndsAt(new Date((s ?? at).getTime() + 1000), device.quietStart, device.quietEnd, tz);
        add(s);
        add(e);
        if (!e) break;
        at = e;
      }
      add(quietEndsAt(now, device.quietStart, device.quietEnd, tz));
    }
    add(overrideUntil);
    if (timeRotation) {
      let at = now;
      for (let i = 0; i < 200; i++) {
        const r = advanceByTime(device.playlistIndex, new Date(device.playlistStartedAt!), at, durations);
        const next = new Date(at.getTime() + r.remainingS * 1000);
        if (!Number.isFinite(r.remainingS) || next.getTime() > end.getTime()) break;
        add(next);
        at = next;
      }
    }

    const items: UpcomingItem[] = [first];
    for (const ms of [...times].sort((a, b) => a - b)) {
      const s = stateAt(new Date(ms));
      const last = items[items.length - 1]!;
      if (last.pageId === s.pageId && last.reason === s.reason) continue;
      last.until = s.at;
      items.push({ ...s, until: null });
      if (items.length >= max) break;
    }
    return items;
  }

  // ── frames ─────────────────────────────────────────────────────────────────
  private storeFrame(etag: string, eif: Uint8Array, owner: string | null): void {
    const at = this.now().toISOString();
    this.db
      .insert(schema.frames)
      .values({ etag, eif: Buffer.from(eif), pageId: owner, createdAt: at, lastUsedAt: at })
      .onConflictDoUpdate({ target: schema.frames.etag, set: { lastUsedAt: at, pageId: owner } })
      .run();
  }

  frameFor(t: Target): string {
    const cached = this.frameCache.get(t.cacheKey);
    if (cached) return cached;
    const { page, data } = t.build();
    const r = renderToEif(page, data);
    this.storeFrame(r.etag, r.eif, t.frameOwner);
    this.frameCache.set(t.cacheKey, r.etag);
    if (this.frameCache.size > 500) this.frameCache.clear();
    if (t.message) this.messages?.setFrame(t.message.id, r.etag);
    return r.etag;
  }

  /** Render any page with data (previews in the web and the ext API). */
  renderPreview(page: Page) {
    return renderToEif(page, this.dataFor(page));
  }

  targetEtag(device: Device): string {
    return this.frameFor(this.target(device));
  }

  getFrame(etag: string): Buffer | null {
    const row = this.db.select({ eif: schema.frames.eif }).from(schema.frames).where(eq(schema.frames.etag, etag)).get();
    return row ? row.eif : null;
  }

  /** Called after a content change: wakes long-polling devices. */
  invalidate(): void {
    for (const w of this.waiters) w.wake();
  }

  /**
   * Periodically (scheduler): when a message started/ended or the day changed, wakes the
   * long-poll so a USB device gets the new frame without waiting for the timeout.
   */
  tick(): void {
    // the target cache key of each device also contains the shown time (hours and minutes),
    // so a USB device gets the new minute right away, not only after the long-poll timeout
    const targets = this.db
      .select()
      .from(schema.devices)
      .all()
      .filter((d) => !d.revokedAt)
      // time rotation and rules show up in the target key
      .map((d) => this.target(this.stays(d) ? this.rotate(d) : d).cacheKey)
      .join(',');
    const key = `${this.messages?.active()?.id ?? '-'}|${localDateKey(this.now(), this.deps.timeZone)}|${targets}`;
    if (key !== this.lastTimeKey) {
      this.lastTimeKey = key;
      this.invalidate();
    }
  }

  // ── device ─────────────────────────────────────────────────────────────────
  getDevice(id: string): Device | null {
    return this.db.select().from(schema.devices).where(eq(schema.devices.id, id)).get() ?? null;
  }

  stays(device: Device): boolean {
    if (device.powerMode === 'always_online') return true;
    if (device.powerMode === 'battery') return false;
    return device.lastUsb === true;
  }

  isOnline(device: Device, at = this.now()): boolean {
    if (!device.lastSeenAt) return false;
    const seen = Date.parse(device.lastSeenAt);
    if (this.stays(device)) return at.getTime() - seen <= OFFLINE_USB_MS;
    const due = device.nextWakeAt ? Date.parse(device.nextWakeAt) : seen + device.syncIntervalS * 1000;
    return at.getTime() <= due + OFFLINE_GRACE_MS;
  }

  /** When a change shows on this device. */
  displayEta(device: Device): DisplayEta {
    const at = this.now();
    if (!this.isOnline(device, at)) {
      const seen = device.lastSeenAt ? ` (last seen ${formatTime(new Date(device.lastSeenAt), this.deps.timeZone)})` : '';
      return { immediate: false, at: null, text: `device is offline${seen}` };
    }
    if (this.stays(device)) return { immediate: true, at: null, text: 'on USB, shows right away' };
    const wake = device.nextWakeAt ? new Date(device.nextWakeAt) : at;
    return { immediate: false, at: wake.toISOString(), text: `device is asleep, will show around ${formatTime(wake, this.deps.timeZone)}` };
  }

  /** The soonest of all devices (the ext API returns one estimate). */
  displayEtaAll(): DisplayEta {
    const devices = this.db.select().from(schema.devices).all().filter((d) => !d.revokedAt);
    if (!devices.length) return { immediate: false, at: null, text: 'no paired device' };
    const etas = devices.map((d) => this.displayEta(d));
    return etas.find((e) => e.immediate) ?? etas.filter((e) => e.at).sort((a, b) => a.at!.localeCompare(b.at!))[0] ?? etas[0]!;
  }

  /** Records what the device reports as shown, and the telemetry. */
  recordContact(device: Device, shownEtag: string | null, telemetry: Telemetry | null): Device {
    const at = this.now().toISOString();
    const patch: Partial<Device> = { lastSeenAt: at };
    if (shownEtag && shownEtag !== device.shownEtag) {
      patch.shownEtag = shownEtag;
      patch.shownAt = at;
      // delivery state: message "Shown at HH:MM", board notes shown
      const owner = this.db.select({ pageId: schema.frames.pageId }).from(schema.frames).where(eq(schema.frames.etag, shownEtag)).get()?.pageId;
      if (owner === BOARD_PAGE_ID) this.board?.markShown();
      if (owner?.startsWith('msg:')) this.messages?.markShownByEtag(shownEtag);
    }
    if (telemetry) {
      patch.lastTelemetry = JSON.stringify(telemetry);
      if (telemetry.usb !== null) patch.lastUsb = telemetry.usb;
      if (telemetry.fw) patch.fw = telemetry.fw;
      this.db.insert(schema.telemetry).values({ deviceId: device.id, at, json: JSON.stringify(telemetry) }).run();
    }
    this.db.update(schema.devices).set(patch).where(eq(schema.devices.id, device.id)).run();
    return { ...device, ...patch };
  }

  syncResponse(device: Device, reportedEtag: string | null, opts: SyncOptions = {}): SyncResponse {
    const now = this.now();
    const forceRefresh = !!opts.force || !!opts.testSound;
    let feedback = opts.feedback ?? { beep: 'none', led: false };
    device = this.rotate(device, opts.wake ?? null);
    const t = this.target(device);
    let etag = this.frameFor(t);
    const stay = this.stays(device);
    let changed = etag !== reportedEtag || forceRefresh;
    // quiet hours: no refresh, except for a button press and an empty display
    const quiet = this.quietUntil(device, now);
    if (quiet && changed && !opts.human && !forceRefresh && reportedEtag) {
      etag = reportedEtag;
      changed = false;
    }
    const nextWakeS = stay ? device.syncIntervalS : this.nextWakeS(device, t, now);
    const ota = this.otaOffer(device);
    this.db
      .update(schema.devices)
      .set({ nextWakeAt: stay ? null : new Date(now.getTime() + nextWakeS * 1000).toISOString(), ...(ota ? { otaOfferedAt: now.toISOString() } : {}) })
      .where(eq(schema.devices.id, device.id))
      .run();
    // new information on the display (a new note or message nobody has seen yet): sound
    const sound = opts.testSound ?? (changed ? this.newInfoSound(device, t, now) : null);
    const tune = tuneOf(sound);
    if (tune) feedback = { ...feedback, tune, beep: feedback.beep === 'none' ? 'double' : feedback.beep };
    return {
      server_time: now.toISOString(),
      server_epoch: Math.floor(now.getTime() / 1000),
      frame: { etag, changed, url: `${DEVICE_API_PREFIX}/frame/${etag}` },
      force_refresh: forceRefresh,
      panel: { init: device.panelInit === 'short' ? 'short' : 'seeed', clean: forceRefresh && device.cleanOnRefresh },
      mode: stay ? 'stay' : 'sleep',
      next_wake_s: nextWakeS,
      min_refresh_s: device.minRefreshS,
      feedback,
      ota,
      config_rev: device.configRev,
      voice_keys: voiceKeys(this.buttonsOf(device)),
    };
  }

  /**
   * Sound for new information: a message or note the display has not shown yet. The choice on the
   * message/note wins over the device setting; silent during quiet hours.
   */
  newInfoSound(device: Device, t: Target, now = this.now()): SoundChoice | null {
    const hhmm = new Intl.DateTimeFormat('en-GB', { timeZone: this.deps.timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
    if (inQuietHours(hhmm, device.quietStart, device.quietEnd)) return null;
    const deviceSound = device.soundNew as SoundChoice;
    if (t.kind === 'message' && t.message && !t.message.shownAt) {
      if (t.message.sound) return t.message.sound as SoundChoice;
      // the old "beep when shown": even when the device is otherwise silent
      if (t.message.beep && deviceSound === 'none') return 'notify';
      return deviceSound;
    }
    if (t.kind === 'board') {
      const unseen = (this.board?.active() ?? []).filter((r) => !r.shownAt);
      if (!unseen.length) return null;
      return ((unseen[unseen.length - 1]!.sound as SoundChoice | null) ?? deviceSound) || null;
    }
    return null;
  }

  /** The device button map (defaults + overrides from the settings). */
  buttonsOf(device: Device) {
    let raw: unknown = {};
    try {
      raw = JSON.parse(device.buttons);
    } catch {
      raw = {};
    }
    const parsed = ButtonOverrides.safeParse(raw);
    return buttonMap(parsed.success ? parsed.data : {});
  }

  /**
   * Board "to the front" (voice note): for `minutes` or until the board is empty
   * or someone pages with a button. `deviceId` null = all devices.
   */
  focusBoard(deviceId: string | null, minutes = BOARD_FOCUS_MIN): void {
    const until = new Date(this.now().getTime() + minutes * 60_000).toISOString();
    const at = this.now().toISOString();
    const ids = deviceId ? [deviceId] : this.db.select({ id: schema.devices.id }).from(schema.devices).all().map((d) => d.id);
    for (const id of ids) {
      this.db
        .insert(schema.kv)
        .values({ key: `${BOARD_FOCUS_PREFIX}${id}`, value: until, updatedAt: at })
        .onConflictDoUpdate({ target: schema.kv.key, set: { value: until, updatedAt: at } })
        .run();
    }
    this.touch('board');
  }

  /** Time of the last manual page selection (ms), or null. */
  manualAt(deviceId: string): number | null {
    const row = this.db.select().from(schema.kv).where(eq(schema.kv.key, `${MANUAL_PREFIX}${deviceId}`)).get();
    return row ? Date.parse(row.value) : null;
  }

  /** Manual page selection (web, button, publishing). */
  markManual(deviceId: string): void {
    const at = this.now().toISOString();
    this.db
      .insert(schema.kv)
      .values({ key: `${MANUAL_PREFIX}${deviceId}`, value: at, updatedAt: at })
      .onConflictDoUpdate({ target: schema.kv.key, set: { value: at, updatedAt: at } })
      .run();
  }

  /**
   * "Board when not empty": a manual selection (publishing, button, web) pushes it back for
   * OVERRIDE_S; a new note on the board after the manual selection brings it back right away.
   */
  boardFirstActive(device: Device): boolean {
    if (!device.boardFirst) return false;
    const items = this.board?.active() ?? [];
    if (items.length === 0) return false;
    const manual = this.db.select().from(schema.kv).where(eq(schema.kv.key, `${MANUAL_PREFIX}${device.id}`)).get();
    if (!manual) return true;
    const manualAt = Date.parse(manual.value);
    if (this.now().getTime() - manualAt >= OVERRIDE_S * 1000) return true;
    const newest = Math.max(...items.map((i) => Date.parse(i.createdAt)));
    return newest > manualAt;
  }

  /**
   * Show a page right away on all devices (the "Publish to display" button):
   * like a manual selection – ahead of board focus, rules and the playlist.
   */
  showEverywhere(pageId: string): number {
    const at = this.now();
    let n = 0;
    for (const d of this.db.select().from(schema.devices).all()) {
      if (d.revokedAt) continue;
      this.db.update(schema.devices).set(this.showPagePatch(d, pageId, at)).where(eq(schema.devices.id, d.id)).run();
      this.clearBoardFocus(d.id);
      this.markManual(d.id);
      n++;
    }
    this.invalidate();
    return n;
  }

  clearBoardFocus(deviceId: string): void {
    this.db.delete(schema.kv).where(eq(schema.kv.key, `${BOARD_FOCUS_PREFIX}${deviceId}`)).run();
  }

  boardFocusActive(device: Device, at = this.now()): boolean {
    const row = this.db.select().from(schema.kv).where(eq(schema.kv.key, `${BOARD_FOCUS_PREFIX}${device.id}`)).get();
    if (!row || Date.parse(row.value) <= at.getTime()) return false;
    return (this.board?.active().length ?? 0) > 0;
  }

  handleButton(device: Device, key: ButtonKey, press: PressType): { device: Device; action: ButtonAction } {
    const binding = this.buttonsOf(device)[key][press];
    const action = binding.action;
    const at = this.now();
    this.db
      .insert(schema.deviceEvents)
      .values({ deviceId: device.id, at: at.toISOString(), kind: 'button', detail: JSON.stringify({ key, press, ...binding }) })
      .run();
    const patch: Partial<Device> = {};
    if (action === 'next' || action === 'prev' || action === 'playlist' || action === 'page') {
      this.clearBoardFocus(device.id);
      this.markManual(device.id);
    }
    if (action === 'next' || action === 'prev') {
      const len = Math.max(1, this.playlistFor(device).length);
      const index = device.playlistIndex + (action === 'next' ? 1 : -1);
      patch.playlistIndex = ((index % len) + len) % len;
      patch.playlistStartedAt = at.toISOString();
      Object.assign(patch, this.pauseRules(device, at));
    } else if (action === 'playlist') {
      // back to the playlist: the start, rules apply again, the manual selection ends
      Object.assign(patch, { playlistIndex: 0, playlistStartedAt: at.toISOString(), overridePage: null, overrideUntil: null });
    } else if (action === 'page' && binding.pageId) {
      Object.assign(patch, this.showPagePatch(device, binding.pageId, at));
    }
    // refresh: the current target is rendered again and the device redraws the panel even with
    // the same etag (force_refresh), optionally clearing it first (panel.clean)
    if (action === 'refresh') this.frameCache.delete(this.target(device).cacheKey);
    if (action === 'ack') this.onAck(device);
    if (action === 'webhook') this.onButtonWebhook(device, key, press, binding.tag ?? '');
    // voice: firmware 0.3.0+ records on a long press and sends no event (it goes straight to
    // POST /voice); it only arrives here from older firmware that cannot record
    if (Object.keys(patch).length) this.db.update(schema.devices).set(patch).where(eq(schema.devices.id, device.id)).run();
    return { device: { ...device, ...patch }, action };
  }

  /**
   * Paging during a rule: the rule pauses until the end of its window (otherwise the
   * button would do nothing); a manually selected page is canceled.
   */
  private pauseRules(device: Device, at: Date): Partial<Device> {
    const rule = this.ruleNow(device, at);
    const end = rule ? ruleWindowEnd(rule.rule, at, this.deps.timeZone) : null;
    if (end) return { overridePage: null, overrideUntil: end.toISOString() };
    return this.overrideActive(device, at) ? { overridePage: null, overrideUntil: null } : {};
  }

  /**
   * Show a page (button, web): in the playlist = move the index (and pause the rule),
   * outside the playlist = a manual selection for OVERRIDE_S.
   */
  showPagePatch(device: Device, pageId: string, at = this.now()): Partial<Device> {
    const i = this.playlistFor(device).findIndex((p) => p.id === pageId);
    if (i >= 0) return { playlistIndex: i, playlistStartedAt: at.toISOString(), ...this.pauseRules(device, at) };
    return { overridePage: pageId, overrideUntil: new Date(at.getTime() + OVERRIDE_S * 1000).toISOString() };
  }

  /**
   * Long-poll (USB mode). Returns right away when the device should show a frame other than `etag`
   * and `min_refresh_s` has passed since the last refresh; otherwise after `maxS` at the latest.
   */
  async waitForChange(deviceId: string, etag: string, maxS = WAIT_MAX_S): Promise<{ device: Device; ready: boolean }> {
    const deadline = Date.now() + maxS * 1000;
    for (;;) {
      const found = this.getDevice(deviceId);
      if (!found) throw new Error('device disappeared');
      // refresh / sound test from the web: right away, regardless of min_refresh_s and quiet hours
      if (this.pendingKick(deviceId)) return { device: found, ready: true };
      const device = this.rotate(found);
      const target = this.targetEtag(device);
      const sinceRefresh = device.shownAt ? (this.now().getTime() - Date.parse(device.shownAt)) / 1000 : Infinity;
      // a manual selection (publishing, web, button) after the last redraw: right away, without min_refresh_s
      const manual = this.manualAt(deviceId);
      const manualNew = manual !== null && (!device.shownAt || manual > Date.parse(device.shownAt));
      let holdS = target !== etag ? (manualNew ? 0 : Math.max(0, device.minRefreshS - sinceRefresh)) : Infinity;
      // quiet hours: the change waits until they end
      const quiet = this.quietUntil(device);
      if (quiet && target !== etag) holdS = Math.max(holdS, (quiet.getTime() - this.now().getTime()) / 1000);
      if (target !== etag && holdS <= 0) return { device, ready: true };
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { device, ready: false };
      const ms = Math.min(remaining, Number.isFinite(holdS) ? holdS * 1000 + 50 : remaining);
      await new Promise<void>((resolve) => {
        const w: Waiter = { deviceId, wake: () => done() };
        const t = setTimeout(() => done(), ms);
        const done = () => {
          clearTimeout(t);
          this.waiters.delete(w);
          resolve();
        };
        this.waiters.add(w);
      });
    }
  }

  newDeviceId(): string {
    return randomUUID();
  }
}

export { STEPS_PAGE_ID };

const hash = (s: string) => createHash('sha1').update(s).digest('hex').slice(0, 12);
