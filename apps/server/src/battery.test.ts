/**
 * Battery and restarts (firmware 0.3.1): new telemetry fields, `reset` events, battery health
 * analysis, the device.battery_warning webhook once a day, voltage chart, CSV and permissions.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Telemetry } from '@inkhub/protocol';
import type { App } from './app.js';
import { buildTestApp } from './test/auth.js';
import { loadConfig } from './config.js';
import { openDb } from './db/index.js';
import { MIGRATIONS } from './db/migrations.js';
import { telemetryCsv, voltagePoints } from './routes/battery.js';
import { analyzeBattery, BATTERY_THRESHOLDS, classifyReset, type ResetDetail } from './services/battery.js';

const ORIGIN = 'https://inkhub.example.com';
const ADMIN = 'session=admin-session';
const USER = 'session=user-session';
const WEBHOOK = 'http://192.0.2.10:8644/webhooks/eink';
const H = 3600_000;

let clock = new Date('2026-11-09T10:00:00Z');
const advance = (s: number) => (clock = new Date(clock.getTime() + s * 1000));
const hooks: { body: string }[] = [];

const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const headers = new Headers(init?.headers);
  if (url.startsWith(WEBHOOK)) {
    hooks.push({ body: String(init?.body) });
    return new Response('{}', { status: 202 });
  }
  return new Response('not found', { status: 404 });
}) as typeof fetch;

let app: FastifyInstance;
let built: App;

beforeEach(async () => {
  clock = new Date('2026-11-09T10:00:00Z');
  hooks.length = 0;
  const config = loadConfig({ NODE_ENV: 'test', SERVICE_URL: ORIGIN, DATA_DIR: mkdtempSync(join(tmpdir(), 'inkhub-bat-')), WEBHOOK_SECRET: 'a'.repeat(64), WEBHOOK_URL: WEBHOOK });
  built = await buildTestApp({ config, db: openDb(':memory:'), fetchFn: fakeFetch, now: () => clock, logger: false });
  app = built.app;
});
afterEach(async () => app.close());

const web = (method: 'GET' | 'POST', url: string, payload?: unknown, cookie = ADMIN) =>
  app.inject({ method, url, headers: { cookie, origin: ORIGIN }, payload: payload as never });
const flush = async () => {
  await new Promise((r) => setTimeout(r, 5));
  await built.hub.webhooks.processDue();
};
const events = () => hooks.map((h) => JSON.parse(h.body) as { event: string; reason?: string; reasons?: string[]; device?: { name: string } });

async function pairDevice() {
  const body = { mac: '02:00:00:00:00:01', model: 'e1002', fw: '0.3.1', code: '123456' };
  await app.inject({ method: 'POST', url: '/api/device/v1/pair', payload: body });
  await web('POST', '/api/pairings/approve', { code: '123456', name: 'Kitchen' });
  const { token, device_id } = (await app.inject({ method: 'POST', url: '/api/device/v1/pair', payload: body })).json();
  return { deviceId: device_id as string, auth: { authorization: `Bearer ${token}` } };
}

type Tele = Record<string, unknown>;
const healthy: Tele = { usb: false, battery_mv: 3950, battery_pct: 70, battery_min_mv: 3870, reset_reason: 'deep_sleep', boot_count: 10, brownouts: 0, prev_min_mv: 3860, prev_last_mv: 3940, wake_reason: 'timer', fw: '0.3.1' };
const sync = (auth: Record<string, string>, t: Tele) => app.inject({ method: 'POST', url: '/api/device/v1/sync', headers: auth, payload: { frame_etag: null, telemetry: t } });

const brownoutReport = (boot: number, extra: Tele = {}) => ({
  reason: 'brownout',
  boot_count: boot,
  source: 'rtc',
  usb: false,
  rest_mv: 3900,
  prev_state: 'awake',
  prev_phase: 'refresh',
  prev_rest_mv: 3920,
  prev_min_mv: 3150,
  prev_last_mv: 3700,
  prev_uptime_ms: 14000,
  prev_at: Math.floor(clock.getTime() / 1000) - 60,
  prev_refresh_at: Math.floor(clock.getTime() / 1000) - 70,
  ...extra,
});

// ── pure logic ───────────────────────────────────────────────────────────────
describe('battery analysis (analyzeBattery)', () => {
  const at = new Date('2026-11-09T10:00:00Z');
  const series = (n: number, f: (i: number) => Tele, stepMs = H / 3) =>
    Array.from({ length: n }, (_, i) => ({ at: at.getTime() - (n - i) * stepMs, t: f(i) as Partial<Telemetry> }));

  it('healthy battery: fine, with an explanation', () => {
    const h = analyzeBattery(series(20, () => healthy), [], at);
    expect(h.level).toBe('ok');
    expect(h.verdict).toMatch(/^The battery looks fine/);
    expect(h.stats.sag_median_mv).toBe(90);
    expect(h.stats.load_min_mv).toBe(3860);
  });

  it('not enough data (old firmware without battery_min_mv): unknown', () => {
    const h = analyzeBattery(series(20, () => ({ usb: false, battery_mv: 3950, battery_pct: 70 })), [], at);
    expect(h.level).toBe('unknown');
    expect(h.verdict).toMatch(/firmware 0\.3\.1/);
  });

  it('large sag under load: worn out, with the voltage in the text', () => {
    const h = analyzeBattery(series(10, () => ({ ...healthy, battery_min_mv: 3500, prev_min_mv: 3480 })), [], at);
    expect(h.level).toBe('bad');
    expect(h.reasons.map((r) => r.code)).toContain('sag');
    expect(h.verdict).toMatch(/probably worn out/);
    expect(h.stats.sag_median_mv).toBe(470);
  });

  it('sag of 0.3 V: watch only', () => {
    const h = analyzeBattery(series(10, () => ({ ...healthy, battery_min_mv: 3650, prev_min_mv: 3650 })), [], at);
    expect(h.level).toBe('watch');
    expect(h.reasons[0]).toMatchObject({ code: 'sag', severity: 'watch' });
  });

  it('minimum below 3.3 V with a charged battery', () => {
    const rows = series(10, (i) => ({ ...healthy, battery_min_mv: i % 4 === 0 ? 3250 : 3860 }));
    // with an empty battery (rest below 3.7 V) a low minimum is expected and does not go into the text
    rows.push({ at: at.getTime() - 1000, t: { ...healthy, battery_mv: 3500, battery_min_mv: 3000, prev_min_mv: 3000 } as Partial<Telemetry> });
    const h = analyzeBattery(rows, [], at);
    const r = h.reasons.find((x) => x.code === 'load_min');
    expect(r).toMatchObject({ severity: 'bad' });
    expect(r!.text).toMatch(/drops to 3\.3 V even with a charged battery/);
  });

  it('the previous session counts only on a wake-up from sleep (not after a power loss)', () => {
    const rows = series(5, () => ({ ...healthy, reset_reason: 'power_on', prev_min_mv: 3000 }));
    const h = analyzeBattery(rows, [], at);
    expect(h.stats.load_min_mv).toBe(3870);
  });

  it('fast drop of the resting voltage within a day; USB interrupts the drop', () => {
    const rows = series(24, (i) => ({ ...healthy, battery_mv: 4000 - i * 18 }), H);
    const h = analyzeBattery(rows, [], at);
    expect(h.reasons.find((r) => r.code === 'fast_drop')).toMatchObject({ severity: 'bad' });
    // with charging in the middle (and the 2 h after unplugging not counted) there is no drop
    const charged = series(24, (i) => (i === 12 ? { usb: true, battery_mv: 4150 } : { ...healthy, battery_mv: i < 12 ? 4000 - i * 10 : 4000 - (i - 12) * 10 }), H);
    expect(analyzeBattery(charged, [], at).reasons.find((r) => r.code === 'fast_drop')).toBeUndefined();
  });

  it('jumping percentages', () => {
    const rows = series(6, (i) => ({ ...healthy, battery_pct: i % 2 ? 40 : 70 }));
    expect(analyzeBattery(rows, [], at).reasons.find((r) => r.code === 'pct_jump')).toMatchObject({ severity: 'watch' });
  });

  it('restarts: brownout and shutdown while working = bad, empty = watch, crash = info', () => {
    const resets: ResetDetail[] = [
      { reason: 'brownout', prev_state: 'awake', prev_last_mv: 3800 },
      { reason: 'power_on', prev_state: 'awake', prev_phase: 'refresh', prev_last_mv: 3750 },
      { reason: 'power_on', prev_state: 'asleep', prev_last_mv: 3350 },
      { reason: 'panic', prev_state: 'awake' },
      { reason: 'software', prev_state: 'awake' },
    ];
    const h = analyzeBattery([], resets, at);
    expect(h.level).toBe('bad');
    const codes = Object.fromEntries(h.reasons.map((r) => [r.code, r.severity]));
    expect(codes).toEqual({ brownout: 'bad', died_awake: 'bad', empty: 'watch', crash: 'info' });
    expect(h.reasons.find((r) => r.code === 'died_awake')!.text).toMatch(/while refreshing the display/);
    expect(h.stats).toMatchObject({ brownouts: 1, died_awake: 1, crashes: 1 });
  });

  it('old firmware: many starts without wake-up = watch', () => {
    const legacy = Array.from({ length: BATTERY_THRESHOLDS.powerOnWatch }, () => ({ reason: 'power_on', legacy: true }));
    const h = analyzeBattery([], legacy, at);
    expect(h.level).toBe('watch');
    expect(h.verdict).toMatch(/firmware < 0\.3\.1/);
  });

  it('reset classification', () => {
    expect(classifyReset({ reason: 'brownout' })).toBe('power');
    expect(classifyReset({ reason: 'brownout', prev_last_mv: 3300 })).toBe('empty');
    expect(classifyReset({ reason: 'power_on', prev_state: 'asleep' })).toBe('normal');
    expect(classifyReset({ reason: 'power_on', prev_state: 'awake' })).toBe('power');
    expect(classifyReset({ reason: 'task_wdt' })).toBe('crash');
    expect(classifyReset({ reason: 'software' })).toBe('normal');
    expect(classifyReset({ reason: 'power_on', legacy: true })).toBe('legacy');
  });

  it('chart points: average rest, load minimum on battery only', () => {
    const since = new Date(at.getTime() - 6 * H);
    const pts = voltagePoints(
      [
        { at: since.getTime() + 10, t: { ...healthy, battery_mv: 3900, battery_min_mv: 3700 } as Partial<Telemetry> },
        { at: since.getTime() + 20, t: { ...healthy, battery_mv: 3920, battery_min_mv: 3800, prev_min_mv: 3650 } as Partial<Telemetry> },
        { at: since.getTime() + 3 * H, t: { usb: true, battery_mv: 4150, battery_min_mv: 4000 } as Partial<Telemetry> },
      ],
      since,
      3 * H,
    );
    expect(pts).toEqual([
      { t: since.toISOString(), rest_mv: 3910, load_mv: 3650, usb: false },
      { t: new Date(since.getTime() + 3 * H).toISOString(), rest_mv: 4150, load_mv: null, usb: true },
    ]);
  });

  it('CSV: header, quotes, errors separated', () => {
    const csv = telemetryCsv([{ at: at.getTime(), t: { battery_mv: 3900, usb: false, errors: ['epd: "refresh" timeout', 'x'] } as Partial<Telemetry> }]);
    const [head, row] = csv.trim().split('\r\n');
    expect(head).toMatch(/^at,battery_mv,battery_min_mv,prev_min_mv,prev_last_mv,battery_pct,usb,wake_reason,reset_reason,boot_count,brownouts/);
    expect(row).toContain('2026-11-09T10:00:00.000Z,3900,,,,,false');
    expect(row).toContain('"epd: ""refresh"" timeout | x"');
  });
});

describe('protocol', () => {
  it('0.3.1 telemetry parses, unknown values do not break sync', () => {
    const t = Telemetry.parse({ ...healthy, reset: { ...brownoutReport(5), source: 'other', prev_state: '??' } });
    expect(t.battery_min_mv).toBe(3870);
    expect(t.reset).toMatchObject({ reason: 'brownout', source: 'none', prev_state: 'unknown', prev_phase: 'refresh' });
    expect(Telemetry.parse({}).reset).toBeNull();
  });
});

describe('migration 10', () => {
  it('backfills older starts from telemetry as reset (legacy)', () => {
    const db = new Database(':memory:');
    for (let i = 0; i < 9; i++) db.exec(MIGRATIONS[i]!);
    const ins = db.prepare('INSERT INTO telemetry (device_id, at, json) VALUES (?, ?, ?)');
    ins.run('d', '2026-11-01T10:00:00.000Z', JSON.stringify({ wake_reason: 'power_on', usb: false, battery_mv: 3610, fw: '0.3.0' }));
    ins.run('d', '2026-11-01T10:20:00.000Z', JSON.stringify({ wake_reason: 'timer', usb: false, battery_mv: 3600 }));
    ins.run('d', '2026-11-01T11:00:00.000Z', 'not json');
    db.exec(MIGRATIONS[9]!);
    const rows = db.prepare("SELECT device_id, at, detail FROM device_events WHERE kind = 'reset'").all() as { at: string; detail: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.at).toBe('2026-11-01T10:00:00.000Z');
    expect(JSON.parse(rows[0]!.detail)).toEqual({ reason: 'power_on', legacy: true, usb: false, rest_mv: 3610, fw: '0.3.0' });
    const cols = (db.prepare('PRAGMA table_info(devices)').all() as { name: string }[]).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(['battery_health', 'battery_warned_at', 'last_reset_boot']));
  });
});

// ── server ───────────────────────────────────────────────────────────────────
describe('telemetry and reset events', () => {
  it('new fields are stored, a reset is recorded once (the report repeats until the server accepts it)', async () => {
    const { deviceId, auth } = await pairDevice();
    const t = { ...healthy, reset_reason: 'power_on', boot_count: 7, reset: { ...brownoutReport(7), reason: 'power_on', prev_state: 'asleep', prev_last_mv: 3900 } };
    expect((await sync(auth, t)).statusCode).toBe(200);
    expect((await sync(auth, t)).statusCode).toBe(200);
    const row = built.hub.status().devices[0]!;
    expect(row.battery_mv).toBe(3950);
    const tele = JSON.parse(built.display.getDevice(deviceId)!.lastTelemetry!);
    expect(tele).toMatchObject({ battery_min_mv: 3870, reset_reason: 'power_on', boot_count: 7, brownouts: 0, prev_min_mv: 3860, prev_last_mv: 3940 });
    const resets = (await web('GET', `/api/devices/${deviceId}/battery`)).json().resets;
    expect(resets).toHaveLength(1);
    expect(resets[0]).toMatchObject({ reason: 'power_on', label: 'Power on (power loss or switch)', class: 'normal', usb: false, rest_mv: 3900, boot_count: 7, fw: '0.3.1' });
    expect(resets[0].prev_at).toMatch(/^2026-11-09T09:59/);
  });

  it('old firmware: start without wake-up as a legacy reset', async () => {
    const { deviceId, auth } = await pairDevice();
    await sync(auth, { usb: false, battery_mv: 3800, battery_pct: 60, wake_reason: 'power_on', fw: '0.3.0' });
    await sync(auth, { usb: false, battery_mv: 3800, battery_pct: 60, wake_reason: 'timer', fw: '0.3.0' });
    const resets = (await web('GET', `/api/devices/${deviceId}/battery`)).json().resets;
    expect(resets).toHaveLength(1);
    expect(resets[0]).toMatchObject({ legacy: true, class: 'legacy', label: expect.stringMatching(/firmware < 0\.3\.1/) });
  });

  it('brownout: verdict, device.battery_warning webhook at most once a day, /status', async () => {
    const { deviceId, auth } = await pairDevice();
    await sync(auth, { ...healthy, reset_reason: 'brownout', boot_count: 20, brownouts: 1, reset: brownoutReport(20) });
    await flush();
    let ev = events().filter((e) => e.event === 'device.battery_warning');
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ device: { name: 'Kitchen' }, level: 'bad', battery_mv: 3950, brownouts: 1 });
    expect(ev[0]!.reason).toMatch(/undervoltage \(brownout\).*worn out/);
    expect(built.hub.status().devices[0]!.battery_health).toMatchObject({ level: 'bad', verdict: expect.stringMatching(/brownout/) });

    // another brownout the same day: event yes, webhook no
    advance(3600);
    await sync(auth, { ...healthy, reset_reason: 'brownout', boot_count: 25, brownouts: 2, reset: brownoutReport(25) });
    await flush();
    expect(events().filter((e) => e.event === 'device.battery_warning')).toHaveLength(1);
    const b = (await web('GET', `/api/devices/${deviceId}/battery`)).json();
    expect(b.resets.map((r: { class: string }) => r.class)).toEqual(['power', 'power']);
    expect(b.health.stats.brownouts).toBe(2);

    // again after 24 h (the state is still bad)
    advance(24 * 3600);
    await sync(auth, healthy);
    await flush();
    ev = events().filter((e) => e.event === 'device.battery_warning');
    expect(ev).toHaveLength(2);
  });

  it('healthy battery: no webhook, verdict fine', async () => {
    const { deviceId, auth } = await pairDevice();
    for (let i = 0; i < 5; i++) {
      await sync(auth, healthy);
      advance(1200);
    }
    await flush();
    expect(events().filter((e) => e.event === 'device.battery_warning')).toHaveLength(0);
    const b = (await web('GET', `/api/devices/${deviceId}/battery`)).json();
    expect(b.health).toMatchObject({ level: 'ok', verdict: expect.stringMatching(/^The battery looks fine/) });
    expect(b.points.length).toBeGreaterThan(0);
    expect(b.points[0]).toMatchObject({ rest_mv: 3950, load_mv: 3860, usb: false });
    expect(b.thresholds.sagBadMv).toBe(400);
  });

  it('a button event also carries battery telemetry', async () => {
    const { deviceId, auth } = await pairDevice();
    await app.inject({
      method: 'POST',
      url: '/api/device/v1/event',
      headers: auth,
      payload: { type: 'button', key: 'KEY1', press: 'short', frame_etag: null, telemetry: { ...healthy, reset_reason: 'power_on', reset: { ...brownoutReport(3), reason: 'power_on', prev_state: 'awake', prev_phase: 'wifi' } } },
    });
    const r = (await web('GET', `/api/devices/${deviceId}/battery`)).json().resets[0];
    expect(r).toMatchObject({ class: 'power', prev_phase: 'while connecting to Wi-Fi' });
  });
});

describe('CSV and permissions', () => {
  it('telemetry CSV export (anyone signed in), 401 without sign-in, 404 for an unknown device', async () => {
    const { deviceId, auth } = await pairDevice();
    await sync(auth, healthy);
    advance(1200);
    await sync(auth, { ...healthy, battery_mv: 3940 });
    const res = await web('GET', `/api/devices/${deviceId}/telemetry.csv`, undefined, USER);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="inkhub-telemetry-.*\.csv"$/);
    const lines = res.body.replace(/^﻿/, '').trim().split('\r\n');
    expect(lines).toHaveLength(3);
    expect(lines[2]).toMatch(/^2026-11-09T10:20:00\.000Z,3940,3870,3860,3940,70,false,timer,deep_sleep,10,0/);

    expect((await web('GET', `/api/devices/${deviceId}/battery`, undefined, USER)).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `/api/devices/${deviceId}/battery` })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: `/api/devices/${deviceId}/telemetry.csv` })).statusCode).toBe(401);
    expect((await web('GET', '/api/devices/neexistuje/battery')).statusCode).toBe(404);
    expect((await web('GET', `/api/devices/${deviceId}/battery?days=500`)).statusCode).toBe(400);
  });

  it('revoked device: 404', async () => {
    const { deviceId } = await pairDevice();
    expect((await web('POST', `/api/devices/${deviceId}/revoke`, {})).statusCode).toBe(200);
    expect((await web('GET', `/api/devices/${deviceId}/battery`)).statusCode).toBe(404);
  });
});
