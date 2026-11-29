/**
 * F6: My widgets (save, rename, delete, preview), the page template gallery,
 * clock and album in the cache key, data components (chart) bound to a Push source.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { Page } from '@inkhub/protocol';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from './app.js';
import { buildTestApp } from './test/auth.js';
import { loadConfig } from './config.js';
import { openDb } from './db/index.js';
import { loadPageTemplates } from './services/page-templates.js';

const ORIGIN = 'https://inkhub.example.com';
// AUTH_MODE=proxy: users from the forward-auth header, so ownership of widgets is per person
const ADMIN = 'alex';
const EVE = 'eve';
const PETER = 'peter';

let clock = new Date('2026-11-08T10:00:20Z');
const advance = (min: number) => (clock = new Date(clock.getTime() + min * 60_000));

const fakeFetch = (async () => {
  // no live calls (Open-Meteo, MeteoAlarm…)
  return new Response('not found', { status: 404 });
}) as typeof fetch;

let app: FastifyInstance;
let built: App;

beforeEach(async () => {
  clock = new Date('2026-11-08T10:00:20Z');
  const config = loadConfig({ NODE_ENV: 'test', SERVICE_URL: ORIGIN, AUTH_MODE: 'proxy', AUTH_PROXY_ADMINS: ADMIN, DATA_DIR: mkdtempSync(join(tmpdir(), 'eink-f6-')) });
  built = await buildTestApp({ config, db: openDb(':memory:'), fetchFn: fakeFetch, now: () => clock, logger: false });
  app = built.app;
});
afterEach(async () => app.close());

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const web = (method: Method, url: string, payload?: unknown, user = ADMIN) =>
  app.inject({ method, url, headers: { 'remote-user': user, origin: ORIGIN }, payload: payload as never });

const pngSize = (buf: Buffer) => [buf.readUInt32BE(16), buf.readUInt32BE(20)];

const WIDGET = {
  name: 'Temperature with a frame',
  w: 200,
  h: 80,
  elements: [
    { id: 'r', type: 'rect', x: 0, y: 0, w: 200, h: 80, groupId: 'g1', style: { stroke: 'black', strokeWidth: 2 } },
    { id: 't', type: 'text', x: 8, y: 8, w: 184, h: 64, groupId: 'g1', props: { text: '{{ weather.temperature }} °C', size: 40 } },
  ],
  sources: { weather: { type: 'weather', location: { lat: 51.5074, lon: -0.1278, name: 'London' } } },
};

describe('My widgets', () => {
  it('save, list, preview cropped to the widget size', async () => {
    const r = await web('POST', '/api/widgets', WIDGET, EVE);
    expect(r.statusCode).toBe(201);
    const w = r.json();
    expect(w.id).toMatch(/^w_[a-f0-9]{12}$/);
    expect(w.createdBy).toBe('eve');
    expect(w.elements).toHaveLength(2);
    expect(Object.keys(w.sources)).toEqual(['weather']);

    const list = (await web('GET', '/api/widgets', undefined, PETER)).json();
    expect(list.map((x: { name: string }) => x.name)).toEqual(['Temperature with a frame']);

    const png = await web('GET', `/api/widgets/${w.id}/preview.png?palette=ideal`, undefined, PETER);
    expect(png.statusCode).toBe(200);
    expect(png.headers['content-type']).toBe('image/png');
    expect(pngSize(png.rawPayload)).toEqual([200, 80]);
  });

  it('the author or an admin may rename and delete, another user 403', async () => {
    const w = (await web('POST', '/api/widgets', WIDGET, EVE)).json();
    expect((await web('PATCH', `/api/widgets/${w.id}`, { name: 'Not mine' }, PETER)).statusCode).toBe(403);
    expect((await web('DELETE', `/api/widgets/${w.id}`, undefined, PETER)).statusCode).toBe(403);
    const ren = await web('PATCH', `/api/widgets/${w.id}`, { name: 'Temperature' }, EVE);
    expect(ren.statusCode).toBe(200);
    expect(ren.json().name).toBe('Temperature');
    expect((await web('PATCH', `/api/widgets/${w.id}`, { name: 'From the admin' }, ADMIN)).json().name).toBe('From the admin');
    expect((await web('DELETE', `/api/widgets/${w.id}`, undefined, ADMIN)).statusCode).toBe(200);
    expect((await web('GET', '/api/widgets')).json()).toEqual([]);
    expect((await web('DELETE', `/api/widgets/${w.id}`)).statusCode).toBe(404);
  });

  it('invalid elements 400, without login 401', async () => {
    expect((await web('POST', '/api/widgets', { ...WIDGET, elements: [] })).statusCode).toBe(400);
    expect((await web('POST', '/api/widgets', { ...WIDGET, elements: [{ id: 'x', type: 'nieco' }] })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/widgets' })).statusCode).toBe(401);
  });
});

describe('page template gallery', () => {
  it('all templates are valid pages and have a preview', async () => {
    const list = (await web('GET', '/api/page-templates', undefined, EVE)).json() as Array<{ id: string; name: string; needs: string[] }>;
    expect(list.map((t) => t.id)).toEqual(['blank', 'clock-date', 'weather-calendar', 'board', 'temperature-chart', 'photos', 'savings']);
    for (const t of list) {
      const r = await web('GET', `/api/page-templates/${t.id}/preview.png`, undefined, EVE);
      expect(r.statusCode, t.id).toBe(200);
      expect(pngSize(r.rawPayload)).toEqual([800, 480]);
    }
    expect((await web('GET', '/api/page-templates/missing')).statusCode).toBe(404);
  });

  it('a new page from a template = an import with a name (sources stay)', async () => {
    const t = (await web('GET', '/api/page-templates/temperature-chart')).json();
    const r = await web('POST', '/api/pages', { ...t.page, name: 'Temperature at home' });
    expect(r.statusCode).toBe(201);
    expect(r.json().id).toBe('temperature-at-home');
    const draft = (await web('GET', '/api/pages/temperature-at-home')).json().draft;
    expect(draft.name).toBe('Temperature at home');
    expect(Object.keys(draft.sources)).toEqual(['weather']);
    expect(draft.elements.map((e: { type: string }) => e.type)).toContain('chart');
  });

  it('the templates in the repo load without errors (a broken one would stop the server start)', () => {
    expect(loadPageTemplates().length).toBeGreaterThanOrEqual(6);
  });
});

async function pairDevice() {
  const body = { mac: '02:00:00:00:00:01', model: 'e1002', fw: '0.1.3', code: '123456' };
  await app.inject({ method: 'POST', url: '/api/device/v1/pair', payload: body });
  await web('POST', '/api/pairings/approve', { code: '123456', name: 'eink' });
  const { device_id } = (await app.inject({ method: 'POST', url: '/api/device/v1/pair', payload: body })).json();
  return device_id as string;
}

async function publishOnly(deviceId: string, id: string, elements: unknown[], extra: Record<string, unknown> = {}) {
  await web('POST', '/api/pages', { name: id });
  expect((await web('PUT', `/api/pages/${id}`, { name: id, elements, ...extra })).statusCode).toBe(200);
  await web('POST', `/api/pages/${id}/publish`);
  await web('PATCH', `/api/devices/${deviceId}`, { playlist: [id] });
}

describe('time and data in the cache key', () => {
  it('analog clock: a new frame once a minute', async () => {
    const deviceId = await pairDevice();
    await publishOnly(deviceId, 'clock', [{ id: 'c', type: 'clock', x: 100, y: 0, w: 480, h: 480 }]);
    const etag = () => built.display.targetEtag(built.display.getDevice(deviceId)!);
    const e0 = etag();
    clock = new Date('2026-11-08T10:00:50Z');
    expect(etag()).toBe(e0);
    advance(1);
    expect(etag()).not.toBe(e0);
  });

  it('album: the shown photo is loaded and changes after the window', async () => {
    const jpeg = async (color: string) => {
      const c = createCanvas(320, 200);
      const x = c.getContext('2d');
      x.fillStyle = color;
      x.fillRect(0, 0, 320, 200);
      return c.encode('jpeg', 90);
    };
    const red = await built.hub.images.ingest(await jpeg('#ff0000'), { author: 'test', source: 'web', originalName: null });
    const blue = await built.hub.images.ingest(await jpeg('#0000ff'), { author: 'test', source: 'web', originalName: null });
    const page = (intervalMin: number) =>
      Page.parse({ id: 'a', name: 'a', elements: [{ id: 'al', type: 'album', x: 0, y: 0, w: 800, h: 480, props: { images: [red.id, blue.id], intervalMin }, render: { mode: 'dither', dither: { algorithm: 'none' } } }] });
    const dominant = () => {
      const f = built.display.renderPreview(page(60)).frame;
      const n = (code: number) => f.data.reduce((s, c) => s + (c === code ? 1 : 0), 0);
      return n(3) > n(5) ? 'red' : 'blue';
    };
    const first = dominant();
    advance(30);
    expect(dominant()).toBe(first);
    advance(60);
    expect(dominant()).not.toBe(first);
  });

  it('chart from a Push source: the data reaches the render', async () => {
    const page = Page.parse({
      id: 'g',
      name: 'g',
      sources: { readings: { type: 'push', key: 'readings' } },
      elements: [{ id: 'ch', type: 'chart', x: 0, y: 0, w: 800, h: 480, props: { kind: 'bar', data: 'readings.body', value: 'v', label: 't', color: 'red', showAxis: false } }],
    });
    const reds = () => built.display.renderPreview(page).frame.data.reduce((s, c) => s + (c === 3 ? 1 : 0), 0);
    expect(reds()).toBe(0);
    built.hub.push('readings', { body: [{ t: 'mon', v: 3 }, { t: 'tue', v: 7 }, { t: 'wed', v: 5 }] });
    expect(reds()).toBeGreaterThan(10_000);
  });
});
