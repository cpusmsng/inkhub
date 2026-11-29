/**
 * Page editor: create, import, duplicate, publish, unpublish,
 * restore a version, delete, images for the canvas and the cache key for time elements.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from './app.js';
import { buildTestApp } from './test/auth.js';
import { loadConfig } from './config.js';
import { openDb } from './db/index.js';
import { slugify } from './routes/api.js';

const ORIGIN = 'https://inkhub.example.com';
const ADMIN = 'session=admin-session';
const USER = 'session=user-session';

let clock = new Date('2026-11-08T10:00:00Z');
const advance = (min: number) => (clock = new Date(clock.getTime() + min * 60_000));

const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const headers = new Headers(init?.headers);
  return new Response('not found', { status: 404 });
}) as typeof fetch;

let app: FastifyInstance;
let built: App;

beforeEach(async () => {
  clock = new Date('2026-11-08T10:00:00Z');
  const config = loadConfig({ NODE_ENV: 'test', SERVICE_URL: ORIGIN, DATA_DIR: mkdtempSync(join(tmpdir(), 'eink-pages-')) });
  built = await buildTestApp({ config, db: openDb(':memory:'), fetchFn: fakeFetch, now: () => clock, logger: false });
  app = built.app;
});
afterEach(async () => app.close());

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
const web = (method: Method, url: string, payload?: unknown, cookie = ADMIN) =>
  app.inject({ method, url, headers: { cookie, origin: ORIGIN }, payload: payload as never });

const listPages = async () => (await web('GET', '/api/pages')).json() as Array<{ id: string; name: string; sortOrder: number; published: boolean; system: boolean; draftChanged: boolean; publishedVersion: number }>;

async function pairDevice() {
  const body = { mac: '02:00:00:00:00:01', model: 'e1002', fw: '0.1.3', code: '123456' };
  await app.inject({ method: 'POST', url: '/api/device/v1/pair', payload: body });
  await web('POST', '/api/pairings/approve', { code: '123456', name: 'eink' });
  const { device_id } = (await app.inject({ method: 'POST', url: '/api/device/v1/pair', payload: body })).json();
  return device_id as string;
}

function multipart(file: Buffer, fields: Record<string, string>) {
  const boundary = '----eink' + Math.random().toString(16).slice(2);
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="photo.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`), file, Buffer.from(`\r\n--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), type: `multipart/form-data; boundary=${boundary}` };
}

async function jpeg(): Promise<Buffer> {
  const c = createCanvas(640, 400);
  const x = c.getContext('2d');
  x.fillStyle = '#e33';
  x.fillRect(0, 0, 320, 400);
  x.fillStyle = '#33e';
  x.fillRect(320, 0, 320, 400);
  return c.encode('jpeg', 90);
}

describe('slug', () => {
  it('no diacritics, lowercase, hyphens, max 48', () => {
    expect(slugify('Morning Café page')).toBe('morning-cafe-page');
    expect(slugify('  Next: Weather & Steps!  ')).toBe('next-weather-steps');
    expect(slugify('***')).toBe('page');
    expect(slugify('a'.repeat(30) + ' ' + 'b'.repeat(30)).length).toBeLessThanOrEqual(48);
  });
});

describe('pages: create, import, duplicate', () => {
  it('a new empty page: id from the slug, a duplicate name gets -2, unpublished, at the end', async () => {
    const before = await listPages();
    const r = await web('POST', '/api/pages', { name: 'Morning page', orientation: 'portrait' });
    expect(r.statusCode).toBe(201);
    expect(r.json()).toEqual({ id: 'morning-page', name: 'Morning page' });
    const r2 = await web('POST', '/api/pages', { name: 'Morning page' });
    expect(r2.json().id).toBe('morning-page-2');
    const r3 = await web('POST', '/api/pages', { name: 'Morning page' });
    expect(r3.json().id).toBe('morning-page-3');

    const p = (await web('GET', '/api/pages/morning-page')).json();
    expect(p.published).toBeNull();
    expect(p.publishedVersion).toBe(0);
    expect(p.draft).toMatchObject({ id: 'morning-page', name: 'Morning page', orientation: 'portrait', background: 'white', elements: [] });

    const list = await listPages();
    const row = list.find((x) => x.id === 'morning-page')!;
    expect(row).toMatchObject({ published: false, system: false, draftChanged: false });
    expect(row.sortOrder).toBe(Math.max(...before.map((x) => x.sortOrder)) + 1);
    expect(list.find((x) => x.id === 'morning-page-2')!.sortOrder).toBe(row.sortOrder + 1);
    expect(list.find((x) => x.id === 'board')).toMatchObject({ system: true, published: true });
  });

  it('without a name 400, without login 401', async () => {
    expect((await web('POST', '/api/pages', { name: '' })).statusCode).toBe(400);
    const r = await app.inject({ method: 'POST', url: '/api/pages', headers: { origin: ORIGIN }, payload: { name: 'x' } });
    expect(r.statusCode).toBe(401);
  });

  it('import of a whole Page JSON: the original id is ignored', async () => {
    const json = {
      schemaVersion: 1,
      id: 'board',
      name: 'Imported',
      background: 'yellow',
      elements: [{ id: 'r1', type: 'rect', x: 10, y: 10, w: 100, h: 50, style: { fill: 'red' } }],
    };
    const r = await web('POST', '/api/pages', json);
    expect(r.statusCode).toBe(201);
    expect(r.json()).toEqual({ id: 'imported', name: 'Imported' });
    const p = (await web('GET', '/api/pages/imported')).json();
    expect(p.draft).toMatchObject({ id: 'imported', background: 'yellow' });
    expect(p.draft.elements).toHaveLength(1);
    expect(p.published).toBeNull();
    // the system board stays untouched
    expect((await web('GET', '/api/pages/board')).json().draft.elements[0].type).toBe('board');

    const bad = await web('POST', '/api/pages', { name: 'Bad', elements: [{ type: 'does-not-exist' }] });
    expect(bad.statusCode).toBe(400);
  });

  it('duplicate: a copy of the draft under a new id, unpublished', async () => {
    await web('POST', '/api/pages', { name: 'Weather' });
    await web('PUT', '/api/pages/weather', { name: 'Weather', elements: [{ id: 'e1', type: 'ellipse', x: 0, y: 0, w: 20, h: 20 }] });
    await web('POST', '/api/pages/weather/publish');

    const d = await web('POST', '/api/pages/weather/duplicate', {});
    expect(d.statusCode).toBe(201);
    expect(d.json()).toEqual({ id: 'weather-copy', name: 'Weather (copy)' });
    const p = (await web('GET', '/api/pages/weather-copy')).json();
    expect(p.published).toBeNull();
    expect(p.draft).toMatchObject({ id: 'weather-copy', name: 'Weather (copy)' });
    expect(p.draft.elements).toHaveLength(1);

    const named = await web('POST', '/api/pages/weather/duplicate', { name: 'Other weather' });
    expect(named.json()).toEqual({ id: 'other-weather', name: 'Other weather' });
    expect((await web('POST', '/api/pages/missing/duplicate', {})).statusCode).toBe(404);
  });
});

describe('pages: publish, changes, versions', () => {
  it('publish returns display_eta, draftChanged tracks the draft difference', async () => {
    await web('POST', '/api/pages', { name: 'Test' });
    const pub = await web('POST', '/api/pages/test/publish');
    expect(pub.statusCode).toBe(200);
    expect(pub.json()).toMatchObject({ ok: true, version: 1, display_eta: { immediate: false, at: null, text: 'no paired device' } });

    let row = (await listPages()).find((x) => x.id === 'test')!;
    expect(row).toMatchObject({ published: true, draftChanged: false, publishedVersion: 1 });

    await web('PUT', '/api/pages/test', { name: 'Test', background: 'blue' });
    row = (await listPages()).find((x) => x.id === 'test')!;
    expect(row.draftChanged).toBe(true);

    await pairDevice();
    const pub2 = (await web('POST', '/api/pages/test/publish')).json();
    expect(pub2.version).toBe(2);
    expect(pub2.display_eta).toHaveProperty('text');
    expect((await listPages()).find((x) => x.id === 'test')!.draftChanged).toBe(false);
  });

  it('PATCH: rename (in the JSON too), order, unpublish; a system page cannot be unpublished', async () => {
    await web('POST', '/api/pages', { name: 'Old' });
    await web('POST', '/api/pages/old/publish');
    const r = await web('PATCH', '/api/pages/old', { name: 'New', sortOrder: 42 });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ id: 'old', name: 'New', sortOrder: 42, published: true, publishedVersion: 1 });
    const p = (await web('GET', '/api/pages/old')).json();
    expect(p.draft.name).toBe('New');
    expect(p.published.name).toBe('New');
    // a rename alone is not a draft change
    expect((await listPages()).find((x) => x.id === 'old')!.draftChanged).toBe(false);

    const u = await web('PATCH', '/api/pages/old', { unpublish: true });
    expect(u.json()).toMatchObject({ published: false, publishedVersion: 1 });
    expect(built.display.publishedPages().some((x) => x.id === 'old')).toBe(false);
    // the next publish continues the version numbering
    expect((await web('POST', '/api/pages/old/publish')).json().version).toBe(2);

    expect((await web('PATCH', '/api/pages/board', { unpublish: true })).statusCode).toBe(400);
    expect((await web('PATCH', '/api/pages/board', { sortOrder: 5 })).statusCode).toBe(200);
    expect((await web('PATCH', '/api/pages/missing', { name: 'x' })).statusCode).toBe(404);
  });

  it('version: preview and restore into the draft (does not publish)', async () => {
    await web('POST', '/api/pages', { name: 'Versioned' });
    await web('PUT', '/api/pages/versioned', { name: 'Versioned', background: 'red' });
    await web('POST', '/api/pages/versioned/publish');
    await web('PUT', '/api/pages/versioned', { name: 'Versioned', background: 'green' });
    await web('POST', '/api/pages/versioned/publish');
    await web('PUT', '/api/pages/versioned', { name: 'Versioned', background: 'blue' });

    const v1 = await web('GET', '/api/pages/versioned/versions/1');
    expect(v1.statusCode).toBe(200);
    expect(v1.json()).toMatchObject({ version: 1, createdBy: 'admin', page: { id: 'versioned', background: 'red' } });
    expect((await web('GET', '/api/pages/versioned/versions/9')).statusCode).toBe(404);

    const r = await web('POST', '/api/pages/versioned/restore', { version: 1 });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ ok: true, version: 1, draft: { id: 'versioned', background: 'red' } });
    const p = (await web('GET', '/api/pages/versioned')).json();
    expect(p.draft.background).toBe('red');
    expect(p.published.background).toBe('green');
    expect(p.publishedVersion).toBe(2);
    expect((await web('POST', '/api/pages/versioned/restore', { version: 7 })).statusCode).toBe(404);
  });
});

describe('pages: delete', () => {
  it('the Steps page is not a system page: it can be deleted', async () => {
    await web('POST', '/api/pages', { name: 'Steps' });
    expect((await web('DELETE', '/api/pages/steps')).statusCode).toBe(200);
    expect((await web('GET', '/api/pages')).json().map((p: { id: string }) => p.id)).not.toContain('steps');
  });

  it('an admin deletes the page, its versions and from the playlist; system page 400; a normal user 403', async () => {
    const deviceId = await pairDevice();
    await web('POST', '/api/pages', { name: 'Delete me' });
    await web('POST', '/api/pages/delete-me/publish');
    await web('PATCH', `/api/devices/${deviceId}`, { playlist: ['delete-me', 'board'] });

    expect((await web('DELETE', '/api/pages/board')).statusCode).toBe(400);
    expect((await web('DELETE', '/api/pages/delete-me', undefined, USER)).statusCode).toBe(403);

    const r = await web('DELETE', '/api/pages/delete-me');
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true });
    expect((await web('GET', '/api/pages/delete-me')).statusCode).toBe(404);
    expect((await web('GET', '/api/pages/delete-me/versions')).json()).toEqual([]);
    expect(JSON.parse(built.display.getDevice(deviceId)!.playlist)).toEqual([{ pageId: 'board', durationS: null }]);
    expect((await web('DELETE', '/api/pages/delete-me')).statusCode).toBe(404);
  });
});

describe('images for the editor', () => {
  it('stored PNG with a permanent cache; unknown id 404, bad id 400', async () => {
    const mp = multipart(await jpeg(), {});
    const up = await app.inject({ method: 'POST', url: '/api/images', headers: { cookie: ADMIN, origin: ORIGIN, 'content-type': mp.type }, payload: mp.body });
    expect(up.statusCode).toBe(201);
    const { id, width, height } = up.json();
    expect([width, height]).toEqual([640, 400]);

    const r = await web('GET', `/api/images/${id}.png`);
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toBe('image/png');
    expect(r.headers['cache-control']).toBe('private, max-age=31536000, immutable');
    expect(r.rawPayload.subarray(1, 4).toString()).toBe('PNG');

    expect((await web('GET', '/api/images/img_missing.png')).statusCode).toBe(404);
    expect((await web('GET', '/api/images/bad..id.png')).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: `/api/images/${id}.png` })).statusCode).toBe(401);
  });

  it('from-url: private IP 400, http 400', async () => {
    const r = await web('POST', '/api/images/from-url', { url: 'https://192.168.1.1/x.jpg' });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toMatch(/private network/);
    expect((await web('POST', '/api/images/from-url', { url: 'http://example.com/x.jpg' })).statusCode).toBe(400);
    expect((await web('POST', '/api/images/from-url', { url: 'not-a-url' })).statusCode).toBe(400);
  });
});

describe('time elements and cache', () => {
  it('a page with a date gets a new etag after midnight, stays the same during the day', async () => {
    const deviceId = await pairDevice();
    await web('POST', '/api/pages', { name: 'Date' });
    const put = await web('PUT', '/api/pages/date', {
      name: 'Date',
      elements: [{ id: 'd1', type: 'datetime', x: 20, y: 20, w: 760, h: 120, props: { format: 'long' } }],
    });
    expect(put.statusCode).toBe(200);
    await web('POST', '/api/pages/date/publish');
    await web('PATCH', `/api/devices/${deviceId}`, { playlist: ['date'] });

    const etag = () => built.display.targetEtag(built.display.getDevice(deviceId)!);
    const e0 = etag();
    advance(60);
    expect(etag()).toBe(e0);
    // 2026-11-08 11:00 UTC → +14 h = 01:00 on 9 Nov in Berlin
    advance(14 * 60);
    const e1 = etag();
    expect(e1).not.toBe(e0);
    advance(60);
    expect(etag()).toBe(e1);
  });
});
