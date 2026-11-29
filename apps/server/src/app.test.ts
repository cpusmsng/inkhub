import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { decodeEif } from '@inkhub/render-core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildTestApp } from './test/auth.js';
import { loadConfig } from './config.js';
import { openDb } from './db/index.js';

const ORIGIN = 'https://inkhub.example.com';
const ADMIN = 'session=admin-session';
const USER = 'session=user-session';

let app: FastifyInstance;

beforeEach(async () => {
  const config = loadConfig({ NODE_ENV: 'test', SERVICE_URL: ORIGIN, DATA_DIR: mkdtempSync(join(tmpdir(), 'eink-test-')) });
  ({ app } = await buildTestApp({ config, db: openDb(':memory:'), logger: false }));
});
afterEach(async () => app.close());

describe('public and login', () => {
  it('health is public and has no sensitive data', async () => {
    const r = await app.inject('/api/health');
    expect(r.statusCode).toBe(200);
    expect(Object.keys(r.json()).sort()).toEqual(['commit', 'status', 'version']);
  });

  it('API without a session returns 401, with a session 200', async () => {
    expect((await app.inject('/api/pages')).statusCode).toBe(401);
    const r = await app.inject({ url: '/api/pages', headers: { cookie: USER } });
    expect(r.statusCode).toBe(200);
    // 3 test pages + the system Board (Steps are no longer a default)
    expect(r.json().length).toBe(4);
  });

  it('admin actions only for an admin', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/pairings/approve', headers: { cookie: USER, origin: ORIGIN }, payload: { code: '123456' } });
    expect(r.statusCode).toBe(403);
  });

  it('CSRF: a POST with a cookie from a foreign subdomain is refused', async () => {
    const page = (await app.inject({ url: '/api/pages/test-colors', headers: { cookie: USER } })).json().draft;
    const evil = await app.inject({ method: 'PUT', url: '/api/pages/test-colors', headers: { cookie: USER, origin: 'https://printer.example.com' }, payload: page });
    expect(evil.statusCode).toBe(403);
    const noOrigin = await app.inject({ method: 'PUT', url: '/api/pages/test-colors', headers: { cookie: USER }, payload: page });
    expect(noOrigin.statusCode).toBe(403);
    const ok = await app.inject({ method: 'PUT', url: '/api/pages/test-colors', headers: { cookie: USER, origin: ORIGIN }, payload: page });
    expect(ok.statusCode).toBe(200);
  });
});

async function pairDevice(mac = '02:00:00:00:00:01', code = '482913') {
  const body = { mac, model: 'e1002', fw: '0.1.0', code };
  const first = await app.inject({ method: 'POST', url: '/api/device/v1/pair', payload: body });
  expect(first.statusCode).toBe(202);
  expect(first.json()).toEqual({ status: 'pending', retry_s: 3 });
  expect((await app.inject({ method: 'POST', url: '/api/device/v1/pair', payload: body })).statusCode).toBe(202);

  const approve = await app.inject({ method: 'POST', url: '/api/pairings/approve', headers: { cookie: ADMIN, origin: ORIGIN }, payload: { code, name: 'Kitchen' } });
  expect(approve.statusCode).toBe(200);
  expect(approve.json().mac).toBe(mac.toLowerCase());

  const paired = await app.inject({ method: 'POST', url: '/api/device/v1/pair', payload: body });
  expect(paired.statusCode).toBe(200);
  const { token, device_id } = paired.json();
  expect(token).toMatch(/^[A-Za-z0-9_-]{40,}$/);
  // the tests run with the real time: quiet hours (22–7) would hold frame changes in the evening
  await app.inject({ method: 'PATCH', url: `/api/devices/${device_id}`, headers: { cookie: ADMIN, origin: ORIGIN }, payload: { quietSleep: false } });
  return { token: token as string, deviceId: device_id as string, auth: { authorization: `Bearer ${token}` } };
}

describe('device API', () => {
  it('pairing: a wrong code gives 404, the right one issues the token once', async () => {
    const bad = await app.inject({ method: 'POST', url: '/api/pairings/approve', headers: { cookie: ADMIN, origin: ORIGIN }, payload: { code: '000000' } });
    expect(bad.statusCode).toBe(404);
    const { deviceId } = await pairDevice();
    const list = (await app.inject({ url: '/api/devices', headers: { cookie: USER } })).json();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: deviceId, name: 'Kitchen', mac: '02:00:00:00:00:01' });
    expect(JSON.stringify(list)).not.toContain('token');
  });

  it('sync without a token 401, with a token returns a frame; a second sync without a change changes nothing', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/device/v1/sync', payload: { frame_etag: null } })).statusCode).toBe(401);
    const { auth, deviceId } = await pairDevice();
    // the test runs with the real time: quiet hours (22–7) would extend the sleep until morning
    await app.inject({ method: 'PATCH', url: `/api/devices/${deviceId}`, headers: { cookie: ADMIN, origin: ORIGIN }, payload: { quietSleep: false } });

    const s1 = await app.inject({ method: 'POST', url: '/api/device/v1/sync', headers: auth, payload: { frame_etag: null, telemetry: { battery_mv: 4128, usb: false, wake_reason: 'power_on' } } });
    expect(s1.statusCode).toBe(200);
    const r1 = s1.json();
    expect(r1.frame.changed).toBe(true);
    expect(r1.mode).toBe('sleep');
    expect(r1.next_wake_s).toBe(1200);
    expect(r1.min_refresh_s).toBe(180);

    const f = await app.inject({ url: r1.frame.url, headers: auth });
    expect(f.statusCode).toBe(200);
    expect(f.headers.etag).toBe(`"${r1.frame.etag}"`);
    const { header } = decodeEif(new Uint8Array(f.rawPayload));
    expect(header).toMatchObject({ width: 800, height: 480, etag: r1.frame.etag });
    expect((await app.inject({ url: r1.frame.url, headers: { ...auth, 'if-none-match': `"${r1.frame.etag}"` } })).statusCode).toBe(304);

    const s2 = await app.inject({ method: 'POST', url: '/api/device/v1/sync', headers: auth, payload: { frame_etag: r1.frame.etag } });
    expect(s2.json().frame).toEqual({ ...r1.frame, changed: false });
  });

  it('USB in auto mode = stay; battery = sleep', async () => {
    const { auth, deviceId } = await pairDevice();
    const s = await app.inject({ method: 'POST', url: '/api/device/v1/sync', headers: auth, payload: { frame_etag: null, telemetry: { usb: true } } });
    expect(s.json().mode).toBe('stay');
    await app.inject({ method: 'PATCH', url: `/api/devices/${deviceId}`, headers: { cookie: ADMIN, origin: ORIGIN }, payload: { powerMode: 'battery' } });
    const s2 = await app.inject({ method: 'POST', url: '/api/device/v1/sync', headers: auth, payload: { frame_etag: null, telemetry: { usb: true } } });
    expect(s2.json().mode).toBe('sleep');
  });

  it('the green button refreshes: the same frame, but force_refresh', async () => {
    const { auth } = await pairDevice();
    const s = (await app.inject({ method: 'POST', url: '/api/device/v1/sync', headers: auth, payload: { frame_etag: null } })).json();
    expect(s.force_refresh).toBe(false);
    const r = (await app.inject({ method: 'POST', url: '/api/device/v1/event', headers: auth, payload: { type: 'button', key: 'KEY0', press: 'short', frame_etag: s.frame.etag } })).json();
    expect(r.frame.etag).toBe(s.frame.etag);
    expect(r.frame.changed).toBe(true);
    expect(r.force_refresh).toBe(true);
    // clearing only on refresh, not on a normal sync
    expect(s.panel).toEqual({ init: 'seeed', clean: false });
    expect(r.panel).toEqual({ init: 'seeed', clean: true });
  });

  it('the middle and left buttons switch pages forward and back', async () => {
    const { auth } = await pairDevice();
    const e0 = (await app.inject({ method: 'POST', url: '/api/device/v1/sync', headers: auth, payload: { frame_etag: null } })).json().frame.etag;
    const next = await app.inject({ method: 'POST', url: '/api/device/v1/event', headers: auth, payload: { type: 'button', key: 'KEY1', press: 'short', frame_etag: e0 } });
    const r = next.json();
    expect(r.frame.changed).toBe(true);
    expect(r.frame.etag).not.toBe(e0);
    expect(r.feedback).toEqual({ beep: 'short', led: true });
    const back = await app.inject({ method: 'POST', url: '/api/device/v1/event', headers: auth, payload: { type: 'button', key: 'KEY2', press: 'short', frame_etag: r.frame.etag } });
    expect(back.json().frame.etag).toBe(e0);
    const wrap = await app.inject({ method: 'POST', url: '/api/device/v1/event', headers: auth, payload: { type: 'button', key: 'KEY2', press: 'short', frame_etag: e0 } });
    expect(wrap.json().frame.changed).toBe(true); // from the first to the last
  });

  it('a revoked token stops working', async () => {
    const { auth, deviceId } = await pairDevice();
    await app.inject({ method: 'POST', url: `/api/devices/${deviceId}/revoke`, headers: { cookie: ADMIN, origin: ORIGIN } });
    expect((await app.inject({ method: 'POST', url: '/api/device/v1/sync', headers: auth, payload: { frame_etag: null } })).statusCode).toBe(401);
  });

  it('wait: a manual selection right away, an automatic change is held for min_refresh_s, publishing goes right away', async () => {
    const { auth, deviceId } = await pairDevice();
    const e0 = (await app.inject({ method: 'POST', url: '/api/device/v1/sync', headers: auth, payload: { frame_etag: null, telemetry: { usb: true } } })).json().frame.etag;
    // the device has just shown e0 (it confirms it)
    await app.inject({ method: 'POST', url: '/api/device/v1/sync', headers: auth, payload: { frame_etag: e0, telemetry: { usb: true } } });
    // a manual selection from the web after showing: right away, without waiting for min_refresh 180 s
    await app.inject({ method: 'POST', url: `/api/devices/${deviceId}/show`, headers: { cookie: USER, origin: ORIGIN }, payload: { pageId: 'test-text' } });
    const now = await app.inject({ url: `/api/device/v1/wait?etag=${e0}&max_s=1`, headers: auth });
    expect(now.json().frame.changed).toBe(true);
    const e1 = now.json().frame.etag;
    await app.inject({ method: 'POST', url: '/api/device/v1/sync', headers: auth, payload: { frame_etag: e1, telemetry: { usb: true } } });
    // an automatic change (a new version of the shown page) right after a redraw has to wait
    const draft = (await app.inject({ url: '/api/pages/test-text', headers: { cookie: USER } })).json().draft;
    draft.background = 'yellow';
    await app.inject({ method: 'PUT', url: '/api/pages/test-text', headers: { cookie: USER, origin: ORIGIN }, payload: draft });
    await app.inject({ method: 'POST', url: '/api/pages/test-text/publish', headers: { cookie: USER, origin: ORIGIN }, payload: { show: false } });
    const held = await app.inject({ url: `/api/device/v1/wait?etag=${e1}&max_s=1`, headers: auth });
    expect(held.json().frame).toMatchObject({ etag: e1, changed: false });

    await app.inject({ method: 'PATCH', url: `/api/devices/${deviceId}`, headers: { cookie: ADMIN, origin: ORIGIN }, payload: { minRefreshS: 0 } });
    await app.inject({ method: 'POST', url: `/api/devices/${deviceId}/show`, headers: { cookie: USER, origin: ORIGIN }, payload: { pageId: 'test-colors' } });
    // waits on e0 (test-colors); a page content change must be delivered without waiting for the timeout
    const started = Date.now();
    const waiting = app.inject({ url: `/api/device/v1/wait?etag=${e0}&max_s=20`, headers: auth });
    await new Promise((r) => setTimeout(r, 100));
    const page = (await app.inject({ url: '/api/pages/test-colors', headers: { cookie: USER } })).json().draft;
    page.background = 'yellow';
    await app.inject({ method: 'PUT', url: '/api/pages/test-colors', headers: { cookie: USER, origin: ORIGIN }, payload: page });
    await app.inject({ method: 'POST', url: '/api/pages/test-colors/publish', headers: { cookie: USER, origin: ORIGIN } });
    const res = (await waiting).json();
    expect(res.frame.changed).toBe(true);
    expect(res.frame.etag).not.toBe(e0);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('the preview renders a draft without saving', async () => {
    const page = (await app.inject({ url: '/api/pages/test-text', headers: { cookie: USER } })).json().draft;
    const r = await app.inject({ method: 'POST', url: '/api/render/preview.png?palette=ideal', headers: { cookie: USER, origin: ORIGIN }, payload: page });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toBe('image/png');
    expect(r.headers['x-frame-etag']).toMatch(/^[0-9a-f]{16}$/);
  });

  it('an invalid body returns 400, not 500', async () => {
    const { auth } = await pairDevice();
    const r = await app.inject({ method: 'POST', url: '/api/device/v1/event', headers: auth, payload: { type: 'button', key: 'KEY9', press: 'short', frame_etag: null } });
    expect(r.statusCode).toBe(400);
  });
});
