/**
 * F5: playlist with durations and rotation, time rules, quiet hours, battery saver,
 * button mapping, sound test, telemetry for the chart and OTA (offer, download, failures).
 */
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from './app.js';
import { buildTestApp } from './test/auth.js';
import { loadConfig } from './config.js';
import { openDb } from './db/index.js';
import { MIGRATIONS } from './db/migrations.js';
import { compareVersions, detectVersion } from './services/firmware.js';
import * as schema from './db/schema.js';
import { eq } from 'drizzle-orm';

const ORIGIN = 'https://inkhub.example.com';
const ADMIN = 'session=admin-session';
const WEBHOOK = 'http://hermes.example.com:8644/webhooks/eink';

/** Monday 9 Nov 2026 11:00 local time (UTC+1) */
let clock = new Date('2026-11-09T10:00:00Z');
const setLocal = (hhmm: string, day = 9) => (clock = new Date(`2026-11-${String(day).padStart(2, '0')}T${hhmm}:00+01:00`));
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
let db: ReturnType<typeof openDb>;

beforeEach(async () => {
  clock = new Date('2026-11-09T10:00:00Z');
  hooks.length = 0;
  const config = loadConfig({ NODE_ENV: 'test', SERVICE_URL: ORIGIN, DATA_DIR: mkdtempSync(join(tmpdir(), 'eink-f5-')), WEBHOOK_SECRET: 'a'.repeat(64), WEBHOOK_URL: WEBHOOK });
  db = openDb(':memory:');
  built = await buildTestApp({ config, db, fetchFn: fakeFetch, now: () => clock, logger: false });
  app = built.app;
});
afterEach(async () => app.close());

const web = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { cookie: ADMIN, origin: ORIGIN, ...extra }, payload: payload as never });

async function pairDevice() {
  const body = { mac: '02:00:00:00:00:01', model: 'e1002', fw: '0.1.3', code: '123456' };
  await app.inject({ method: 'POST', url: '/api/device/v1/pair', payload: body });
  await web('POST', '/api/pairings/approve', { code: '123456', name: 'eink' });
  const { token, device_id } = (await app.inject({ method: 'POST', url: '/api/device/v1/pair', payload: body })).json();
  return { deviceId: device_id as string, auth: { authorization: `Bearer ${token}` } };
}

interface Tele {
  usb?: boolean;
  battery_pct?: number;
  wake_reason?: string;
  fw?: string;
  prev_awake_ms?: number;
}
const sync = async (auth: Record<string, string>, etag: string | null, t: Tele = {}) =>
  (await app.inject({ method: 'POST', url: '/api/device/v1/sync', headers: auth, payload: { frame_etag: etag, telemetry: { usb: false, battery_pct: 80, ...t } } })).json();
const press = async (auth: Record<string, string>, key: string, p: string, etag: string | null = null) =>
  (await app.inject({ method: 'POST', url: '/api/device/v1/event', headers: auth, payload: { type: 'button', key, press: p, frame_etag: etag, telemetry: { usb: false, battery_pct: 80 } } })).json();
const shown = (id: string) => built.display.target(built.display.getDevice(id)!);
const patch = (id: string, body: unknown) => web('PATCH', `/api/devices/${id}`, body);

describe('migration 8', () => {
  it('an old playlist (array of ids) is converted and keeps its order', () => {
    const db = new Database(':memory:');
    for (let i = 0; i < 7; i++) db.exec(MIGRATIONS[i]!);
    db.prepare(`INSERT INTO devices (id,name,mac,model,token_hash,created_at,playlist) VALUES ('d','n','m','e','t','x','["b","a","c"]')`).run();
    db.prepare(`INSERT INTO devices (id,name,mac,model,token_hash,created_at) VALUES ('e','n','m2','e','t2','x')`).run();
    db.exec(MIGRATIONS[7]!);
    const rows = db.prepare('SELECT id, playlist, rotation, buttons, quiet_sleep FROM devices ORDER BY id').all() as { playlist: string; rotation: string }[];
    expect(JSON.parse(rows[0]!.playlist)).toEqual([
      { pageId: 'b', durationS: null },
      { pageId: 'a', durationS: null },
      { pageId: 'c', durationS: null },
    ]);
    expect(JSON.parse(rows[1]!.playlist)).toEqual([]);
    expect(rows[0]).toMatchObject({ rotation: 'manual', buttons: '{}', quiet_sleep: 1 });
  });
});

describe('playlist and rotation', () => {
  it('time rotation: the page switches after its duration and the device wakes up for it', async () => {
    const { deviceId, auth } = await pairDevice();
    await patch(deviceId, { playlist: [{ pageId: 'test-colors', durationS: 600 }, { pageId: 'test-text', durationS: 1800 }], rotation: 'time' });
    let s = await sync(auth, null);
    expect(shown(deviceId).title).toMatch(/farby|test 1/i);
    expect(s.next_wake_s).toBe(600);
    advance(601);
    s = await sync(auth, s.frame.etag);
    expect(s.frame.changed).toBe(true);
    expect(built.display.getDevice(deviceId)!.playlistIndex).toBe(1);
    expect(s.next_wake_s).toBe(1200); // the device interval is shorter than 1800 s
  });

  it('rotation on wake-up: only a timer wake-up advances the page, item duration = sleep', async () => {
    const { deviceId, auth } = await pairDevice();
    await patch(deviceId, { playlist: [{ pageId: 'test-colors', durationS: null }, { pageId: 'test-text', durationS: 3600 }], rotation: 'wake' });
    await sync(auth, null, { wake_reason: 'power_on' });
    expect(built.display.getDevice(deviceId)!.playlistIndex).toBe(0);
    const s = await sync(auth, null, { wake_reason: 'timer' });
    expect(built.display.getDevice(deviceId)!.playlistIndex).toBe(1);
    expect(s.next_wake_s).toBe(3600);
  });

  it('button hints from the playlist and "Publish to display" from the page list', async () => {
    const { deviceId, auth } = await pairDevice();
    await sync(auth, null);
    await patch(deviceId, { playlist: [{ pageId: 'test-colors' }, { pageId: 'test-text' }, { pageId: 'board' }] });
    const hints = () => built.display.buttonHints(built.display.getDevice(deviceId)!);
    // the board was on the display (the index stayed on it): left = previous, right = next (wrapping to the first)
    expect(hints()).toEqual({ left: expect.stringMatching(/text/i), right: expect.stringMatching(/colors/i), green: 'Refresh' });
    await press(auth, 'KEY1', 'short');
    expect(hints()).toMatchObject({ left: 'Board', right: expect.stringMatching(/text/i) });

    // unchanged draft: no new version, just show
    const before = (await web('GET', '/api/pages/test-text')).json().publishedVersion;
    const r = (await web('POST', '/api/pages/test-text/show', {})).json();
    expect(r).toMatchObject({ ok: true, published_now: false, version: before, shown_on: 1 });
    expect(built.display.getDevice(deviceId)!.playlistIndex).toBe(1);
    // changed draft: publishes a new version
    await web('PUT', '/api/pages/test-text', { name: 'Test 2: text', elements: [] });
    const r2 = (await web('POST', '/api/pages/test-text/show', {})).json();
    expect(r2).toMatchObject({ published_now: true, version: before + 1 });
  });

  it('the board footer shows the previous and next page; a playlist move = a new frame', async () => {
    const { deviceId, auth } = await pairDevice();
    await sync(auth, null);
    await patch(deviceId, { playlist: [{ pageId: 'test-colors' }, { pageId: 'test-text' }, { pageId: 'test-patterns' }] });
    const board = built.display.publishedPages().find((p) => p.id === 'board')!;
    // "Board when not empty": the board before the playlist, the buttons page through the playlist
    const target = (playlistIndex: number) => built.display.target({ ...built.display.getDevice(deviceId)!, boardFirst: true, playlistIndex });
    built.hub.board.add({ text: 'Buy milk', sender: 'test', source: 'web' });
    const first = target(0);
    expect(first.title).toBe(board.name);
    expect(first.build().data.buttons).toMatchObject({ left: expect.stringMatching(/patterns/i), right: expect.stringMatching(/text/i) });
    const second = target(1);
    expect(second.build().data.buttons).toMatchObject({ left: expect.stringMatching(/colors/i), right: expect.stringMatching(/patterns/i) });
    expect(second.cacheKey).not.toBe(first.cacheKey);
  });

  it('"Board when not empty" gives way to publishing and buttons; a new note brings it back', async () => {
    setLocal('10:00');
    const { deviceId, auth } = await pairDevice();
    await sync(auth, null);
    await patch(deviceId, { boardFirst: true, playlist: [{ pageId: 'test-colors' }, { pageId: 'test-text' }] });
    built.hub.board.add({ text: 'Buy milk', sender: 'test', source: 'web' });
    expect(shown(deviceId).kind).toBe('board');
    // publish to display: a page outside the playlist shows even when the board is not empty
    await web('POST', '/api/pages/test-patterns/show', {});
    expect(shown(deviceId)).toMatchObject({ reason: 'override', title: expect.stringMatching(/patterns/i) });
    // button: the next playlist page
    setLocal('10:05');
    await press(auth, 'KEY1', 'short');
    expect(shown(deviceId)).toMatchObject({ kind: 'page', title: expect.stringMatching(/text/i) });
    // a new note after a manual selection → the board is back right away
    setLocal('10:10');
    built.hub.board.add({ text: 'Take out the trash', sender: 'test', source: 'web' });
    expect(shown(deviceId).kind).toBe('board');
    // another press pushes it back again; after an hour without a press it returns
    setLocal('10:15');
    await press(auth, 'KEY1', 'short');
    expect(shown(deviceId).kind).toBe('page');
    setLocal('11:16');
    expect(shown(deviceId).kind).toBe('board');
  });

  it('the API still accepts the old playlist shape (array of ids)', async () => {
    const { deviceId } = await pairDevice();
    const r = await patch(deviceId, { playlist: ['test-text'] });
    expect(r.json().playlist).toEqual([{ pageId: 'test-text', durationS: null }]);
  });
});

describe('rules', () => {
  const MORNING = { id: 'morning', days: [1, 2, 3, 4, 5], from: '06:00', to: '09:00', pageId: 'test-patterns', enabled: true };

  it('Up next: quiet hours, a rule, then the playlist (time rotation)', async () => {
    const { deviceId, auth } = await pairDevice();
    setLocal('05:30');
    await sync(auth, null);
    await patch(deviceId, { rotation: 'time', playlist: [{ pageId: 'test-colors', durationS: 3600 }, { pageId: 'test-text', durationS: 3600 }], rules: [MORNING] });
    const r = await web('GET', `/api/devices/${deviceId}/upcoming?hours=6`);
    expect(r.statusCode).toBe(200);
    const items = r.json().items as { at: string; until: string | null; pageId: string | null; reason: string }[];
    const local = (iso: string) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
    // quiet hours 22–7 → a rule until 9:00 → the playlist alternating every hour (from 5:30)
    expect(items.map((i) => [local(i.at), i.reason, i.pageId])).toEqual([
      ['05:30', 'quiet', null],
      ['07:00', 'rule', 'test-patterns'],
      ['09:00', 'playlist', 'test-text'],
      ['09:30', 'playlist', 'test-colors'],
      ['10:30', 'playlist', 'test-text'],
      ['11:30', 'playlist', 'test-colors'],
    ]);
    expect(items.map((i) => i.until)).toEqual([...items.slice(1).map((i) => i.at), null]);
    expect((await web('GET', '/api/devices/none/upcoming')).statusCode).toBe(404);
  });

  it('Mon–Fri 6–9 shows the rule page, then back to the playlist; wakes up at the boundary', async () => {
    const { deviceId, auth } = await pairDevice();
    await patch(deviceId, { playlist: [{ pageId: 'test-colors' }], rules: [MORNING] });
    setLocal('05:50');
    let s = await sync(auth, null);
    expect(shown(deviceId).reason).toBe('playlist');
    // quiet hours 22–7: for the 6:00 boundary it wakes up only at the end of quiet hours
    expect(s.next_wake_s).toBe(70 * 60 + 30);
    await patch(deviceId, { quietSleep: false });
    s = await sync(auth, s.frame.etag);
    expect(s.next_wake_s).toBe(10 * 60 + 5);
    setLocal('07:00');
    s = await sync(auth, s.frame.etag);
    expect(s.frame.changed).toBe(true);
    expect(shown(deviceId)).toMatchObject({ reason: 'rule', frameOwner: 'test-patterns' });
    setLocal('09:00');
    expect(shown(deviceId).reason).toBe('playlist');
    setLocal('07:00', 14); // Saturday
    expect(shown(deviceId).reason).toBe('playlist');
  });

  it('a full-screen message wins over a rule', async () => {
    const { deviceId } = await pairDevice();
    await patch(deviceId, { rules: [MORNING] });
    setLocal('07:00');
    await web('POST', '/api/messages', { kind: 'text', title: 'Heads up', text: 'Hello', duration_min: 30 });
    expect(shown(deviceId).kind).toBe('message');
  });

  it('next page during a rule pauses it until the end of the window; "back to playlist" restores it', async () => {
    const { deviceId, auth } = await pairDevice();
    await patch(deviceId, { rules: [MORNING] });
    setLocal('07:00');
    await press(auth, 'KEY1', 'short');
    const d = built.display.getDevice(deviceId)!;
    expect(d.overrideUntil).toBe(new Date('2026-11-09T09:00:00+01:00').toISOString());
    expect(shown(deviceId).reason).toBe('playlist');
    await press(auth, 'KEY1', 'long');
    expect(shown(deviceId).reason).toBe('rule');
  });

  it('invalid rules and duplicate ids are refused', async () => {
    const { deviceId } = await pairDevice();
    expect((await patch(deviceId, { rules: [{ ...MORNING, from: '25:00' }] })).statusCode).toBe(400);
    expect((await patch(deviceId, { rules: [MORNING, MORNING] })).statusCode).toBe(400);
  });
});

describe('power', () => {
  it('quiet hours: sleeps until 7:00, does not show new content, a button does', async () => {
    const { deviceId, auth } = await pairDevice();
    setLocal('23:10');
    const first = await sync(auth, null);
    expect(first.frame.changed).toBe(true); // an empty display gets an image even at night
    expect(first.next_wake_s).toBe(7 * 3600 + 50 * 60 + 30);
    expect(built.display.getDevice(deviceId)!.nextWakeAt).toBe(new Date('2026-11-10T07:00:30+01:00').toISOString());
    // a content change at night: the device keeps the old frame
    const s = await sync(auth, '0123456789abcdef');
    expect(s.frame).toMatchObject({ changed: false, etag: '0123456789abcdef' });
    const b = await press(auth, 'KEY1', 'short', '0123456789abcdef');
    expect(b.frame.changed).toBe(true);
  });

  it('before quiet hours: a wake-up that would fall into quiet hours moves to their end', async () => {
    const { auth } = await pairDevice();
    setLocal('21:50');
    const s = await sync(auth, null);
    expect(s.next_wake_s).toBe(9 * 3600 + 10 * 60 + 30);
  });

  it('quiet hours on USB: /wait does not return the change', async () => {
    const { deviceId, auth } = await pairDevice();
    setLocal('23:10');
    await sync(auth, null, { usb: true });
    const r = await built.display.waitForChange(deviceId, '0123456789abcdef', 1);
    expect(r.ready).toBe(false);
  });

  it('battery saver: below 20 % 2× interval, below 10 % 2 h, off = no change', async () => {
    const { deviceId, auth } = await pairDevice();
    expect((await sync(auth, null, { battery_pct: 50 })).next_wake_s).toBe(1200);
    expect((await sync(auth, null, { battery_pct: 15 })).next_wake_s).toBe(2400);
    expect((await sync(auth, null, { battery_pct: 5 })).next_wake_s).toBe(7200);
    await patch(deviceId, { batterySaver: false });
    expect((await sync(auth, null, { battery_pct: 5 })).next_wake_s).toBe(1200);
  });

  it('low battery: a corner badge below 20 %, the frame changes only in 5 % steps, the switch and USB hide it', async () => {
    const { deviceId, auth } = await pairDevice();
    const etag = async (t: Tele) => (await sync(auth, null, t)).frame.etag as string;
    const full = await etag({ battery_pct: 50 });
    expect(await etag({ battery_pct: 20 })).toBe(full);
    const low19 = await etag({ battery_pct: 19 });
    expect(low19).not.toBe(full);
    // 19 and 16 = "≤ 20 %": the same frame, the panel is not redrawn needlessly
    expect(await etag({ battery_pct: 16 })).toBe(low19);
    const low14 = await etag({ battery_pct: 14 });
    expect(low14).not.toBe(low19);
    const dev = () => db.select().from(schema.devices).where(eq(schema.devices.id, deviceId)).get()!;
    expect(built.display.lowBatteryLabel(dev())).toBe('battery ≤ 15 %');
    // on USB (charging) no badge
    expect(await etag({ battery_pct: 14, usb: true })).toBe(full);
    // off in the device settings
    await patch(deviceId, { lowBatteryBadge: false });
    expect((await web('GET', '/api/devices')).json()[0].lowBatteryBadge).toBe(false);
    expect(await etag({ battery_pct: 3 })).toBe(full);
  });
});

describe('buttons', () => {
  it('defaults: green double press = Done, long press = voice note (nothing yet)', async () => {
    const { deviceId, auth } = await pairDevice();
    const map = (await web('GET', '/api/devices')).json()[0].buttons;
    expect(map.KEY0).toEqual({ short: { action: 'refresh' }, long: { action: 'voice' }, double: { action: 'ack' } });
    expect(map.KEY1.short.action).toBe('next');
    const r = await press(auth, 'KEY0', 'long');
    expect(r.frame).toBeDefined();
    expect(built.display.getDevice(deviceId)!.playlistIndex).toBe(0);
  });

  it('custom mapping: a page outside the playlist for an hour, a custom webhook', async () => {
    const { deviceId, auth } = await pairDevice();
    await patch(deviceId, {
      playlist: [{ pageId: 'test-colors' }],
      buttons: { 'KEY2.double': { action: 'page', pageId: 'test-patterns' }, 'KEY2.long': { action: 'webhook', tag: 'light' } },
    });
    await press(auth, 'KEY2', 'double');
    expect(shown(deviceId)).toMatchObject({ reason: 'override', frameOwner: 'test-patterns' });
    advance(3601);
    expect(shown(deviceId).reason).toBe('playlist');
    await press(auth, 'KEY2', 'long');
    await new Promise((r) => setTimeout(r, 5));
    await built.hub.webhooks.processDue();
    const ev = hooks.map((h) => JSON.parse(h.body)).find((p) => p.event === 'eink.button');
    expect(ev).toMatchObject({ key: 'KEY2', press: 'long', tag: 'light', device: { id: deviceId } });
  });

  it('invalid mapping: a page without an id, a voice note on a short press', async () => {
    const { deviceId } = await pairDevice();
    expect((await patch(deviceId, { buttons: { 'KEY0.short': { action: 'page' } } })).statusCode).toBe(400);
    expect((await patch(deviceId, { buttons: { 'KEY0.short': { action: 'voice' } } })).statusCode).toBe(400);
    expect((await patch(deviceId, { buttons: { 'KEY9.short': { action: 'next' } } })).statusCode).toBe(400);
  });
});

describe('sound test', () => {
  it('one-off: redraws even the same frame and plays the jingle even during quiet hours', async () => {
    const { deviceId, auth } = await pairDevice();
    const first = await sync(auth, null);
    setLocal('23:30');
    const r = await web('POST', `/api/devices/${deviceId}/test-sound`, { jingle: 'ding' });
    expect(r.json()).toMatchObject({ jingle: 'ding' });
    const s = await sync(auth, first.frame.etag);
    expect(s.force_refresh).toBe(true);
    expect(s.frame.changed).toBe(true);
    expect(s.feedback.tune?.length).toBeGreaterThan(0);
    const again = await sync(auth, first.frame.etag);
    expect(again.force_refresh).toBe(false);
    expect(again.feedback.tune).toBeUndefined();
  });

  it('no choice: the device sound, "notify" when silent; /wait returns right away', async () => {
    const { deviceId, auth } = await pairDevice();
    const first = await sync(auth, null, { usb: true });
    expect((await web('POST', `/api/devices/${deviceId}/test-sound`, {})).json().jingle).toBe('notify');
    const w = await app.inject({ url: `/api/device/v1/wait?etag=${first.frame.etag}&max_s=5`, headers: auth });
    expect(w.json()).toMatchObject({ force_refresh: true, frame: { changed: true } });
    expect(w.json().feedback.tune.length).toBeGreaterThan(0);
  });
});

describe('telemetry', () => {
  it('battery chart: averages in intervals and the average awake time', async () => {
    const { deviceId, auth } = await pairDevice();
    for (let i = 0; i < 6; i++) {
      await sync(auth, null, { battery_pct: 90 - i, prev_awake_ms: 3000 + i * 100 });
      advance(20 * 60);
    }
    const r = (await web('GET', `/api/devices/${deviceId}/telemetry?days=1`)).json();
    expect(r.samples).toBe(6);
    expect(r.points.length).toBeGreaterThan(1);
    expect(r.points[0].pct).toBeLessThanOrEqual(90);
    expect(r.avg_awake_ms).toBe(3250);
  });
});

describe('OTA', () => {
  const fakeBin = (version: string, size = 4096) => {
    const b = Buffer.alloc(size, 0x11);
    b[0] = 0xe9;
    b.write(`eink-fw/${version}`, 512, 'latin1');
    return b;
  };
  const multipart = (file: Buffer) => {
    const boundary = '----eink' + Math.random().toString(16).slice(2);
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="firmware.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      file,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    return { body, type: `multipart/form-data; boundary=${boundary}` };
  };
  const upload = (bin: Buffer, query = '') => {
    const m = multipart(bin);
    return app.inject({ method: 'POST', url: `/api/firmware${query}`, headers: { cookie: ADMIN, origin: ORIGIN, 'content-type': m.type }, payload: m.body });
  };

  it('versions: comparison and detection in the binary', () => {
    expect(compareVersions('0.2.0', '0.1.3')).toBeGreaterThan(0);
    expect(compareVersions('0.10.0', '0.9.9')).toBeGreaterThan(0);
    expect(compareVersions('0.2.0-rc1', '0.2.0')).toBeLessThan(0);
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
    expect(detectVersion(fakeBin('0.2.0'))).toBe('0.2.0');
  });

  it('upload, offer in sync, download with the device token, battery and failures', async () => {
    const { deviceId, auth } = await pairDevice();
    const bin = fakeBin('0.2.0');
    expect((await upload(Buffer.from('not firmware'.repeat(100)))).statusCode).toBe(400);
    expect((await upload(bin, '?version=0.3.0')).statusCode).toBe(400);
    const up = await upload(bin);
    expect(up.statusCode).toBe(201);
    expect(up.json()).toMatchObject({ version: '0.2.0', size: 4096, sha256: createHash('sha256').update(bin).digest('hex') });

    expect((await sync(auth, null, { fw: '0.1.3' })).ota).toBeNull(); // no target yet
    expect((await web('PUT', '/api/firmware/target', { version: '0.2.0' })).statusCode).toBe(200);
    const s = await sync(auth, null, { fw: '0.1.3' });
    expect(s.ota).toEqual({ version: '0.2.0', url: '/api/device/v1/fw/0.2.0.bin', size: 4096, sha256: up.json().sha256 });

    // download: without a token 401, with a token exactly those bytes
    expect((await app.inject({ url: s.ota.url })).statusCode).toBe(401);
    const dl = await app.inject({ url: s.ota.url, headers: auth });
    expect(dl.statusCode).toBe(200);
    expect(Buffer.compare(dl.rawPayload, bin)).toBe(0);
    expect((await app.inject({ url: '/api/device/v1/fw/9.9.9.bin', headers: auth })).statusCode).toBe(404);

    // low battery: waits; on USB yes
    expect((await sync(auth, null, { fw: '0.1.3', battery_pct: 20 })).ota).toBeNull();
    expect((await sync(auth, null, { fw: '0.1.3', battery_pct: 20, usb: true })).ota).not.toBeNull();

    // failure: nothing for an hour, after 3 failures the end, a new target selection = again
    const fail = () =>
      app.inject({ method: 'POST', url: '/api/device/v1/event', headers: auth, payload: { type: 'ota', status: 'rolled_back', version: '0.2.0', error: 'boot', frame_etag: null, telemetry: { fw: '0.1.3' } } });
    expect((await fail()).statusCode).toBe(200);
    expect((await sync(auth, null, { fw: '0.1.3' })).ota).toBeNull();
    advance(3601);
    expect((await sync(auth, null, { fw: '0.1.3' })).ota).not.toBeNull();
    await fail();
    await fail();
    advance(3601);
    expect((await sync(auth, null, { fw: '0.1.3' })).ota).toBeNull();
    const list = (await web('GET', '/api/firmware')).json();
    expect(list.devices[0].ota.state).toBe('failed');
    await web('PUT', '/api/firmware/target', { version: '0.2.0' });
    expect((await sync(auth, null, { fw: '0.1.3' })).ota).not.toBeNull();

    // success: the same version = nothing; a device with 'none' never
    expect((await sync(auth, null, { fw: '0.2.0' })).ota).toBeNull();
    await patch(deviceId, { otaTarget: 'none' });
    expect((await sync(auth, null, { fw: '0.1.3' })).ota).toBeNull();
    await new Promise((r) => setTimeout(r, 5));
    await built.hub.webhooks.processDue();
    expect(hooks.some((h) => JSON.parse(h.body).event === 'device.ota')).toBe(true);
  });

  it('web flasher: the manifest only with a merged image, admin only', async () => {
    await upload(fakeBin('0.2.0'));
    expect((await web('GET', '/api/flasher/manifest.json')).statusCode).toBe(404);
    expect((await upload(fakeBin('0.2.0', 8192), '?kind=merged')).statusCode).toBe(201);
    const m = (await web('GET', '/api/flasher/manifest.json')).json();
    expect(m.builds[0]).toEqual({ chipFamily: 'ESP32-S3', parts: [{ path: '/api/flasher/0.2.0.merged.bin', offset: 0 }] });
    const bin = await web('GET', m.builds[0].parts[0].path);
    expect(bin.rawPayload.length).toBe(8192);
    expect((await app.inject({ url: '/api/flasher/manifest.json', headers: { cookie: 'session=user-session' } })).statusCode).toBe(403);
  });
});
