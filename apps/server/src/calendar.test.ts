/**
 * F3 calendar: secrets vault, ICS (RRULE/EXDATE/RECURRENCE-ID, all-day,
 * multi-day, TZID, UTC, DST changes), Google connector with mock fetch
 * (calendarList, syncToken, 410 → full sync, revoked token) and routes (admin vs. user).
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import cookie from '@fastify/cookie';
import { eq } from 'drizzle-orm';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import { Auth, requireAdmin, requireAuth, SessionStore } from './auth/session.js';
import { seedSessions } from './test/auth.js';
import { loadConfig, type Config } from './config.js';
import { openDb, schema, type Db } from './db/index.js';
import { calendarRoutes } from './routes/calendar.js';
import { CalendarService, checkIcsUrl, googleApiError, isBlockedAddress, mapGoogleEvent, parseIcs, suggestPaletteColor, wallToUtc, type LookupFn } from './services/calendar.js';
import { decryptSecret, encryptSecret, SecretsError, SecretStore } from './services/secrets.js';

const FIX = new URL('./fixtures/calendar/', import.meta.url);
const fixture = (name: string) => readFileSync(new URL(name, FIX), 'utf8');
const TZ = 'Europe/Berlin';
const KEY = 'ab'.repeat(32);
const iso = (ms: number) => new Date(ms).toISOString();
const ORIGIN = 'https://inkhub.example.com';

describe('secrets vault', () => {
  const key = Buffer.from(KEY, 'hex');

  it('encrypts and decrypts, the ciphertext differs every time', () => {
    const a = encryptSecret(key, 'https://calendar.google.com/secret.ics', 'x');
    const b = encryptSecret(key, 'https://calendar.google.com/secret.ics', 'x');
    expect(a).toMatch(/^v1:/);
    expect(a).not.toBe(b);
    expect(a).not.toContain('secret');
    expect(decryptSecret(key, a, 'x')).toBe('https://calendar.google.com/secret.ics');
  });

  it('wrong key or another id (AAD) → error', () => {
    const v = encryptSecret(key, 'secret', 'calendar:ics:1');
    expect(() => decryptSecret(Buffer.from('cd'.repeat(32), 'hex'), v, 'calendar:ics:1')).toThrow(/SECRETS_KEY/);
    expect(() => decryptSecret(key, v, 'calendar:ics:2')).toThrow(SecretsError);
  });

  it('SecretStore without a key refuses to store, with a key stores encrypted', () => {
    const db = openDb(':memory:');
    const none = new SecretStore(db, null);
    expect(none.available).toBe(false);
    expect(() => none.set('a', 'b')).toThrow(/SECRETS_KEY/);
    const store = new SecretStore(db, KEY);
    store.set('a', 'refresh-token-123');
    expect(store.get('a')).toBe('refresh-token-123');
    const raw = db.select().from(schema.secrets).where(eq(schema.secrets.id, 'a')).get()!;
    expect(raw.value).not.toContain('refresh-token');
    // another key after a restart
    expect(() => new SecretStore(db, 'cd'.repeat(32)).get('a')).toThrow(/cannot be decrypted/);
    store.delete('a');
    expect(store.get('a')).toBeNull();
  });

  it('config: empty SECRETS_KEY = not set, bad format = error', () => {
    expect(loadConfig({ SECRETS_KEY: '' }).secretsKey).toBeNull();
    expect(() => loadConfig({ SECRETS_KEY: 'short' })).toThrow(/64 hex/);
    const c = loadConfig({ SECRETS_KEY: KEY, GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'sec', SERVICE_URL: 'https://inkhub.example.com' });
    expect(c.google).toEqual({ clientId: 'cid', clientSecret: 'sec', redirectUri: 'https://inkhub.example.com/api/connectors/google/callback' });
  });
});

describe('time zones', () => {
  it('wallToUtc around the DST changes', () => {
    expect(iso(wallToUtc(2026, 10, 24, 18, 0, 0, TZ))).toBe('2026-10-24T16:00:00.000Z');
    expect(iso(wallToUtc(2026, 10, 25, 18, 0, 0, TZ))).toBe('2026-10-25T17:00:00.000Z');
    expect(iso(wallToUtc(2027, 3, 28, 0, 0, 0, TZ))).toBe('2027-03-27T23:00:00.000Z');
    expect(iso(wallToUtc(2027, 3, 28, 8, 0, 0, TZ))).toBe('2027-03-28T06:00:00.000Z');
  });
});

describe('ICS', () => {
  const window = { timeZone: TZ, from: Date.UTC(2026, 9, 1), to: Date.UTC(2026, 11, 31) };

  it('weekly event with EXDATE and a moved occurrence, across the end of DST', () => {
    const ev = parseIcs(fixture('family.ics'), window).filter((e) => e.title.startsWith('Training'));
    expect(ev.map((e) => iso(e.start))).toEqual([
      '2026-10-06T16:00:00.000Z',
      '2026-10-13T16:00:00.000Z',
      '2026-10-20T16:00:00.000Z',
      // after 25 Oct CET: 18:00 = 17:00 UTC
      '2026-10-27T17:00:00.000Z',
      // 3 Nov skipped (EXDATE), 10 Nov moved to 11 Nov 19:00
      '2026-11-11T18:00:00.000Z',
      '2026-11-17T17:00:00.000Z',
      '2026-11-24T17:00:00.000Z',
      '2026-12-01T17:00:00.000Z',
      '2026-12-08T17:00:00.000Z',
    ]);
    const moved = ev.find((e) => e.title === 'Training (moved)')!;
    expect(iso(moved.end)).toBe('2026-11-11T19:30:00.000Z');
    expect(ev[0]!.location).toBe('City Sports Hall');
    expect(new Set(ev.map((e) => e.id)).size).toBe(ev.length);
  });

  it('all-day, multi-day, UTC, private; cancelled and out of the window are missing', () => {
    const ev = parseIcs(fixture('family.ics'), { timeZone: TZ, from: Date.UTC(2026, 10, 7, 23), to: Date.UTC(2026, 11, 14) });
    const by = (t: string) => ev.find((e) => e.title === t);
    expect(by("Dora's birthday")).toMatchObject({ allDay: true, start: Date.UTC(2026, 10, 7, 23), end: Date.UTC(2026, 10, 8, 23) });
    expect(by('Mountain holiday')).toMatchObject({ allDay: true, start: Date.UTC(2026, 10, 12, 23), end: Date.UTC(2026, 10, 15, 23) });
    expect(by('Meeting (UTC)')).toMatchObject({ allDay: false, start: Date.UTC(2026, 10, 9, 7) });
    expect(by('Doctor')).toMatchObject({ private: true, start: Date.UTC(2026, 10, 9, 15, 30) });
    expect(by('Cancelled meeting')).toBeUndefined();
    expect(by('Long ago')).toBeUndefined();
  });

  it('TZID without VTIMEZONE (IANA) across the start of DST and floating time', () => {
    const ev = parseIcs(fixture('spring.ics'), { timeZone: TZ, from: Date.UTC(2027, 2, 1), to: Date.UTC(2027, 3, 1) });
    expect(ev.filter((e) => e.title === 'Morning coffee').map((e) => iso(e.start))).toEqual([
      '2027-03-26T07:00:00.000Z',
      '2027-03-27T07:00:00.000Z',
      '2027-03-28T06:00:00.000Z',
      '2027-03-29T06:00:00.000Z',
      '2027-03-30T06:00:00.000Z',
    ]);
    expect(iso(ev.find((e) => e.title.startsWith('Lunch'))!.start)).toBe('2027-03-29T10:00:00.000Z');
  });

  it('Outlook: TZID with a Windows name via VTIMEZONE', () => {
    const ev = parseIcs(fixture('outlook.ics'), window);
    expect(ev.map((e) => iso(e.start))).toEqual([
      '2026-10-23T07:00:00.000Z',
      '2026-10-24T07:00:00.000Z',
      '2026-10-25T08:00:00.000Z',
      '2026-10-26T08:00:00.000Z',
      '2026-10-27T08:00:00.000Z',
    ]);
  });

  it('invalid ICS → a clear error', () => {
    expect(() => parseIcs('BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART:xx', window)).toThrow(/Cannot read the ICS/);
  });
});

describe('URL and colors', () => {
  it('webcal → https, only http(s), link-local and metadata forbidden, LAN allowed', () => {
    expect(checkIcsUrl('webcal://p01-caldav.icloud.com/published/2/abc').toString()).toBe('https://p01-caldav.icloud.com/published/2/abc');
    expect(checkIcsUrl('http://192.168.1.10:5232/family.ics').hostname).toBe('192.168.1.10');
    expect(() => checkIcsUrl('ftp://example.com/a.ics')).toThrow(/http/);
    expect(() => checkIcsUrl('http://169.254.169.254/latest/meta-data')).toThrow(/link-local/);
    expect(() => checkIcsUrl('http://[fe80::1]/a.ics')).toThrow(/link-local/);
    expect(() => checkIcsUrl('http://metadata.google.internal/')).toThrow(/metadata/);
    expect(isBlockedAddress('::ffff:169.254.169.254')).toBe(true);
    expect(isBlockedAddress('10.0.0.5')).toBe(false);
  });

  it('color suggestion from Google backgroundColor / colorId', () => {
    expect(suggestPaletteColor('#9fe1e7')).toBe('blue');
    expect(suggestPaletteColor('#f83a22')).toBe('red');
    expect(suggestPaletteColor('#16a765')).toBe('green');
    expect(suggestPaletteColor('#fad165')).toBe('yellow');
    expect(suggestPaletteColor('#c2c2c2')).toBe('black');
    expect(suggestPaletteColor('#cd74e6')).toBe('blue');
    expect(suggestPaletteColor('#f691b2')).toBe('red');
    expect(suggestPaletteColor('#9a9cff')).toBe('blue');
    expect(suggestPaletteColor(null, '8')).toBe('green');
  });

  it('Google event: all-day in local time, cancelled and declined are hidden', () => {
    expect(mapGoogleEvent({ id: 'a', summary: 'X', start: { date: '2026-11-14' }, end: { date: '2026-11-16' } }, TZ)).toMatchObject({ allDay: true, start: Date.UTC(2026, 10, 13, 23), end: Date.UTC(2026, 10, 15, 23) });
    expect(mapGoogleEvent({ id: 'a', status: 'cancelled' }, TZ)).toBeNull();
    expect(mapGoogleEvent({ id: 'a', start: { dateTime: '2026-11-10T10:00:00Z' }, attendees: [{ self: true, responseStatus: 'declined' }] }, TZ)).toBeNull();
    expect(mapGoogleEvent({ id: 'a', start: { dateTime: '2026-11-10T10:00:00Z' }, end: { dateTime: '2026-11-10T11:00:00Z' } }, TZ)).toMatchObject({ title: '(untitled)', private: false });
  });
});

// ── service with mock fetch ──────────────────────────────────────────────────

interface Call {
  url: URL;
  init?: RequestInit;
}

const NOW = new Date('2026-11-08T08:30:00Z');
let clock = NOW;
const calls: Call[] = [];
const net = {
  ics: new Map<string, () => Response>(),
  tokenRevoked: false,
  eventsGone: false,
  verifier: '',
  challenge: '',
  /** calendarList without the primary flag (some accounts) */
  noPrimary: false,
};
const lookup: LookupFn = async (host) => [{ address: host === 'evil.example.test' ? '169.254.169.254' : '93.184.216.34', family: 4 }];

const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  calls.push({ url, init });
  const headers = new Headers(init?.headers);
  const ics = net.ics.get(url.toString());
  if (ics) return ics();
  if (url.toString() === 'https://oauth2.googleapis.com/token') {
    const form = new URLSearchParams(String(init?.body));
    if (form.get('grant_type') === 'authorization_code') {
      net.verifier = form.get('code_verifier') ?? '';
      if (form.get('code') !== 'code-123') return Response.json({ error: 'invalid_grant' }, { status: 400 });
      return Response.json({ access_token: 'at-1', expires_in: 3599, refresh_token: 'rt-1', scope: 'https://www.googleapis.com/auth/calendar.events.readonly https://www.googleapis.com/auth/calendar.calendarlist.readonly', token_type: 'Bearer' });
    }
    if (net.tokenRevoked) return Response.json({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, { status: 400 });
    expect(form.get('refresh_token')).toBe('rt-1');
    return Response.json({ access_token: 'at-2', expires_in: 3599 });
  }
  if (url.toString() === 'https://oauth2.googleapis.com/revoke') return new Response('', { status: 200 });
  if (url.hostname === 'www.googleapis.com') {
    const auth = headers.get('authorization') ?? '';
    if (net.tokenRevoked || !auth.startsWith('Bearer at-')) return Response.json({ error: { code: 401 } }, { status: 401 });
    if (url.pathname === '/calendar/v3/users/me/calendarList') {
      const body = net.noPrimary ? fixture('google-calendarList.json').replace(/"primary":\s*true,?/g, '') : fixture('google-calendarList.json');
      return new Response(body, { headers: { 'content-type': 'application/json' } });
    }
    const m = url.pathname.match(/^\/calendar\/v3\/calendars\/([^/]+)\/events$/);
    if (m) {
      const cal = decodeURIComponent(m[1]!);
      const token = url.searchParams.get('syncToken');
      if (cal.includes('holiday')) return new Response(fixture('google-events-holidays.json'));
      if (token) {
        expect(url.searchParams.has('timeMin')).toBe(false);
        expect(url.searchParams.has('orderBy')).toBe(false);
        if (net.eventsGone) return Response.json({ error: { code: 410, message: 'Sync token is no longer valid' } }, { status: 410 });
        return new Response(fixture('google-events-incremental.json'));
      }
      expect(url.searchParams.get('singleEvents')).toBe('true');
      expect(url.searchParams.get('orderBy')).toBe('startTime');
      expect(url.searchParams.get('timeZone')).toBe(TZ);
      return new Response(fixture(net.eventsGone ? 'google-events-resync.json' : 'google-events-full.json'));
    }
  }
  return new Response('not found', { status: 404 });
}) as typeof fetch;

function config(over: Record<string, string> = {}): Config {
  return loadConfig({ NODE_ENV: 'test', SERVICE_URL: ORIGIN, SECRETS_KEY: KEY, GOOGLE_CLIENT_ID: 'cid.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'gsecret', ...over });
}

let db: Db;
let svc: CalendarService;
let updates = 0;
let reauths: string[] = [];

beforeEach(() => {
  clock = NOW;
  calls.length = 0;
  net.ics.clear();
  net.tokenRevoked = false;
  net.eventsGone = false;
  db = openDb(':memory:');
  svc = new CalendarService(db, fakeFetch, config(), () => clock, lookup);
  updates = 0;
  reauths = [];
  svc.onUpdate = () => updates++;
  svc.onReauth = (s) => reauths.push(s.id);
});

const ICS_URL = 'https://calendar.google.com/calendar/ical/family%40gmail.com/private-abc123/basic.ics';
const icsOk = () => new Response(fixture('family.ics'), { headers: { 'content-type': 'text/calendar' } });

describe('CalendarService – ICS', () => {
  it('adding ICS: encrypted address, events in the window today to +35 days, onUpdate', async () => {
    net.ics.set(ICS_URL, icsOk);
    const { source, sync } = await svc.addIcs({ name: 'Family', url: ICS_URL, color: 'red' }, 'admin@example.com');
    expect(sync).toMatchObject({ ok: true, status: 'ok' });
    expect(source).toMatchObject({ kind: 'ics', name: 'Family', status: 'ok', statusText: 'Connected', urlHint: 'https://calendar.google.com/…' });
    expect(JSON.stringify(source)).not.toContain('private-abc123');
    expect(JSON.stringify(db.select().from(schema.secrets).all())).not.toContain('private-abc123');
    expect(updates).toBe(1);

    const d = svc.data();
    expect(d.calendars).toEqual([{ id: `${source.id}/main`, name: 'Family', color: 'red' }]);
    expect(d.stale).toBe(false);
    expect(d.syncedAt).toBe(NOW.toISOString());
    const titles = d.events.map((e) => e.title);
    // today's all-day event is first, past trainings are missing, the last in the window is 8 Dec
    expect(titles[0]).toBe("Dora's birthday");
    expect(titles).toContain('Mountain holiday');
    expect(titles).not.toContain('Long ago');
    expect(d.events.filter((e) => e.title.startsWith('Training'))).toHaveLength(5);
    expect(d.events.find((e) => e.title === 'Doctor')!.private).toBe(true);
    expect(d.events.every((e) => e.calendarId === `${source.id}/main`)).toBe(true);

    // the same data on the next sync = no new frame
    const key = svc.dataKey();
    await svc.syncAll();
    expect(svc.dataKey()).toBe(key);
    expect(updates).toBe(1);
  });

  it('without SECRETS_KEY an ICS cannot be added (a clear error)', async () => {
    const plain = new CalendarService(db, fakeFetch, config({ SECRETS_KEY: '' }), () => clock, lookup);
    await expect(plain.addIcs({ name: 'X', url: ICS_URL, color: 'blue' }, 'a')).rejects.toThrow(/SECRETS_KEY/);
    expect(plain.googleConfigured).toBe(false);
  });

  it('errors: HTML instead of ICS, 5 MB limit, redirect and DNS to link-local; status and backoff', async () => {
    const url = 'https://ics.example.test/a.ics';
    net.ics.set(url, () => new Response('<html>Sign in</html>', { headers: { 'content-type': 'text/html' } }));
    const { source, sync } = await svc.addIcs({ name: 'Bad', url, color: 'blue' }, 'a');
    expect(sync.ok).toBe(false);
    expect(source).toMatchObject({ status: 'error', statusText: 'Error' });
    expect(source.lastError).toMatch(/BEGIN:VCALENDAR/);

    // backoff: the very next syncAll skips the source, after 5 min it tries again
    const n = calls.length;
    await svc.syncAll();
    expect(calls.length).toBe(n);
    clock = new Date(NOW.getTime() + 5 * 60_000 + 1000);
    net.ics.set(url, () => new Response('BEGIN:VCALENDAR\r\n' + 'X'.repeat(5 * 1024 * 1024 + 10)));
    await svc.syncAll();
    expect(svc.source(source.id)!.lastError).toMatch(/5 MB/);

    net.ics.set(url, () => new Response('', { status: 302, headers: { location: 'http://169.254.169.254/latest' } }));
    expect((await svc.syncSource(source.id)).error).toMatch(/link-local/);

    await svc.update(source.id, { url: 'https://evil.example.test/x.ics' });
    expect(svc.source(source.id)!.lastError).toMatch(/link-local/);
  });

  it('editing a calendar (name, color, disabling) and deleting it with its secret', async () => {
    net.ics.set(ICS_URL, icsOk);
    const { source } = await svc.addIcs({ name: 'Family', url: ICS_URL, color: 'red' }, 'a');
    const s = await svc.update(source.id, { name: 'Family home', calendars: [{ calendarId: 'main', name: 'Fam', color: 'green' }] });
    expect(s.name).toBe('Family home');
    expect(svc.data().calendars).toEqual([{ id: `${source.id}/main`, name: 'Fam', color: 'green' }]);
    await svc.update(source.id, { calendars: [{ calendarId: 'main', enabled: false }] });
    expect(svc.data()).toMatchObject({ calendars: [], events: [] });
    expect(await svc.remove(source.id)).toBe(true);
    expect(svc.sources()).toEqual([]);
    expect(db.select().from(schema.secrets).all()).toEqual([]);
    expect(db.select().from(schema.calendarEvents).all()).toEqual([]);
  });
});

describe('CalendarService – Google', () => {
  async function connect() {
    const url = new URL(svc.googleAuthUrl('admin@example.com'));
    const state = url.searchParams.get('state')!;
    const r = await svc.googleCallback({ code: 'code-123', state }, 'admin@example.com');
    return { url, state, ...r };
  }

  it('account without a primary calendar: the first one is enabled, the widget does not report "not connected"', async () => {
    net.noPrimary = true;
    try {
      const { sourceId } = await connect();
      const cals = svc.source(sourceId)!.calendars;
      expect(cals.filter((c) => c.enabled)).toHaveLength(1);
      expect(cals[0]!.enabled).toBe(true);
      expect(svc.data()).toMatchObject({ sources: 1 });
      expect(svc.data().calendars).toHaveLength(1);
    } finally {
      net.noPrimary = false;
    }
  });

  it('consent: PKCE S256, state, offline, consent, narrow read-only scopes', async () => {
    const { url, sourceId, account, created } = await connect();
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: 'cid.apps.googleusercontent.com',
      redirect_uri: 'https://inkhub.example.com/api/connectors/google/callback',
      response_type: 'code',
      access_type: 'offline',
      prompt: 'consent',
      code_challenge_method: 'S256',
      scope: 'https://www.googleapis.com/auth/calendar.calendarlist.readonly https://www.googleapis.com/auth/calendar.events.readonly',
    });
    expect(url.searchParams.get('code_challenge')).toBe(createHash('sha256').update(net.verifier).digest('base64url'));
    expect(account).toBe('alex@example.com');
    expect(created).toBe(true);
    // refresh token only encrypted
    expect(JSON.stringify(db.select().from(schema.secrets).all())).not.toContain('rt-1');
    const src = svc.source(sourceId)!;
    expect(src).toMatchObject({ kind: 'google', account: 'alex@example.com', status: 'ok' });
    expect(src.calendars.map((c) => [c.name, c.color, c.enabled])).toEqual([
      ['alex@example.com', 'blue', true],
      ['Family', 'red', false],
      ['Public holidays', 'green', false],
    ]);
  });

  it('state can be used only once and only by the same admin', async () => {
    const state = new URL(svc.googleAuthUrl('admin@example.com')).searchParams.get('state')!;
    await expect(svc.googleCallback({ code: 'code-123', state }, 'other@example.com')).rejects.toThrow(/another user/);
    await expect(svc.googleCallback({ code: 'code-123', state }, 'admin@example.com')).rejects.toThrow(/state/);
    const s2 = new URL(svc.googleAuthUrl('admin@example.com')).searchParams.get('state')!;
    await expect(svc.googleCallback({ error: 'access_denied', state: s2 }, 'admin@example.com')).rejects.toThrow(/denied/);
  });

  it('events: declined hidden, private marked, all-day multi-day; incremental via syncToken', async () => {
    const { sourceId } = await connect();
    let d = svc.data();
    expect(d.events.map((e) => e.title)).toEqual(['Dentist', 'Private', 'Trip']);
    expect(d.events.find((e) => e.title === 'Private')!.private).toBe(true);
    expect(d.events.find((e) => e.title === 'Trip')).toMatchObject({ allDay: true, start: '2026-11-13T23:00:00.000Z', end: '2026-11-15T23:00:00.000Z' });
    expect(d.events[0]!.calendarId).toBe(`${sourceId}/alex@example.com`);

    clock = new Date(NOW.getTime() + 5 * 60_000);
    calls.length = 0;
    await svc.syncAll();
    expect(calls.some((c) => c.url.searchParams.get('syncToken') === 'sync-1')).toBe(true);
    expect(svc.data().events.map((e) => e.title)).toEqual(['Private (changed)', 'New event', 'Trip']);

    // enable holidays → full sync of that calendar (the others incrementally)
    await svc.update(sourceId, { calendars: [{ calendarId: 'en.uk#holiday@group.v.calendar.google.com', enabled: true, name: 'Holidays' }] });
    d = svc.data();
    expect(d.events.map((e) => e.title)).toEqual(['Private (changed)', 'New event', 'Trip', 'Public holiday']);
    expect(d.calendars.map((c) => c.name)).toEqual(['alex@example.com', 'Holidays']);
    const row = db.select().from(schema.calendarCalendars).where(eq(schema.calendarCalendars.calendarId, 'alex@example.com')).get()!;
    expect(row.syncToken).toBe('sync-2');
  });

  it('410 Gone → calendar cache dropped and a full sync', async () => {
    await connect();
    net.eventsGone = true;
    clock = new Date(NOW.getTime() + 5 * 60_000);
    await svc.syncAll();
    expect(svc.data().events.map((e) => e.title)).toEqual(['After resync']);
    expect(db.select().from(schema.calendarCalendars).where(eq(schema.calendarCalendars.calendarId, 'alex@example.com')).get()!.syncToken).toBe('sync-3');
  });

  it('a new day → full sync (the window moves)', async () => {
    await connect();
    clock = new Date('2026-11-09T05:00:00Z');
    calls.length = 0;
    await svc.syncAll();
    const ev = calls.find((c) => c.url.pathname.endsWith('/events'))!;
    expect(ev.url.searchParams.get('timeMin')).toBe('2026-11-08T23:00:00.000Z');
    expect(ev.url.searchParams.has('syncToken')).toBe(false);
  });

  it('revoked token → "Needs reconnecting", onReauth, old data stays with a marker; reconnecting', async () => {
    const { sourceId } = await connect();
    const before = svc.data().events.length;
    net.tokenRevoked = true;
    clock = new Date(NOW.getTime() + 2 * 3600_000);
    await svc.syncAll();
    expect(svc.source(sourceId)).toMatchObject({ status: 'reauth', statusText: 'Needs reconnecting' });
    expect(reauths).toEqual([sourceId]);
    const d = svc.data();
    expect(d.stale).toBe(true);
    expect(d.events.length).toBe(before);
    // the next cycle does not flood Google
    calls.length = 0;
    await svc.syncAll();
    expect(calls.length).toBe(0);

    net.tokenRevoked = false;
    const again = await connect();
    expect(again).toMatchObject({ sourceId, created: false });
    expect(svc.source(sourceId)!.status).toBe('ok');
    expect(svc.data().stale).toBe(false);
  });

  it('without GOOGLE_CLIENT_ID it cannot connect', () => {
    const s = new CalendarService(db, fakeFetch, config({ GOOGLE_CLIENT_ID: '' }), () => clock, lookup);
    expect(() => s.googleAuthUrl('a')).toThrow(/GOOGLE_CLIENT_ID/);
  });
});

// ── routes ───────────────────────────────────────────────────────────────────

describe('calendar routes', () => {
  let app: FastifyInstance;
  const ADMIN = { cookie: 'session=admin-session', origin: ORIGIN };
  const USER = { cookie: 'session=user-session', origin: ORIGIN };

  beforeEach(async () => {
    app = Fastify();
    await app.register(cookie);
    app.setErrorHandler((err, _req, reply) => {
      if (err instanceof ZodError) return reply.code(400).send({ error: 'Invalid data' });
      return reply.code((err as { statusCode?: number }).statusCode ?? 500).send({ error: String(err) });
    });
    const cfg = config();
    const auth = new Auth(cfg, new SessionStore(db, () => new Date()));
    seedSessions({ auth } as never);
    calendarRoutes(app, db, svc, requireAuth(auth), requireAdmin(auth), cfg);
  });
  afterEach(async () => app.close());

  it('source management for the admin only; picker and events for everyone signed in', async () => {
    net.ics.set(ICS_URL, icsOk);
    expect((await app.inject({ method: 'GET', url: '/api/calendar/sources' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/calendar/sources', headers: USER })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/calendar/sources/ics', headers: USER, payload: { name: 'X', url: ICS_URL } })).statusCode).toBe(403);

    const created = await app.inject({ method: 'POST', url: '/api/calendar/sources/ics', headers: ADMIN, payload: { name: 'Family', url: ICS_URL, color: 'red' } });
    expect(created.statusCode).toBe(201);
    expect(created.body).not.toContain('private-abc123');
    const { source } = created.json() as { source: { id: string } };

    const list = await app.inject({ method: 'GET', url: '/api/calendar/sources', headers: ADMIN });
    expect(list.json()).toMatchObject({ secretsReady: true, googleReady: true, sources: [{ id: source.id, kind: 'ics', status: 'ok', calendars: [{ calendarId: 'main', color: 'red', enabled: true }] }] });
    expect(list.body).not.toContain('private-abc123');

    const cals = await app.inject({ method: 'GET', url: '/api/calendar/calendars', headers: USER });
    expect(cals.json()).toEqual({ calendars: [{ id: `${source.id}/main`, name: 'Family', color: 'red', source: 'Family' }] });
    const ev = await app.inject({ method: 'GET', url: '/api/calendar/events?days=2', headers: USER });
    expect((ev.json() as { events: { title: string }[] }).events.map((e) => e.title)).toEqual(["Dora's birthday", 'Meeting (UTC)', 'Doctor']);

    const patched = await app.inject({ method: 'PATCH', url: `/api/calendar/sources/${source.id}`, headers: ADMIN, payload: { calendars: [{ calendarId: 'main', color: 'blue' }] } });
    expect(patched.json()).toMatchObject({ source: { calendars: [{ color: 'blue' }] } });
    expect((await app.inject({ method: 'PATCH', url: `/api/calendar/sources/${source.id}`, headers: ADMIN, payload: { calendars: [{ calendarId: 'main', color: 'purple' }] } })).statusCode).toBe(400);

    const sync = await app.inject({ method: 'POST', url: `/api/calendar/sources/${source.id}/sync`, headers: ADMIN });
    expect(sync.json()).toMatchObject({ result: { ok: true }, source: { status: 'ok' } });
    expect((await app.inject({ method: 'POST', url: `/api/calendar/sources/${source.id}/sync`, headers: USER })).statusCode).toBe(403);

    const bad = await app.inject({ method: 'POST', url: '/api/calendar/sources/ics', headers: ADMIN, payload: { name: 'Bad', url: 'http://169.254.169.254/x' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/link-local/);

    expect((await app.inject({ method: 'DELETE', url: `/api/calendar/sources/${source.id}`, headers: USER })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: `/api/calendar/sources/${source.id}`, headers: ADMIN })).json()).toEqual({ ok: true });
    expect((await app.inject({ method: 'DELETE', url: `/api/calendar/sources/${source.id}`, headers: ADMIN })).statusCode).toBe(404);
  });

  it('Google: start redirects to consent (admin only), callback connects and returns to the web', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/connectors/google/start', headers: USER })).statusCode).toBe(403);
    const start = await app.inject({ method: 'GET', url: '/api/connectors/google/start', headers: ADMIN });
    expect(start.statusCode).toBe(302);
    const consent = new URL(start.headers.location as string);
    expect(consent.hostname).toBe('accounts.google.com');
    const state = consent.searchParams.get('state')!;

    // a regular user cannot finish someone else's callback
    expect((await app.inject({ method: 'GET', url: `/api/connectors/google/callback?code=code-123&state=${state}`, headers: USER })).statusCode).toBe(403);
    const cb = await app.inject({ method: 'GET', url: `/api/connectors/google/callback?code=code-123&state=${encodeURIComponent(state)}`, headers: ADMIN });
    expect(cb.statusCode).toBe(302);
    expect(cb.headers.location).toMatch(/^\/#calendar\/google-ok\/g_[0-9a-f]{12}$/);

    const again = await app.inject({ method: 'GET', url: `/api/connectors/google/callback?code=code-123&state=${encodeURIComponent(state)}`, headers: ADMIN });
    expect(decodeURIComponent(again.headers.location as string)).toMatch(/google-error\/Invalid or expired connection attempt/);
  });
});

describe('Google API errors', () => {
  it('403 SERVICE_DISABLED → how to enable the Google Calendar API', async () => {
    const body = {
      error: {
        code: 403,
        message: 'Google Calendar API has not been used in project 123 before or it is disabled.',
        errors: [{ reason: 'accessNotConfigured' }],
        status: 'PERMISSION_DENIED',
        details: [{ reason: 'SERVICE_DISABLED' }],
      },
    };
    expect(await googleApiError(Response.json(body, { status: 403 }))).toContain('the Google Calendar API is not enabled');
  });

  it('another error shows the Google message, a non-JSON body only the code', async () => {
    expect(await googleApiError(Response.json({ error: { message: 'Backend Error' } }, { status: 500 }))).toBe('HTTP 500 – Backend Error');
    expect(await googleApiError(new Response('nope', { status: 403 }))).toBe('HTTP 403');
  });
});
