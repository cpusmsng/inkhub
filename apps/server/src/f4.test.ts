/**
 * F4: board, messages, images, ext API (tokens from EXT_API_TOKENS, idempotency),
 * webhooks (signatures compatible with Hermes), the "Done" button and the device monitor.
 */
import { createHmac } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from './app.js';
import { buildTestApp } from './test/auth.js';
import { loadConfig } from './config.js';
import { openDb, type Db } from './db/index.js';

const ORIGIN = 'https://inkhub.example.com';
const ADMIN = 'session=admin-session';
const TOKEN_RW = 'tok-rw-0123456789abcdef';
const TOKEN_2 = 'tok-second-0123456789';
const WEBHOOK = 'http://hermes.example.com:8644/webhooks/eink';
const SECRET = 'a'.repeat(64);

interface Hook {
  url: string;
  headers: Headers;
  body: string;
}

let clock = new Date('2026-11-08T10:00:00Z');
const advance = (min: number) => (clock = new Date(clock.getTime() + min * 60_000));

const fo = { webhookFail: false };
const hooks: Hook[] = [];

const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const headers = new Headers(init?.headers);
  if (url.startsWith(WEBHOOK)) {
    hooks.push({ url, headers, body: String(init?.body) });
    return new Response('{}', { status: fo.webhookFail ? 503 : 202 });
  }
  return new Response('not found', { status: 404 });
}) as typeof fetch;

let app: FastifyInstance;
let built: App;
let db: Db;

beforeEach(async () => {
  clock = new Date('2026-11-08T10:00:00Z');
  fo.webhookFail = false;
  hooks.length = 0;
  const config = loadConfig({
    NODE_ENV: 'test',
    SERVICE_URL: ORIGIN,
    DATA_DIR: mkdtempSync(join(tmpdir(), 'eink-f4-')),
    EXT_API_TOKENS: `hermes:${TOKEN_RW}, backup:${TOKEN_2}`,
    WEBHOOK_SECRET: SECRET,
    WEBHOOK_URL: WEBHOOK,
  });
  db = openDb(':memory:');
  built = await buildTestApp({ config, db, fetchFn: fakeFetch, now: () => clock, logger: false });
  app = built.app;
});
afterEach(async () => app.close());

const ext = (method: 'GET' | 'POST', url: string, payload?: unknown, token = TOKEN_RW, extra: Record<string, string> = {}) =>
  app.inject({ method, url: `/api/ext/v1${url}`, headers: { authorization: `Bearer ${token}`, ...extra }, payload: payload as never });

const web = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: { cookie: ADMIN, origin: ORIGIN }, payload: payload as never });

async function pairDevice() {
  const body = { mac: '02:00:00:00:00:01', model: 'e1002', fw: '0.1.1', code: '123456' };
  await app.inject({ method: 'POST', url: '/api/device/v1/pair', payload: body });
  await web('POST', '/api/pairings/approve', { code: '123456', name: 'eink' });
  const { token, device_id } = (await app.inject({ method: 'POST', url: '/api/device/v1/pair', payload: body })).json();
  return { deviceId: device_id as string, auth: { authorization: `Bearer ${token}` } };
}

const sync = async (auth: Record<string, string>, etag: string | null, usb = false) =>
  (await app.inject({ method: 'POST', url: '/api/device/v1/sync', headers: auth, payload: { frame_etag: etag, telemetry: { usb, battery_pct: 80 } } })).json();

/** Waits until the webhooks are delivered (they are delivered outside the request). */
const flush = async () => {
  await new Promise((r) => setTimeout(r, 5));
  await built.hub.webhooks.processDue();
};

describe('ext API: authentication', () => {
  it('no token 401, wrong token 401, a valid token (EXT_API_TOKENS) reads and writes', async () => {
    expect((await app.inject('/api/ext/v1/status')).statusCode).toBe(401);
    expect((await ext('GET', '/status', undefined, 'wrong-token-0123456789')).statusCode).toBe(401);
    // a prefix of a valid token is not enough
    expect((await ext('GET', '/status', undefined, TOKEN_RW.slice(0, -1))).statusCode).toBe(401);
    expect((await ext('GET', '/status', undefined, TOKEN_RW)).statusCode).toBe(200);
    expect((await ext('POST', '/board', { text: 'x' }, TOKEN_2)).statusCode).toBe(201);
  });

  it('the audit log carries the token name', async () => {
    await ext('POST', '/board', { text: 'from Hermes' });
    const row = db.$client.prepare("SELECT actor FROM audit_log WHERE actor LIKE 'token:%' ORDER BY id DESC LIMIT 1").get() as { actor: string } | undefined;
    expect(row?.actor).toBe('token:hermes');
  });

  it('many invalid tokens from one IP: 429', async () => {
    for (let i = 0; i < 10; i++) expect((await ext('GET', '/status', undefined, `wrong-${i}-0123456789abc`)).statusCode).toBe(401);
    expect((await ext('GET', '/status', undefined, TOKEN_RW)).statusCode).toBe(429);
  });

  it('without EXT_API_TOKENS the ext API is disabled (503)', async () => {
    const config = loadConfig({ NODE_ENV: 'test', SERVICE_URL: ORIGIN, DATA_DIR: mkdtempSync(join(tmpdir(), 'eink-f4-')) });
    const other = await buildTestApp({ config, db: openDb(':memory:'), fetchFn: fakeFetch, now: () => clock, logger: false });
    const r = await other.app.inject({ url: '/api/ext/v1/status', headers: { authorization: `Bearer ${TOKEN_RW}` } });
    expect(r.statusCode).toBe(503);
    expect(r.json().error).toMatch(/EXT_API_TOKENS/);
    await other.app.close();
  });

  it('EXT_API_TOKENS: a bad format or a short token stops the start', () => {
    expect(() => loadConfig({ NODE_ENV: 'test', EXT_API_TOKENS: 'no-colon' })).toThrow(/EXT_API_TOKENS/);
    expect(() => loadConfig({ NODE_ENV: 'test', EXT_API_TOKENS: 'hermes:short' })).toThrow(/EXT_API_TOKENS/);
    expect(loadConfig({ NODE_ENV: 'test', EXT_API_TOKENS: `a:${TOKEN_RW},b:${TOKEN_2}` }).extTokens.map((t) => t.name)).toEqual(['a', 'b']);
  });
});

describe('board', () => {
  it('add, list, only one, mark as done, clear – and the eink.ack webhook', async () => {
    const a = await ext('POST', '/board', { text: 'Buy milk', sender: 'Alex' });
    expect(a.statusCode).toBe(201);
    expect(a.json().message).toMatchObject({ text: 'Buy milk', sender: 'Alex', shown_at: null });
    expect(a.json().display_eta.text).toBe('no paired device');
    const b = (await ext('POST', '/board', { text: 'Pick up the parcel' })).json().message;
    expect(b.sender).toBe('Hermes');
    await ext('POST', '/board', { text: 'Third' });
    expect((await ext('GET', '/board')).json().count).toBe(3);

    expect((await ext('POST', '/board/999/only')).statusCode).toBe(404);
    expect((await ext('GET', '/board')).json().count).toBe(3);

    const only = (await ext('POST', `/board/${b.id}/only`)).json();
    expect(only).toMatchObject({ archived: 2, kept: b.id });
    expect((await ext('POST', `/board/${a.json().message.id}/archive`)).statusCode).toBe(404);
    const cleared = (await ext('POST', '/board/clear')).json();
    expect(cleared.archived).toBe(1);

    await flush();
    const acks = hooks.map((h) => JSON.parse(h.body)).filter((p) => p.event === 'eink.ack');
    expect(acks).toHaveLength(2);
    expect(acks[0]).toMatchObject({ event: 'eink.ack', event_type: 'eink.ack', count: 2 });
    expect(acks[0].at).toMatch(/^2026-11-08T11:00:00\+01:00$/);
    expect(acks[0].messages[0]).toMatchObject({ sender: 'Alex', text: 'Buy milk' });
    expect((await ext('GET', '/board/history?limit=10')).json().messages).toHaveLength(3);
  });

  it('above 6 active notes the oldest are marked as done automatically', async () => {
    for (let i = 1; i <= 8; i++) await ext('POST', '/board', { text: `note ${i}` });
    const list = (await ext('GET', '/board')).json().messages.map((m: { text: string }) => m.text);
    expect(list).toEqual(['note 3', 'note 4', 'note 5', 'note 6', 'note 7', 'note 8']);
  });

  it('the display shows the board before the playlist and the note gets shown_at', async () => {
    const { deviceId, auth } = await pairDevice();
    // "Board first" is off by default since migration 11
    await app.inject({ method: 'PATCH', url: `/api/devices/${deviceId}`, headers: { cookie: ADMIN, origin: ORIGIN }, payload: { boardFirst: true } });
    const s0 = await sync(auth, null);
    await ext('POST', '/board', { text: 'Buy milk' });
    const s1 = await sync(auth, s0.frame.etag);
    expect(s1.frame.changed).toBe(true);
    expect((await ext('GET', '/status')).json().devices[0].showing).toEqual({ kind: 'board', title: 'Board' });
    expect((await ext('GET', '/board')).json().messages[0].shown_at).toBeNull();
    // the display has not confirmed the frame yet → up_to_date false (Hermes: "the change is not on the display yet")
    expect((await ext('GET', '/status')).json().devices[0]).toMatchObject({ up_to_date: false, firmware: '0.1.1' });
    await sync(auth, s1.frame.etag);
    expect((await ext('GET', '/board')).json().messages[0].shown_at).not.toBeNull();
    expect((await ext('GET', '/status')).json().devices[0].up_to_date).toBe(true);
    // an empty board: back to the playlist
    await ext('POST', '/board/clear');
    const s3 = await sync(auth, s1.frame.etag);
    expect(s3.frame.etag).toBe(s0.frame.etag);
  });
});

describe('ext API: actions without a body (Hermes plugin, Python urllib)', () => {
  // urllib adds x-www-form-urlencoded to an empty POST; Fastify would return 415
  const empty = (url: string, type: string) =>
    app.inject({ method: 'POST', url: `/api/ext/v1${url}`, headers: { authorization: `Bearer ${TOKEN_RW}`, 'content-type': type }, payload: '' });

  it('refresh, mark as done, keep only one, clear and cancel work with an empty body', async () => {
    for (const type of ['application/x-www-form-urlencoded', 'application/json']) {
      const r = await empty('/refresh', type);
      expect(r.statusCode, type).toBe(200);
      expect(r.json().display_eta).toBeTruthy();
    }
    const a = (await ext('POST', '/board', { text: 'First' })).json().message;
    const b = (await ext('POST', '/board', { text: 'Second' })).json().message;
    const c = (await ext('POST', '/board', { text: 'Third' })).json().message;
    const arch = await empty(`/board/${a.id}/archive`, 'application/x-www-form-urlencoded');
    expect(arch.statusCode).toBe(200);
    expect(arch.json()).toMatchObject({ archived: 1, messages: [{ id: a.id, text: 'First' }] });
    expect(arch.json().display_eta.text).toBeTruthy();
    const only = await empty(`/board/${b.id}/only`, 'application/x-www-form-urlencoded');
    expect(only.json()).toMatchObject({ archived: 1, kept: b.id });
    expect(only.json().display_eta).toBeTruthy();
    expect(c.id).toBeGreaterThan(b.id);
    const clear = await empty('/board/clear', 'application/x-www-form-urlencoded');
    expect(clear.json()).toMatchObject({ archived: 1 });
    expect(clear.json().display_eta).toBeTruthy();

    const shown = (await ext('POST', '/show', { text: 'Dinner', duration_min: 30 })).json().message;
    const cancel = await empty(`/messages/${shown.id}/cancel`, 'application/x-www-form-urlencoded');
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json().message.status).toBe('canceled');
    expect(cancel.json().display_eta).toBeTruthy();
  });

  it('a non-empty form → 415, bad JSON → 400', async () => {
    const form = await app.inject({ method: 'POST', url: '/api/ext/v1/board', headers: { authorization: `Bearer ${TOKEN_RW}`, 'content-type': 'application/x-www-form-urlencoded' }, payload: 'text=hello' });
    expect(form.statusCode).toBe(415);
    const bad = await app.inject({ method: 'POST', url: '/api/ext/v1/board', headers: { authorization: `Bearer ${TOKEN_RW}`, 'content-type': 'application/json' }, payload: '{not' });
    expect(bad.statusCode).toBe(400);
  });
});

describe('idempotency', () => {
  it('the same Idempotency-Key returns the same response and adds nothing', async () => {
    const h = { 'idempotency-key': 'k-1' };
    const a = await ext('POST', '/board', { text: 'once' }, TOKEN_RW, h);
    const b = await ext('POST', '/board', { text: 'once' }, TOKEN_RW, h);
    expect(b.statusCode).toBe(201);
    expect(b.headers['idempotent-replay']).toBe('true');
    expect(b.json().message.id).toBe(a.json().message.id);
    expect((await ext('GET', '/board')).json().count).toBe(1);
    // another key = a new record
    await ext('POST', '/board', { text: 'once' }, TOKEN_RW, { 'idempotency-key': 'k-2' });
    expect((await ext('GET', '/board')).json().count).toBe(2);
  });
});

describe('full-screen messages', () => {
  it('text takes over the display, the state becomes shown, after expiry the display goes back', async () => {
    const { auth } = await pairDevice();
    const s0 = await sync(auth, null);
    const r = await ext('POST', '/show', { text: 'Dinner is ready', template: 'important', duration_min: 15, beep: true });
    expect(r.statusCode).toBe(201);
    const id = r.json().message.id as string;
    expect(r.json().message.status).toBe('waiting');

    const s1 = await sync(auth, s0.frame.etag);
    expect(s1.frame.changed).toBe(true);
    expect(s1.feedback.beep).toBe('double');
    // battery: it wakes up at the end of the message, not only after 20 min
    expect(s1.next_wake_s).toBeLessThanOrEqual(15 * 60 + 5);
    await sync(auth, s1.frame.etag);
    const m = (await ext('GET', '/messages')).json().messages[0];
    expect(m).toMatchObject({ id, status: 'shown' });
    expect((await ext('GET', `/messages/${id}/preview.png`)).headers['content-type']).toBe('image/png');

    advance(16);
    const s2 = await sync(auth, s1.frame.etag);
    expect(s2.frame.etag).toBe(s0.frame.etag);
    expect((await ext('GET', '/messages')).json().messages[0].status).toBe('expired');
  });

  it('until evening = 21:00 local time; cancel brings the display back', async () => {
    const r = (await ext('POST', '/show', { text: 'Hello', until: 'evening' })).json().message;
    expect(r.ends_at).toBe('2026-11-08T20:00:00.000Z');
    const c = await ext('POST', `/messages/${r.id}/cancel`);
    expect(c.json().message.status).toBe('canceled');
    expect((await ext('GET', '/status')).json().message).toBeNull();
  });

  it('page by name, unknown 404', async () => {
    expect((await ext('POST', '/show', { page: 'Board', duration_min: 5 })).statusCode).toBe(201);
    expect((await ext('POST', '/show', { page: 'Nothing' })).statusCode).toBe(404);
  });

  it('a green double press marks the board and an until-ack message as done and sends eink.ack', async () => {
    const { auth } = await pairDevice();
    await ext('POST', '/board', { text: 'Buy milk', sender: 'Kate' });
    await ext('POST', '/show', { text: 'Call me', until: 'ack' });
    const s = await sync(auth, null);
    const e = await app.inject({ method: 'POST', url: '/api/device/v1/event', headers: auth, payload: { type: 'button', key: 'KEY0', press: 'double', frame_etag: s.frame.etag } });
    expect(e.json().feedback.beep).toBe('double');
    expect((await ext('GET', '/board')).json().count).toBe(0);
    expect((await ext('GET', '/messages')).json().messages[0].status).toBe('acked');
    await flush();
    const ack = hooks.map((h) => JSON.parse(h.body)).find((p) => p.event === 'eink.ack');
    expect(ack).toMatchObject({ count: 1, by: 'button', messages: [{ sender: 'Kate', text: 'Buy milk' }] });
  });
});

describe('images', () => {
  async function jpeg(): Promise<Buffer> {
    const c = createCanvas(640, 400);
    const x = c.getContext('2d');
    x.fillStyle = '#e33';
    x.fillRect(0, 0, 320, 400);
    x.fillStyle = '#33e';
    x.fillRect(320, 0, 320, 400);
    return c.encode('jpeg', 90);
  }

  function multipart(file: Buffer, fields: Record<string, string>) {
    const boundary = '----eink' + Math.random().toString(16).slice(2);
    const parts: Buffer[] = [];
    for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="photo.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`), file, Buffer.from(`\r\n--${boundary}--\r\n`));
    return { body: Buffer.concat(parts), type: `multipart/form-data; boundary=${boundary}` };
  }

  it('upload via the ext API: a message with an image, PNG preview, bad file 415', async () => {
    const mp = multipart(await jpeg(), { caption: 'From the trip', fit: 'contain', until: 'evening' });
    const r = await app.inject({ method: 'POST', url: '/api/ext/v1/images', headers: { authorization: `Bearer ${TOKEN_RW}`, 'content-type': mp.type }, payload: mp.body });
    expect(r.statusCode).toBe(201);
    const j = r.json();
    expect(j.id).toMatch(/^img_/);
    expect(j.message).toMatchObject({ kind: 'image', title: 'From the trip' });
    const prev = await ext('GET', `/images/${j.id}/preview.png`);
    expect(prev.statusCode).toBe(200);
    expect(prev.headers['content-type']).toBe('image/png');

    const bad = multipart(Buffer.from('not an image'), {});
    const b = await app.inject({ method: 'POST', url: '/api/ext/v1/images', headers: { authorization: `Bearer ${TOKEN_RW}`, 'content-type': bad.type }, payload: bad.body });
    expect(b.statusCode).toBe(415);
  });

  it('base64 and a URL into a private network (SSRF)', async () => {
    const b64 = (await jpeg()).toString('base64');
    expect((await ext('POST', '/images', { base64: b64, dither: 'atkinson' })).statusCode).toBe(201);
    const ssrf = await ext('POST', '/images', { url: 'https://192.168.1.1/x.jpg' });
    expect(ssrf.statusCode).toBe(400);
  });

  it('web: upload, live preview and send', async () => {
    const mp = multipart(await jpeg(), {});
    const up = await app.inject({ method: 'POST', url: '/api/images', headers: { cookie: ADMIN, origin: ORIGIN, 'content-type': mp.type }, payload: mp.body });
    expect(up.statusCode).toBe(201);
    const { id } = up.json();
    const prev = await web('POST', '/api/messages/preview.png', { kind: 'image', imageId: id, fit: 'cover', dither: 'bayer8' });
    expect(prev.statusCode).toBe(200);
    const sent = await web('POST', '/api/messages', { kind: 'image', imageId: id, duration_min: 30 });
    expect(sent.statusCode).toBe(201);
    expect(sent.json().message.author).toBe('Admin');
  });
});

describe('steps, refresh, Push', () => {
  it('steps in the original Hermes format, skips empty names, max 6', async () => {
    const r = await ext('POST', '/steps', { people: [{ name: 'Alex', steps: 7421.6, goal: 13600 }, { name: '', steps: 1 }, { name: 'Dora', steps: '3200' }] });
    expect(r.json()).toMatchObject({ stored: 2, people: [{ name: 'Alex', steps: 7421, goal: 13600 }, { name: 'Dora', steps: 3200, goal: 10000 }] });
    expect((await ext('GET', '/steps')).json().people).toHaveLength(2);
  });

  it('anyone missing from a new record keeps their last value from today and their own time; gone the next day', async () => {
    await ext('POST', '/steps', { people: [{ name: 'Alex', steps: 1000, goal: 13600 }, { name: 'Anna', steps: 500 }] });
    const first = clock.toISOString();
    advance(30);
    // Garmin blocked the kids leaderboard → only Alex came
    const r = (await ext('POST', '/steps', { people: [{ name: 'Alex', steps: 2000, goal: 13600 }] })).json();
    expect(r.people).toEqual([
      { name: 'Alex', steps: 2000, goal: 13600, updatedAt: clock.toISOString() },
      { name: 'Anna', steps: 500, goal: 10000, updatedAt: first },
    ]);
    // the next day: yesterday's value is not kept
    advance(24 * 60);
    expect((await ext('POST', '/steps', { people: [{ name: 'Alex', steps: 10 }] })).json().people.map((p: { name: string }) => p.name)).toEqual(['Alex']);
  });

  it('refresh: the device gets force_refresh + clearing once', async () => {
    const { auth } = await pairDevice();
    const s0 = await sync(auth, null);
    await ext('POST', '/refresh');
    const s1 = await sync(auth, s0.frame.etag);
    expect(s1.force_refresh).toBe(true);
    expect(s1.panel.clean).toBe(true);
    const s2 = await sync(auth, s0.frame.etag);
    expect(s2.force_refresh).toBe(false);
  });

  it('push stores JSON under a key', async () => {
    expect((await ext('POST', '/push/temperature', { t: 21.5 })).json()).toEqual({ stored: true, key: 'temperature' });
    expect((await ext('POST', '/push/b%C3%A4d key', {})).statusCode).toBe(400);
  });
});

describe('webhooks and monitor', () => {
  it('signatures: X-Eink-Signature and Hermes V2 (timestamp.body)', async () => {
    await ext('POST', '/board', { text: 'x' });
    await ext('POST', '/board/clear');
    await flush();
    const h = hooks[0]!;
    const ts = h.headers.get('x-webhook-timestamp')!;
    expect(h.headers.get('x-eink-event')).toBe('eink.ack');
    expect(h.headers.get('x-eink-signature')).toBe(`sha256=${createHmac('sha256', SECRET).update(h.body).digest('hex')}`);
    expect(h.headers.get('x-webhook-signature-v2')).toBe(createHmac('sha256', SECRET).update(`${ts}.${h.body}`).digest('hex'));
  });

  it('a failed delivery is retried after 1 min', async () => {
    fo.webhookFail = true;
    await ext('POST', '/board', { text: 'x' });
    await ext('POST', '/board/clear');
    await flush();
    expect(hooks).toHaveLength(1);
    fo.webhookFail = false;
    await built.hub.webhooks.processDue();
    expect(hooks).toHaveLength(1);
    advance(2);
    await built.hub.webhooks.processDue();
    expect(hooks).toHaveLength(2);
    expect(built.hub.webhooks.recent(5)[0]).toMatchObject({ attempts: 2, failedAt: null });
    expect(built.hub.webhooks.recent(5)[0]!.deliveredAt).not.toBeNull();
  });

  it('offline after wake-up + 10 min, online on the next contact, low battery once', async () => {
    const { auth } = await pairDevice();
    const s = await sync(auth, null);
    advance(20 + 11);
    built.monitor.check();
    await flush();
    expect(hooks.map((h) => JSON.parse(h.body).event)).toEqual(['device.offline']);
    await app.inject({ method: 'POST', url: '/api/device/v1/sync', headers: auth, payload: { frame_etag: s.frame.etag, telemetry: { usb: false, battery_pct: 15, battery_mv: 3500 } } });
    await app.inject({ method: 'POST', url: '/api/device/v1/sync', headers: auth, payload: { frame_etag: s.frame.etag, telemetry: { usb: false, battery_pct: 14 } } });
    await flush();
    expect(hooks.map((h) => JSON.parse(h.body).event)).toEqual(['device.offline', 'device.online', 'device.battery_low']);
  });

  it('webhook settings: admin only, URL change', async () => {
    const s = await web('GET', '/api/settings');
    expect(s.json()).toMatchObject({ webhookUrl: WEBHOOK, webhookSigned: true });
    const u = await web('PUT', '/api/settings', { webhookUrl: 'http://hermes.example.com:8644/webhooks/eink2' });
    expect(u.json().webhookUrl).toBe('http://hermes.example.com:8644/webhooks/eink2');
  });
});

describe('sound for new information', () => {
  const patch = (id: string, body: unknown) => app.inject({ method: 'PATCH', url: `/api/devices/${id}`, headers: { cookie: ADMIN, origin: ORIGIN }, payload: body as never });

  it('a new note plays the device jingle once, then silence', async () => {
    const { deviceId, auth } = await pairDevice();
    expect((await patch(deviceId, { soundNew: 'chime', boardFirst: true })).json().soundNew).toBe('chime');
    const s0 = await sync(auth, null);
    expect(s0.feedback.tune).toBeUndefined();
    await ext('POST', '/board', { text: 'Buy milk' });
    const s1 = await sync(auth, s0.frame.etag);
    expect(s1.feedback.tune).toEqual([[1047, 140], [1319, 140], [1568, 140], [2093, 320]]);
    const s2 = await sync(auth, s1.frame.etag);
    expect(s2.feedback.tune).toBeUndefined();
  });

  it('the sound on a note/message wins, none = silence', async () => {
    const { deviceId, auth } = await pairDevice();
    await patch(deviceId, { soundNew: 'chime' });
    const s0 = await sync(auth, null);
    await ext('POST', '/board', { text: 'Quiet', sound: 'none' });
    const s1 = await sync(auth, s0.frame.etag);
    expect(s1.frame.changed).toBe(true);
    expect(s1.feedback.tune).toBeUndefined();
    await ext('POST', '/show', { text: 'Fanfare!', sound: 'fanfare' });
    const s2 = await sync(auth, s1.frame.etag);
    expect(s2.feedback.tune?.[0]).toEqual([1568, 120]);
  });

  it('silent during quiet hours; a bad jingle 400', async () => {
    const { deviceId, auth } = await pairDevice();
    await patch(deviceId, { soundNew: 'ding', quietStart: '10:30', quietEnd: '12:00' });
    const s0 = await sync(auth, null);
    await ext('POST', '/board', { text: 'x' });
    // 10:00Z = 11:00 in Berlin → quiet hours
    expect((await sync(auth, s0.frame.etag)).feedback.tune).toBeUndefined();
    expect((await patch(deviceId, { soundNew: 'trombon' })).statusCode).toBe(400);
    expect((await ext('POST', '/board', { text: 'x', sound: 'trombon' })).statusCode).toBe(400);
  });
});
