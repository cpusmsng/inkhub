import { createHash, randomBytes } from 'node:crypto';
import { isLinkLocalOrMeta } from './net-guard.js';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { and, asc, eq, gt, gte, inArray, lt, or } from 'drizzle-orm';
import ICAL from 'ical.js';
import type { PaletteColor } from '@inkhub/protocol';
import type { CalendarData, CalendarEvent, CalendarInfo } from '@inkhub/render-core';
import type { FetchFn } from '../fetch-fn.js';
import type { Config } from '../config.js';
import { schema, type Db } from '../db/index.js';
import { SecretStore, SecretsError } from './secrets.js';

/**
 * Calendar: ICS sources (secret iCal address from Google/iCloud/Outlook) and Google
 * Calendar via OAuth (read-only). Sync every 5 min into the cache table
 * `calendar_events`; rendering reads only the cache (`data()`), never waits for the network.
 *
 * Times are stored in UTC (ISO). An all-day event = local midnight of the start day until midnight
 * of the day after the last day (exclusive), in the `config.tz` zone (e.g. Europe/Berlin).
 */

export const SYNC_INTERVAL_MS = 5 * 60_000;
/** event window: today 00:00 to +35 days */
export const WINDOW_DAYS = 35;
/** after this time without a successful sync the data is "stale" (marker in the widget) */
const STALE_MS = 30 * 60_000;
const ICS_MAX_BYTES = 5 * 1024 * 1024;
const ICS_TIMEOUT_MS = 20_000;
const GOOGLE_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 5;
/** guard against endless RRULEs (a daily event since 2000 is ~10,000 occurrences) */
const MAX_ITERATIONS = 20_000;
const MAX_EVENTS = 5000;
const CALENDAR_LIST_TTL_MS = 60 * 60_000;
const STATE_TTL_MS = 10 * 60_000;
const USER_AGENT = 'inkhub-server (https://github.com/cpusmsng/inkhub)';

export const GOOGLE_SCOPES = ['https://www.googleapis.com/auth/calendar.calendarlist.readonly', 'https://www.googleapis.com/auth/calendar.events.readonly'];
const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const GOOGLE_API = 'https://www.googleapis.com/calendar/v3';

export type SourceKind = 'ics' | 'google';
export type SourceStatus = 'pending' | 'ok' | 'error' | 'reauth';

export const STATUS_TEXT: Record<SourceStatus, string> = {
  pending: 'Waiting for sync',
  ok: 'Connected',
  error: 'Error',
  reauth: 'Needs reconnecting',
};

/**
 * Google API error in plain words with the reason from the response body. Most often 403: the
 * Google Calendar API is not enabled in the Google Cloud project (SERVICE_DISABLED / accessNotConfigured).
 */
export async function googleApiError(res: Response): Promise<string> {
  let message = '';
  let reasons: string[] = [];
  try {
    const body = (await res.json()) as { error?: { message?: string; status?: string; errors?: { reason?: string }[]; details?: { reason?: string }[] } };
    message = String(body.error?.message ?? '');
    reasons = [body.error?.status, ...(body.error?.errors ?? []).map((e) => e.reason), ...(body.error?.details ?? []).map((d) => d.reason)].filter((r): r is string => !!r);
  } catch {
    /* body is not JSON */
  }
  const has = (r: string) => reasons.includes(r) || message.includes(r);
  if (res.status === 403 && (has('SERVICE_DISABLED') || has('accessNotConfigured') || /has not been used|is disabled/i.test(message)))
    return 'HTTP 403 – the Google Calendar API is not enabled in the Google Cloud project (APIs & Services → Library → Google Calendar API → Enable); after enabling it wait a few minutes and reconnect';
  if (res.status === 403 && (has('insufficientPermissions') || has('ACCESS_TOKEN_SCOPE_INSUFFICIENT')))
    return 'HTTP 403 – missing permission to read calendars; reconnect and tick both boxes on the consent screen';
  if (res.status === 429 || has('rateLimitExceeded') || has('userRateLimitExceeded')) return `HTTP ${res.status} – Google rate-limited the requests, will retry later`;
  return `HTTP ${res.status}${message ? ` – ${message.slice(0, 200)}` : ''}`;
}

export class CalendarError extends Error {
  constructor(
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
  }
}

/** Google revoked the token (invalid_grant) – the user must reconnect the account. */
class ReauthError extends Error {}

export type LookupFn = (host: string) => Promise<{ address: string; family: number }[]>;
const defaultLookup: LookupFn = (host) => dnsLookup(host, { all: true });

// ── time zones ───────────────────────────────────────────────────────────────

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    fmtCache.set(tz, f);
  }
  return f;
}

/** local time parts in the zone */
export function localParts(ms: number, tz: string): { y: number; M: number; d: number; h: number; m: number; s: number } {
  const p: Record<string, number> = {};
  for (const x of fmt(tz).formatToParts(new Date(ms))) if (x.type !== 'literal') p[x.type] = Number(x.value);
  return { y: p.year!, M: p.month!, d: p.day!, h: p.hour! % 24, m: p.minute!, s: p.second! };
}

function offsetMs(ms: number, tz: string): number {
  const p = localParts(ms, tz);
  return Date.UTC(p.y, p.M - 1, p.d, p.h, p.m, p.s) - Math.floor(ms / 1000) * 1000;
}

/** Local (wall) time in an IANA zone → UTC ms. Correct also around DST changes. */
export function wallToUtc(y: number, M: number, d: number, h: number, m: number, s: number, tz: string): number {
  const guess = Date.UTC(y, M - 1, d, h, m, s);
  const off1 = offsetMs(guess - offsetMs(guess, tz), tz);
  const t = guess - off1;
  const off2 = offsetMs(t, tz);
  return off2 === off1 ? t : guess - off2;
}

export function localDay(ms: number, tz: string): string {
  const p = localParts(ms, tz);
  return `${p.y}-${String(p.M).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
}

/** local midnight (shifted by `addDays` days) in UTC ms */
export function localMidnight(ms: number, tz: string, addDays = 0): number {
  const p = localParts(ms, tz);
  const base = new Date(Date.UTC(p.y, p.M - 1, p.d + addDays));
  return wallToUtc(base.getUTCFullYear(), base.getUTCMonth() + 1, base.getUTCDate(), 0, 0, 0, tz);
}

const ianaCache = new Map<string, string | null>();
/** TZID from ICS → a valid IANA zone (also `/mozilla.org/…/Europe/Berlin`), otherwise null */
export function ianaZone(tzid: string): string | null {
  if (ianaCache.has(tzid)) return ianaCache.get(tzid)!;
  const segs = tzid.replace(/^\/+/, '').split('/').filter(Boolean);
  let found: string | null = null;
  for (let i = 0; i < segs.length && !found; i++) {
    const cand = segs.slice(i).join('/');
    if (!/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$/.test(cand)) continue;
    if (cand === 'UTC' || cand === 'GMT' || cand.includes('/')) {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: cand });
        found = cand;
      } catch {
        // unknown zone (e.g. Outlook "Central Europe Standard Time" → VTIMEZONE)
      }
    }
  }
  ianaCache.set(tzid, found);
  return found;
}

// ── colors ───────────────────────────────────────────────────────────────────

/** Google Calendar `colorId` of a calendar → backgroundColor (colors.get, calendar section). */
const GOOGLE_CALENDAR_COLORS: Record<string, string> = {
  '1': '#ac725e', '2': '#d06b64', '3': '#f83a22', '4': '#fa573c', '5': '#ff7537', '6': '#ffad46',
  '7': '#42d692', '8': '#16a765', '9': '#7bd148', '10': '#b3dc6c', '11': '#fbe983', '12': '#fad165',
  '13': '#92e1c0', '14': '#9fe1e7', '15': '#9fc6e7', '16': '#4986e7', '17': '#9a9cff', '18': '#b99aff',
  '19': '#c2c2c2', '20': '#cabdbf', '21': '#cca6ac', '22': '#f691b2', '23': '#cd74e6', '24': '#a47ae2',
};

/**
 * Nearest palette color by hue (Google colors are pastel, hence not RGB distance).
 * Grey and very dark → black; white is never suggested (the stripe would not show on a white background).
 */
export function suggestPaletteColor(hex: string | null | undefined, colorId?: string | null): PaletteColor {
  const h0 = hex && /^#?[0-9a-f]{6}$/i.test(hex) ? hex : colorId ? GOOGLE_CALENDAR_COLORS[colorId] : null;
  if (!h0) return 'blue';
  const n = parseInt(h0.replace('#', ''), 16);
  const [r, g, b] = [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const s = max === min ? 0 : l > 0.5 ? (max - min) / (2 - max - min) : (max - min) / (max + min);
  if (s < 0.18 || l < 0.18) return 'black';
  let hue = 0;
  if (max === r) hue = ((g - b) / (max - min)) % 6;
  else if (max === g) hue = (b - r) / (max - min) + 2;
  else hue = (r - g) / (max - min) + 4;
  hue = (hue * 60 + 360) % 360;
  if (hue < 30 || hue >= 300) return 'red';
  if (hue < 70) return 'yellow';
  if (hue < 175) return 'green';
  return 'blue';
}

// ── ICS ──────────────────────────────────────────────────────────────────────

export interface ParsedEvent {
  id: string;
  title: string;
  start: number;
  end: number;
  allDay: boolean;
  location: string | null;
  private: boolean;
}

type IcalTime = InstanceType<typeof ICAL.Time>;
type IcalComponent = InstanceType<typeof ICAL.Component>;

function timeToMs(t: IcalTime, tzid: string | null, defaultTz: string): number {
  if (t.isDate) return wallToUtc(t.year, t.month, t.day, 0, 0, 0, defaultTz);
  if (t.zone === ICAL.Timezone.utcTimezone || t.zone?.tzid === 'UTC') return Date.UTC(t.year, t.month - 1, t.day, t.hour, t.minute, t.second);
  const iana = tzid ? ianaZone(tzid) : null;
  if (iana) return wallToUtc(t.year, t.month, t.day, t.hour, t.minute, t.second, iana);
  // TZID without an IANA name (Outlook): VTIMEZONE definition in the file
  if (t.zone && t.zone !== ICAL.Timezone.localTimezone) return t.toUnixTime() * 1000;
  // floating time = local time of the display
  return wallToUtc(t.year, t.month, t.day, t.hour, t.minute, t.second, defaultTz);
}

const tzidOf = (c: IcalComponent, prop: string): string | null => {
  const v = c.getFirstProperty(prop)?.getParameter('tzid');
  return typeof v === 'string' ? v : Array.isArray(v) ? (v[0] ?? null) : null;
};

function textOf(c: IcalComponent, prop: string): string | null {
  const v = c.getFirstPropertyValue(prop);
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/**
 * Expands ICS into events that overlap [from, to). Recurrence (RRULE/RDATE), exceptions
 * (EXDATE, RECURRENCE-ID), all-day and multi-day events, TZID (IANA and VTIMEZONE), UTC
 * and floating times.
 */
export function parseIcs(text: string, opts: { timeZone: string; from: number; to: number }): ParsedEvent[] {
  const tz = opts.timeZone;
  let root: IcalComponent;
  try {
    const jcal = ICAL.parse(text);
    const first = Array.isArray(jcal) && typeof jcal[0] === 'string' ? jcal : (jcal as unknown[])[0];
    root = new ICAL.Component(first as never);
  } catch (err) {
    throw new CalendarError(`Cannot read the ICS: ${err instanceof Error ? err.message : String(err)}`, 502);
  }
  const vevents = root.getAllSubcomponents('vevent');
  const masters: IcalComponent[] = [];
  /** exceptions by UID → UTC ms of the original occurrence */
  const overridden = new Map<string, Set<number>>();
  const out: ParsedEvent[] = [];

  const push = (c: IcalComponent, uid: string, start: number, end: number, allDay: boolean, idSuffix: string) => {
    if (end <= start) end = allDay ? start + 86_400_000 : start;
    // zero duration is still shown (e.g. a reminder at 9:00)
    if (!(start < opts.to && (end > opts.from || (end === start && start >= opts.from)))) return;
    const cls = (textOf(c, 'class') ?? '').toUpperCase();
    out.push({
      id: `${uid}|${idSuffix}`,
      title: (textOf(c, 'summary') ?? '(untitled)').slice(0, 500),
      start,
      end,
      allDay,
      location: textOf(c, 'location')?.slice(0, 300) ?? null,
      private: cls === 'PRIVATE' || cls === 'CONFIDENTIAL',
    });
  };

  for (const c of vevents) {
    const uid = textOf(c, 'uid') ?? `nouid-${createHash('sha1').update(c.toString()).digest('hex').slice(0, 12)}`;
    const rid = c.getFirstPropertyValue('recurrence-id') as IcalTime | null;
    if (rid) {
      const ms = timeToMs(rid, tzidOf(c, 'recurrence-id'), tz);
      let set = overridden.get(uid);
      if (!set) overridden.set(uid, (set = new Set()));
      set.add(ms);
      // a moved/modified occurrence is a separate event (even if it moved into the window from outside)
      if ((textOf(c, 'status') ?? '').toUpperCase() === 'CANCELLED') continue;
      const ev = new ICAL.Event(c);
      if (!ev.startDate) continue;
      const allDay = ev.startDate.isDate;
      push(c, uid, timeToMs(ev.startDate, tzidOf(c, 'dtstart'), tz), timeToMs(ev.endDate, tzidOf(c, 'dtend') ?? tzidOf(c, 'dtstart'), tz), allDay, `r${ms}`);
    } else masters.push(c);
  }

  for (const c of masters) {
    if (out.length >= MAX_EVENTS) break;
    if ((textOf(c, 'status') ?? '').toUpperCase() === 'CANCELLED') continue;
    const uid = textOf(c, 'uid') ?? `nouid-${createHash('sha1').update(c.toString()).digest('hex').slice(0, 12)}`;
    const ev = new ICAL.Event(c);
    if (!ev.startDate) continue;
    const startTz = tzidOf(c, 'dtstart');
    const endTz = tzidOf(c, 'dtend') ?? startTz;
    const allDay = ev.startDate.isDate;
    if (!ev.isRecurring()) {
      push(c, uid, timeToMs(ev.startDate, startTz, tz), timeToMs(ev.endDate, endTz, tz), allDay, 'single');
      continue;
    }
    // EXDATE ourselves too (ical.js compares them in the DTSTART zone; with an unknown TZID they would miss)
    const exdates = new Set<number>();
    for (const p of c.getAllProperties('exdate')) {
      const ptz = p.getParameter('tzid');
      for (const v of p.getValues() as IcalTime[]) exdates.add(timeToMs(v, typeof ptz === 'string' ? ptz : startTz, tz));
    }
    const skip = overridden.get(uid);
    const it = ev.iterator();
    for (let i = 0, next: IcalTime | null; i < MAX_ITERATIONS && (next = it.next()); i++) {
      const start = timeToMs(next, startTz, tz);
      if (start >= opts.to) break;
      if (exdates.has(start) || skip?.has(start)) continue;
      const det = ev.getOccurrenceDetails(next);
      push(c, uid, start, timeToMs(det.endDate, endTz, tz), allDay, String(start));
      if (out.length >= MAX_EVENTS) break;
    }
  }
  return out.sort((a, b) => a.start - b.start || a.title.localeCompare(b.title));
}

// ── URL safety ────────────────────────────────────────────────

/** Link-local and cloud metadata; private ranges (LAN, Tailscale) are allowed on purpose. Also IPv4-mapped IPv6 (`::ffff:a9fe:a9fe`). */
export const isBlockedAddress = isLinkLocalOrMeta;

const BLOCKED_HOSTS = new Set(['metadata', 'metadata.google.internal', 'metadata.goog']);

/** Validates and normalizes an ICS address (webcal:// → https://). */
export function checkIcsUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw.trim().replace(/^webcals?:\/\//i, 'https://'));
  } catch {
    throw new CalendarError('Invalid calendar address');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new CalendarError('The calendar address must be http(s) or webcal');
  if (u.username || u.password) throw new CalendarError('The address must not contain a user name and password');
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (BLOCKED_HOSTS.has(host) || isBlockedAddress(host)) throw new CalendarError('The address points to a link-local or metadata server – not allowed');
  return u;
}

/** Address preview without the secret part (for the UI). */
export function urlHint(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}/…`;
  } catch {
    return '…';
  }
}

async function readLimited(res: Response, max: number): Promise<string> {
  const len = Number(res.headers.get('content-length') ?? '0');
  if (len > max) throw new CalendarError('The calendar is larger than 5 MB', 413);
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw new CalendarError('The calendar is larger than 5 MB', 413);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// ── Google ───────────────────────────────────────────────────────────────────

export interface GoogleEvent {
  id: string;
  status?: string;
  summary?: string;
  location?: string;
  visibility?: string;
  start?: { date?: string; dateTime?: string; timeZone?: string };
  end?: { date?: string; dateTime?: string; timeZone?: string };
  attendees?: { self?: boolean; responseStatus?: string }[];
}

interface GoogleCalendarEntry {
  id: string;
  summary?: string;
  summaryOverride?: string;
  backgroundColor?: string;
  colorId?: string;
  primary?: boolean;
  deleted?: boolean;
  accessRole?: string;
}

function dateToMs(date: string, tz: string): number {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return wallToUtc(y, m, d, 0, 0, 0, tz);
}

/** Google event → cache row; null = remove (cancelled, declined, no time). */
export function mapGoogleEvent(e: GoogleEvent, tz: string): Omit<ParsedEvent, 'id'> | null {
  if (e.status === 'cancelled') return null;
  if (e.attendees?.some((a) => a.self && a.responseStatus === 'declined')) return null;
  const s = e.start;
  const en = e.end;
  if (!s || !(s.date || s.dateTime)) return null;
  const allDay = !!s.date;
  const start = s.date ? dateToMs(s.date, tz) : Date.parse(s.dateTime!);
  let end = en?.date ? dateToMs(en.date, tz) : en?.dateTime ? Date.parse(en.dateTime) : start + (allDay ? 86_400_000 : 0);
  if (!Number.isFinite(start)) return null;
  if (!Number.isFinite(end) || end < start) end = start;
  return {
    title: (e.summary?.trim() || '(untitled)').slice(0, 500),
    start,
    end,
    allDay,
    location: e.location?.trim().slice(0, 300) || null,
    private: e.visibility === 'private' || e.visibility === 'confidential',
  };
}

const b64url = (b: Buffer) => b.toString('base64url');

// ── service ──────────────────────────────────────────────────────────────────

export interface CalendarView {
  /** `<source>/<calendar>` (id for the widget) */
  id: string;
  calendarId: string;
  name: string;
  remoteName: string;
  color: PaletteColor;
  suggestedColor: PaletteColor;
  enabled: boolean;
  syncedAt: string | null;
}

export interface SourceView {
  id: string;
  kind: SourceKind;
  name: string;
  account: string | null;
  /** ICS: only scheme and host, the secret part of the address is not returned */
  urlHint: string | null;
  status: SourceStatus;
  statusText: string;
  lastSyncAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  createdAt: string;
  calendars: CalendarView[];
}

export interface SyncResult {
  ok: boolean;
  status: SourceStatus;
  events: number;
  error: string | null;
}

export type CalendarConfig = Pick<Config, 'tz' | 'secretsKey' | 'google'>;

interface OAuthState {
  verifier: string;
  actor: string;
  expires: number;
}

const PALETTE = new Set(['black', 'white', 'yellow', 'red', 'blue', 'green']);
const asColor = (c: string): PaletteColor => (PALETTE.has(c) ? (c as PaletteColor) : 'black');
const newId = (prefix: string) => `${prefix}_${randomBytes(6).toString('hex')}`;
const icsSecret = (id: string) => `calendar:ics:${id}`;
const googleSecret = (id: string) => `calendar:google:${id}`;

export class CalendarService {
  readonly secrets: SecretStore;
  /** displayed data changed (re-render and waking the long-poll) */
  onUpdate: () => void = () => {};
  /** Google revoked access (webhook/notification "Needs reconnecting") */
  onReauth: (source: { id: string; name: string; account: string | null }) => void = () => {};

  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<void> | null = null;
  private inflight = new Map<string, Promise<SyncResult>>();
  private failures = new Map<string, { count: number; nextAt: number }>();
  private tokens = new Map<string, { token: string; expires: number }>();
  private states = new Map<string, OAuthState>();
  private lastKey = '';

  constructor(
    private readonly db: Db,
    private readonly fetchFn: FetchFn,
    private readonly config: CalendarConfig,
    private readonly now: () => Date = () => new Date(),
    private readonly lookup: LookupFn = defaultLookup,
  ) {
    this.secrets = new SecretStore(db, config.secretsKey, now);
  }

  get googleConfigured(): boolean {
    return !!this.config.google && this.secrets.available;
  }

  // ── timer ──────────────────────────────────────────────────────────────────
  start(): void {
    if (this.timer) return;
    this.lastKey = this.dataKey();
    this.timer = setInterval(() => void this.syncAll(), SYNC_INTERVAL_MS);
    this.timer.unref?.();
    void this.syncAll();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Syncs all sources (with backoff after an error; "Needs reconnecting" is skipped). */
  syncAll(): Promise<void> {
    if (this.running) return this.running;
    this.running = (async () => {
      const nowMs = this.now().getTime();
      for (const s of this.db.select().from(schema.calendarSources).orderBy(asc(schema.calendarSources.createdAt)).all()) {
        if (s.status === 'reauth') continue;
        const f = this.failures.get(s.id);
        if (f && f.nextAt > nowMs) continue;
        await this.syncSource(s.id);
      }
    })().finally(() => (this.running = null));
    return this.running;
  }

  /** Sync of one source (also the "Test" button). Errors are written to the source status. */
  syncSource(id: string): Promise<SyncResult> {
    const running = this.inflight.get(id);
    if (running) return running;
    const job = this.doSync(id).finally(() => this.inflight.delete(id));
    this.inflight.set(id, job);
    return job;
  }

  private async doSync(id: string): Promise<SyncResult> {
    const src = this.sourceRow(id);
    if (!src) throw new CalendarError('Zdroj neexistuje', 404);
    const at = this.now().toISOString();
    let result: SyncResult;
    try {
      const events = src.kind === 'ics' ? await this.syncIcs(id) : await this.syncGoogle(id);
      this.db
        .update(schema.calendarSources)
        .set({ status: 'ok', lastSyncAt: at, lastSuccessAt: at, lastError: null, lastErrorAt: null })
        .where(eq(schema.calendarSources.id, id))
        .run();
      this.failures.delete(id);
      result = { ok: true, status: 'ok', events, error: null };
    } catch (err) {
      const reauth = err instanceof ReauthError;
      const message = err instanceof Error ? err.message : String(err);
      const status: SourceStatus = reauth ? 'reauth' : 'error';
      this.db.update(schema.calendarSources).set({ status, lastSyncAt: at, lastError: message, lastErrorAt: at }).where(eq(schema.calendarSources.id, id)).run();
      const f = this.failures.get(id) ?? { count: 0, nextAt: 0 };
      f.count += 1;
      // 5, 10, 20, 40, 60 min
      f.nextAt = this.now().getTime() + Math.min(60 * 60_000, SYNC_INTERVAL_MS * 2 ** (f.count - 1));
      this.failures.set(id, f);
      if (reauth && src.status !== 'reauth') this.onReauth({ id, name: src.name, account: src.account });
      result = { ok: false, status, events: 0, error: message };
    }
    this.notifyIfChanged();
    return result;
  }

  private notifyIfChanged(): void {
    const k = this.dataKey();
    if (k !== this.lastKey) {
      this.lastKey = k;
      this.onUpdate();
    }
  }

  private window(): { from: number; to: number; day: string } {
    const nowMs = this.now().getTime();
    const from = localMidnight(nowMs, this.config.tz);
    return { from, to: localMidnight(nowMs, this.config.tz, WINDOW_DAYS + 1), day: localDay(nowMs, this.config.tz) };
  }

  // ── ICS ────────────────────────────────────────────────────────────────────
  private async fetchIcs(raw: string): Promise<string> {
    let url = checkIcsUrl(raw);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      await this.assertSafeHost(url);
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), ICS_TIMEOUT_MS);
      try {
        let res: Response;
        try {
          res = await this.fetchFn(url, { signal: controller.signal, redirect: 'manual', headers: { 'User-Agent': USER_AGENT, Accept: 'text/calendar, text/plain;q=0.8, */*;q=0.5' } });
        } catch {
          throw new CalendarError('The calendar is not responding (timeout or network)', 502);
        }
        if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
          url = checkIcsUrl(new URL(res.headers.get('location')!, url).toString());
          continue;
        }
        if (res.status === 401 || res.status === 403 || res.status === 404)
          throw new CalendarError(`The calendar refused access (HTTP ${res.status}) – is the address correct and still valid?`, 502);
        if (!res.ok) throw new CalendarError(`The calendar returned HTTP ${res.status}`, 502);
        const text = await readLimited(res, ICS_MAX_BYTES);
        if (!text.includes('BEGIN:VCALENDAR')) throw new CalendarError('The address does not return iCalendar (BEGIN:VCALENDAR missing) – is it the secret address in iCal format?', 502);
        return text;
      } finally {
        clearTimeout(t);
      }
    }
    throw new CalendarError('Too many redirects', 502);
  }

  private async assertSafeHost(url: URL): Promise<void> {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(host)) return;
    let addrs: { address: string }[];
    try {
      addrs = await this.lookup(host);
    } catch {
      throw new CalendarError(`Cannot resolve the address ${host} (DNS)`, 502);
    }
    if (addrs.some((a) => isBlockedAddress(a.address))) throw new CalendarError('The address points to a link-local or metadata server – not allowed');
  }

  private async syncIcs(id: string): Promise<number> {
    const url = this.secrets.get(icsSecret(id));
    if (!url) throw new CalendarError('The stored calendar address is missing');
    const text = await this.fetchIcs(url);
    const w = this.window();
    const events = parseIcs(text, { timeZone: this.config.tz, from: w.from, to: w.to });
    const at = this.now().toISOString();
    this.db.transaction((tx) => {
      tx.delete(schema.calendarEvents).where(eq(schema.calendarEvents.sourceId, id)).run();
      for (const e of events) tx.insert(schema.calendarEvents).values(this.row(id, 'main', e.id, e)).onConflictDoNothing().run();
      tx.update(schema.calendarCalendars).set({ syncedAt: at, fullSyncDay: w.day }).where(eq(schema.calendarCalendars.sourceId, id)).run();
    });
    return events.length;
  }

  private row(sourceId: string, calendarId: string, eventId: string, e: Omit<ParsedEvent, 'id'>) {
    return {
      sourceId,
      calendarId,
      eventId,
      title: e.title,
      startAt: new Date(e.start).toISOString(),
      endAt: new Date(e.end).toISOString(),
      allDay: e.allDay,
      location: e.location,
      private: e.private,
    };
  }

  // ── Google: OAuth ──────────────────────────────────────────────────────────
  private requireGoogle(): NonNullable<CalendarConfig['google']> {
    if (!this.config.google) throw new CalendarError('Google Calendar is not set up: GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are missing in .env (docs/GOOGLE-CALENDAR.md)', 503);
    if (!this.secrets.available) throw new SecretsError('SECRETS_KEY is missing in .env (openssl rand -hex 32) – without it the Google token cannot be stored safely.');
    return this.config.google;
  }

  /** Google consent URL (Authorization Code + PKCE S256 + state). */
  googleAuthUrl(actor: string, loginHint?: string | null): string {
    const g = this.requireGoogle();
    const nowMs = this.now().getTime();
    for (const [k, s] of this.states) if (s.expires < nowMs) this.states.delete(k);
    const state = b64url(randomBytes(24));
    const verifier = b64url(randomBytes(48));
    this.states.set(state, { verifier, actor, expires: nowMs + STATE_TTL_MS });
    const q = new URLSearchParams({
      client_id: g.clientId,
      redirect_uri: g.redirectUri,
      response_type: 'code',
      scope: GOOGLE_SCOPES.join(' '),
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'false',
      state,
      code_challenge: b64url(createHash('sha256').update(verifier).digest()),
      code_challenge_method: 'S256',
    });
    if (loginHint) q.set('login_hint', loginHint);
    return `${GOOGLE_AUTH_URL}?${q}`;
  }

  /** Return from consent: code exchange, storing the refresh token, calendars and the first sync. */
  async googleCallback(q: { code?: string; state?: string; error?: string }, actor: string): Promise<{ sourceId: string; account: string; created: boolean }> {
    const g = this.requireGoogle();
    const st = q.state ? this.states.get(q.state) : undefined;
    if (q.state) this.states.delete(q.state);
    if (!st || st.expires < this.now().getTime()) throw new CalendarError('Invalid or expired connection attempt (state) – start again');
    if (st.actor !== actor) throw new CalendarError('The connection was started by another user', 403);
    if (q.error) throw new CalendarError(q.error === 'access_denied' ? 'Access to the calendar was denied' : `Google returned an error: ${q.error}`);
    if (!q.code) throw new CalendarError('Google did not return an authorization code');

    const tok = await this.tokenRequest({
      grant_type: 'authorization_code',
      code: q.code,
      redirect_uri: g.redirectUri,
      client_id: g.clientId,
      client_secret: g.clientSecret,
      code_verifier: st.verifier,
    });
    if (!tok.ok) throw new CalendarError(`Code exchange failed: ${tok.body.error_description ?? tok.body.error ?? `HTTP ${tok.status}`}`, 502);
    const granted = new Set(String(tok.body.scope ?? '').split(/\s+/));
    if (!GOOGLE_SCOPES.every((s) => granted.has(s)))
      throw new CalendarError('On the consent screen allow reading both the calendar list and the events (tick both boxes)');
    const refresh = typeof tok.body.refresh_token === "string" ? tok.body.refresh_token : null;
    if (!refresh) throw new CalendarError('Google did not return a refresh token – remove the app access at myaccount.google.com/permissions and reconnect', 502);
    const access = String(tok.body.access_token);

    const list = await this.calendarListWith(access);
    const primary = list.find((c) => c.primary);
    const account = primary?.id ?? list[0]?.id ?? 'Google';
    const existing = this.db
      .select()
      .from(schema.calendarSources)
      .where(and(eq(schema.calendarSources.kind, 'google'), eq(schema.calendarSources.account, account)))
      .get();
    const sourceId = existing?.id ?? newId('g');
    const at = this.now().toISOString();
    if (existing) {
      this.db.update(schema.calendarSources).set({ status: 'pending', lastError: null, lastErrorAt: null }).where(eq(schema.calendarSources.id, sourceId)).run();
      // on reconnect start with a full sync
      this.db.update(schema.calendarCalendars).set({ syncToken: null, fullSyncDay: null }).where(eq(schema.calendarCalendars.sourceId, sourceId)).run();
    } else {
      this.db.insert(schema.calendarSources).values({ id: sourceId, kind: 'google', name: account, account, status: 'pending', createdAt: at, createdBy: actor }).run();
    }
    this.secrets.set(googleSecret(sourceId), refresh);
    this.tokens.set(sourceId, { token: access, expires: this.now().getTime() + (Number(tok.body.expires_in ?? 3600) - 60) * 1000 });
    this.failures.delete(sourceId);
    this.applyCalendarList(sourceId, list);
    await this.syncSource(sourceId);
    return { sourceId, account, created: !existing };
  }

  private async tokenRequest(form: Record<string, string>): Promise<{ ok: boolean; status: number; body: Record<string, unknown> & { error?: string; error_description?: string } }> {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), GOOGLE_TIMEOUT_MS);
    try {
      const res = await this.fetchFn(GOOGLE_TOKEN_URL, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'User-Agent': USER_AGENT },
        body: new URLSearchParams(form).toString(),
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      return { ok: res.ok, status: res.status, body };
    } catch {
      throw new CalendarError('Google is not responding (timeout or network)', 502);
    } finally {
      clearTimeout(t);
    }
  }

  private async accessToken(sourceId: string, force = false): Promise<string> {
    const hit = this.tokens.get(sourceId);
    if (!force && hit && hit.expires > this.now().getTime()) return hit.token;
    const g = this.requireGoogle();
    const refresh = this.secrets.get(googleSecret(sourceId));
    if (!refresh) throw new ReauthError('The stored token is missing – reconnect the Google account');
    const tok = await this.tokenRequest({ grant_type: 'refresh_token', refresh_token: refresh, client_id: g.clientId, client_secret: g.clientSecret });
    if (!tok.ok) {
      if (tok.body.error === 'invalid_grant') throw new ReauthError('Google revoked access (token invalid or expired) – reconnect needed');
      throw new CalendarError(`Obnovenie tokenu zlyhalo: ${tok.body.error_description ?? tok.body.error ?? `HTTP ${tok.status}`}`, 502);
    }
    const token = String(tok.body.access_token);
    this.tokens.set(sourceId, { token, expires: this.now().getTime() + (Number(tok.body.expires_in ?? 3600) - 60) * 1000 });
    return token;
  }

  private async gget(url: string, token: string): Promise<Response> {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), GOOGLE_TIMEOUT_MS);
    try {
      return await this.fetchFn(url, { signal: controller.signal, headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'User-Agent': USER_AGENT } });
    } catch {
      throw new CalendarError('The Google Calendar API is not responding (timeout or network)', 502);
    } finally {
      clearTimeout(t);
    }
  }

  /** GET with the source token; on 401 refreshes the token once. */
  private async gfetch(sourceId: string, url: string): Promise<Response> {
    let res = await this.gget(url, await this.accessToken(sourceId));
    if (res.status === 401) res = await this.gget(url, await this.accessToken(sourceId, true));
    if (res.status === 401) throw new ReauthError('Google refused access (401) – reconnect needed');
    return res;
  }

  private async calendarListWith(token: string | null, sourceId?: string): Promise<GoogleCalendarEntry[]> {
    const out: GoogleCalendarEntry[] = [];
    let page: string | undefined;
    for (let i = 0; i < 10; i++) {
      const q = new URLSearchParams({ maxResults: '250' });
      if (page) q.set('pageToken', page);
      const url = `${GOOGLE_API}/users/me/calendarList?${q}`;
      const res = token ? await this.gget(url, token) : await this.gfetch(sourceId!, url);
      if (!res.ok) throw new CalendarError(`Calendar list: ${await googleApiError(res)}`, 502);
      const body = (await res.json()) as { items?: GoogleCalendarEntry[]; nextPageToken?: string };
      out.push(...(body.items ?? []).filter((c) => !c.deleted));
      page = body.nextPageToken;
      if (!page) break;
    }
    return out;
  }

  /** New calendars are added (only the primary one enabled), vanished ones are deleted; selection and colors stay. */
  private applyCalendarList(sourceId: string, list: GoogleCalendarEntry[]): void {
    const existing = new Map(this.db.select().from(schema.calendarCalendars).where(eq(schema.calendarCalendars.sourceId, sourceId)).all().map((c) => [c.calendarId, c]));
    const seen = new Set<string>();
    this.db.transaction((tx) => {
      list.forEach((c, i) => {
        seen.add(c.id);
        const remoteName = (c.summaryOverride || c.summary || c.id).slice(0, 200);
        const remoteColor = c.backgroundColor ?? (c.colorId ? (GOOGLE_CALENDAR_COLORS[c.colorId] ?? null) : null);
        if (existing.has(c.id)) {
          tx.update(schema.calendarCalendars)
            .set({ remoteName, remoteColor, sortOrder: i })
            .where(and(eq(schema.calendarCalendars.sourceId, sourceId), eq(schema.calendarCalendars.calendarId, c.id)))
            .run();
        } else {
          tx.insert(schema.calendarCalendars)
            .values({ sourceId, calendarId: c.id, name: remoteName.slice(0, 40), remoteName, color: suggestPaletteColor(c.backgroundColor, c.colorId), remoteColor, enabled: c.primary === true, sortOrder: i })
            .run();
        }
      });
      // Google sometimes does not mark the primary calendar (or the account has none): enable at least
      // the first one, otherwise the widget would show "nothing enabled" right after connecting
      if (!existing.size && list.length && !list.some((c) => c.primary === true)) {
        tx.update(schema.calendarCalendars)
          .set({ enabled: true })
          .where(and(eq(schema.calendarCalendars.sourceId, sourceId), eq(schema.calendarCalendars.calendarId, list[0]!.id)))
          .run();
      }
      for (const id of existing.keys())
        if (!seen.has(id)) {
          tx.delete(schema.calendarCalendars).where(and(eq(schema.calendarCalendars.sourceId, sourceId), eq(schema.calendarCalendars.calendarId, id))).run();
          tx.delete(schema.calendarEvents).where(and(eq(schema.calendarEvents.sourceId, sourceId), eq(schema.calendarEvents.calendarId, id))).run();
        }
      tx.update(schema.calendarSources).set({ calendarsSyncedAt: this.now().toISOString() }).where(eq(schema.calendarSources.id, sourceId)).run();
    });
  }

  // ── Google: sync ───────────────────────────────────────────────────────────
  private async syncGoogle(sourceId: string): Promise<number> {
    const src = this.sourceRow(sourceId)!;
    const nowMs = this.now().getTime();
    if (!src.calendarsSyncedAt || nowMs - Date.parse(src.calendarsSyncedAt) > CALENDAR_LIST_TTL_MS) {
      this.applyCalendarList(sourceId, await this.calendarListWith(null, sourceId));
    }
    const cals = this.db
      .select()
      .from(schema.calendarCalendars)
      .where(and(eq(schema.calendarCalendars.sourceId, sourceId), eq(schema.calendarCalendars.enabled, true)))
      .all();
    const errors: string[] = [];
    for (const cal of cals) {
      try {
        await this.syncGoogleCalendar(sourceId, cal.calendarId, cal.syncToken, cal.fullSyncDay);
      } catch (err) {
        if (err instanceof ReauthError || err instanceof SecretsError) throw err;
        errors.push(`${cal.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (errors.length) throw new CalendarError(errors.join('; '), 502);
    return this.db
      .select({ id: schema.calendarEvents.eventId })
      .from(schema.calendarEvents)
      .where(eq(schema.calendarEvents.sourceId, sourceId))
      .all().length;
  }

  /**
   * Full sync (window today to +35 days, `singleEvents`, `orderBy=startTime`) once a day
   * and when the token is missing; otherwise incremental via `syncToken` (Google does not allow
   * combining it with timeMin/timeMax/orderBy). On 410 Gone the calendar cache is cleared and a full sync runs.
   */
  private async syncGoogleCalendar(sourceId: string, calendarId: string, syncToken: string | null, fullSyncDay: string | null): Promise<void> {
    const w = this.window();
    const base = `${GOOGLE_API}/calendars/${encodeURIComponent(calendarId)}/events`;
    const tz = this.config.tz;
    const incremental = !!syncToken && fullSyncDay === w.day;
    const params: Record<string, string> = incremental
      ? { syncToken: syncToken!, singleEvents: 'true', timeZone: tz, maxResults: '2500' }
      : {
          timeMin: new Date(w.from).toISOString(),
          timeMax: new Date(w.to).toISOString(),
          singleEvents: 'true',
          orderBy: 'startTime',
          timeZone: tz,
          maxResults: '2500',
        };
    const items: GoogleEvent[] = [];
    let page: string | undefined;
    let nextSyncToken: string | null = null;
    for (let i = 0; i < 20; i++) {
      const q = new URLSearchParams(params);
      if (page) q.set('pageToken', page);
      const res = await this.gfetch(sourceId, `${base}?${q}`);
      if (res.status === 410 && incremental) {
        // token invalid: drop the calendar cache and start over
        this.db.update(schema.calendarCalendars).set({ syncToken: null, fullSyncDay: null }).where(and(eq(schema.calendarCalendars.sourceId, sourceId), eq(schema.calendarCalendars.calendarId, calendarId))).run();
        return this.syncGoogleCalendar(sourceId, calendarId, null, null);
      }
      if (res.status === 404) throw new CalendarError('the calendar does not exist or access to it was lost (404)', 502);
      if (!res.ok) throw new CalendarError(await googleApiError(res), 502);
      const body = (await res.json()) as { items?: GoogleEvent[]; nextPageToken?: string; nextSyncToken?: string };
      items.push(...(body.items ?? []));
      page = body.nextPageToken;
      nextSyncToken = body.nextSyncToken ?? null;
      if (!page) break;
    }
    const at = this.now().toISOString();
    const where = and(eq(schema.calendarEvents.sourceId, sourceId), eq(schema.calendarEvents.calendarId, calendarId));
    this.db.transaction((tx) => {
      if (!incremental) tx.delete(schema.calendarEvents).where(where).run();
      for (const e of items) {
        const mapped = mapGoogleEvent(e, tz);
        if (!mapped) {
          if (incremental) tx.delete(schema.calendarEvents).where(and(where, eq(schema.calendarEvents.eventId, e.id))).run();
          continue;
        }
        const r = this.row(sourceId, calendarId, e.id, mapped);
        tx.insert(schema.calendarEvents)
          .values(r)
          .onConflictDoUpdate({ target: [schema.calendarEvents.sourceId, schema.calendarEvents.calendarId, schema.calendarEvents.eventId], set: r })
          .run();
      }
      tx.update(schema.calendarCalendars)
        .set({ syncToken: nextSyncToken ?? (incremental ? syncToken : null), fullSyncDay: incremental ? fullSyncDay : w.day, syncedAt: at })
        .where(and(eq(schema.calendarCalendars.sourceId, sourceId), eq(schema.calendarCalendars.calendarId, calendarId)))
        .run();
    });
  }

  // ── source management ──────────────────────────────────────────────────────
  private sourceRow(id: string) {
    return this.db.select().from(schema.calendarSources).where(eq(schema.calendarSources.id, id)).get();
  }

  async addIcs(input: { name: string; url: string; color: PaletteColor }, actor: string): Promise<{ source: SourceView; sync: SyncResult }> {
    if (!this.secrets.available) throw new SecretsError('SECRETS_KEY is missing in .env (openssl rand -hex 32) – the ICS address is a secret and is stored encrypted.');
    const url = checkIcsUrl(input.url).toString();
    const id = newId('ics');
    const at = this.now().toISOString();
    this.secrets.set(icsSecret(id), url);
    this.db.transaction((tx) => {
      tx.insert(schema.calendarSources).values({ id, kind: 'ics', name: input.name, status: 'pending', createdAt: at, createdBy: actor }).run();
      tx.insert(schema.calendarCalendars).values({ sourceId: id, calendarId: 'main', name: input.name.slice(0, 40), remoteName: input.name, color: input.color, enabled: true }).run();
    });
    const sync = await this.syncSource(id);
    return { source: this.source(id)!, sync };
  }

  async update(
    id: string,
    patch: { name?: string; url?: string; calendars?: { calendarId: string; enabled?: boolean; name?: string; color?: PaletteColor }[] },
  ): Promise<SourceView> {
    const src = this.sourceRow(id);
    if (!src) throw new CalendarError('Zdroj neexistuje', 404);
    let resync = false;
    if (patch.url !== undefined) {
      if (src.kind !== 'ics') throw new CalendarError('The address can only be changed for an ICS source');
      this.secrets.set(icsSecret(id), checkIcsUrl(patch.url).toString());
      this.failures.delete(id);
      resync = true;
    }
    this.db.transaction((tx) => {
      if (patch.name !== undefined) tx.update(schema.calendarSources).set({ name: patch.name }).where(eq(schema.calendarSources.id, id)).run();
      for (const c of patch.calendars ?? []) {
        const where = and(eq(schema.calendarCalendars.sourceId, id), eq(schema.calendarCalendars.calendarId, c.calendarId));
        const cur = tx.select().from(schema.calendarCalendars).where(where).get();
        if (!cur) throw new CalendarError(`Calendar ${c.calendarId} does not exist in the source`, 404);
        const set: Partial<typeof schema.calendarCalendars.$inferInsert> = {};
        if (c.name !== undefined) set.name = c.name;
        if (c.color !== undefined) set.color = c.color;
        if (c.enabled !== undefined && c.enabled !== cur.enabled) {
          set.enabled = c.enabled;
          if (c.enabled) {
            // newly enabled Google calendar: full sync
            set.syncToken = null;
            set.fullSyncDay = null;
            resync = true;
          } else if (src.kind === 'google') tx.delete(schema.calendarEvents).where(and(eq(schema.calendarEvents.sourceId, id), eq(schema.calendarEvents.calendarId, c.calendarId))).run();
        }
        if (Object.keys(set).length) tx.update(schema.calendarCalendars).set(set).where(where).run();
      }
    });
    if (resync && src.status !== 'reauth') await this.syncSource(id);
    else this.notifyIfChanged();
    return this.source(id)!;
  }

  async remove(id: string): Promise<boolean> {
    const src = this.sourceRow(id);
    if (!src) return false;
    if (src.kind === 'google') {
      // revoke the token at Google too (best effort; an error does not block deletion)
      try {
        const refresh = this.secrets.get(googleSecret(id));
        if (refresh)
          await this.fetchFn(GOOGLE_REVOKE_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: refresh }).toString() });
      } catch {
        // ignore
      }
    }
    this.db.transaction((tx) => {
      tx.delete(schema.calendarEvents).where(eq(schema.calendarEvents.sourceId, id)).run();
      tx.delete(schema.calendarCalendars).where(eq(schema.calendarCalendars.sourceId, id)).run();
      tx.delete(schema.calendarSources).where(eq(schema.calendarSources.id, id)).run();
    });
    this.secrets.delete(icsSecret(id));
    this.secrets.delete(googleSecret(id));
    this.tokens.delete(id);
    this.failures.delete(id);
    this.notifyIfChanged();
    return true;
  }

  sources(): SourceView[] {
    return this.db
      .select()
      .from(schema.calendarSources)
      .orderBy(asc(schema.calendarSources.createdAt))
      .all()
      .map((s) => this.view(s));
  }

  source(id: string): SourceView | null {
    const s = this.sourceRow(id);
    return s ? this.view(s) : null;
  }

  private view(s: typeof schema.calendarSources.$inferSelect): SourceView {
    let hint: string | null = null;
    if (s.kind === 'ics') {
      try {
        const u = this.secrets.get(icsSecret(s.id));
        hint = u ? urlHint(u) : null;
      } catch {
        hint = null;
      }
    }
    const status = s.status as SourceStatus;
    return {
      id: s.id,
      kind: s.kind as SourceKind,
      name: s.name,
      account: s.account,
      urlHint: hint,
      status,
      statusText: STATUS_TEXT[status] ?? s.status,
      lastSyncAt: s.lastSyncAt,
      lastSuccessAt: s.lastSuccessAt,
      lastError: s.lastError,
      lastErrorAt: s.lastErrorAt,
      createdAt: s.createdAt,
      calendars: this.db
        .select()
        .from(schema.calendarCalendars)
        .where(eq(schema.calendarCalendars.sourceId, s.id))
        .orderBy(asc(schema.calendarCalendars.sortOrder), asc(schema.calendarCalendars.name))
        .all()
        .map((c) => ({
          id: `${s.id}/${c.calendarId}`,
          calendarId: c.calendarId,
          name: c.name,
          remoteName: c.remoteName,
          color: asColor(c.color),
          suggestedColor: s.kind === 'google' ? suggestPaletteColor(c.remoteColor) : asColor(c.color),
          enabled: c.enabled,
          syncedAt: c.syncedAt,
        })),
    };
  }

  // ── data for rendering ─────────────────────────────────────────────────────
  /** Enabled calendars (for the picker in the widget). */
  calendars(): (CalendarInfo & { source: string })[] {
    return this.db
      .select({ sourceId: schema.calendarCalendars.sourceId, calendarId: schema.calendarCalendars.calendarId, name: schema.calendarCalendars.name, color: schema.calendarCalendars.color, source: schema.calendarSources.name })
      .from(schema.calendarCalendars)
      .innerJoin(schema.calendarSources, eq(schema.calendarSources.id, schema.calendarCalendars.sourceId))
      .where(eq(schema.calendarCalendars.enabled, true))
      .orderBy(asc(schema.calendarSources.createdAt), asc(schema.calendarCalendars.sortOrder), asc(schema.calendarCalendars.name))
      .all()
      .map((c) => ({ id: `${c.sourceId}/${c.calendarId}`, name: c.name, color: asColor(c.color), source: c.source }));
  }

  /** Cache for rendering: events of enabled calendars in the window today to +35 days (or `days`). */
  data(days = WINDOW_DAYS): CalendarData {
    const w = this.window();
    const to = localMidnight(this.now().getTime(), this.config.tz, Math.min(days, WINDOW_DAYS + 1));
    const calendars = this.calendars().map(({ id, name, color }) => ({ id, name, color }));
    const enabled = new Set(calendars.map((c) => c.id));
    const sourceIds = [...new Set(calendars.map((c) => c.id.slice(0, c.id.indexOf('/'))))];
    const fromIso = new Date(w.from).toISOString();
    const rows = sourceIds.length
      ? this.db
          .select()
          .from(schema.calendarEvents)
          .where(
            and(
              inArray(schema.calendarEvents.sourceId, sourceIds),
              lt(schema.calendarEvents.startAt, new Date(to).toISOString()),
              // ongoing or starting today (also zero duration at midnight)
              or(gt(schema.calendarEvents.endAt, fromIso), gte(schema.calendarEvents.startAt, fromIso)),
            ),
          )
          .all()
      : [];
    const events: CalendarEvent[] = rows
      .filter((r) => enabled.has(`${r.sourceId}/${r.calendarId}`))
      .sort((a, b) => (a.startAt < b.startAt ? -1 : a.startAt > b.startAt ? 1 : Number(b.allDay) - Number(a.allDay) || a.title.localeCompare(b.title)))
      .map((r) => ({
        id: `${r.sourceId}/${r.calendarId}#${r.eventId}`,
        calendarId: `${r.sourceId}/${r.calendarId}`,
        title: r.title,
        start: r.startAt,
        end: r.endAt,
        allDay: r.allDay,
        location: r.location,
        private: r.private,
      }));
    const srcRows = sourceIds.length ? this.db.select().from(schema.calendarSources).where(inArray(schema.calendarSources.id, sourceIds)).all() : [];
    // the oldest successful sync among the sources (conservative)
    const syncedAt = srcRows.map((s) => s.lastSuccessAt).filter((x): x is string => !!x).sort()[0] ?? null;
    const nowMs = this.now().getTime();
    const stale = srcRows.some((s) => s.status === 'error' || s.status === 'reauth' || (s.lastSuccessAt !== null && nowMs - Date.parse(s.lastSuccessAt) > STALE_MS));
    const sources = this.db.select({ id: schema.calendarSources.id }).from(schema.calendarSources).all().length;
    return { calendars, events, syncedAt, stale, sources };
  }

  /**
   * Part of the frame cache key: changes only when the displayed events, calendars or the
   * "stale data" flag change (not on every sync without changes).
   */
  dataKey(): string {
    const d = this.data();
    return createHash('sha1').update(JSON.stringify([d.calendars, d.events, d.stale])).digest('hex').slice(0, 16);
  }
}
