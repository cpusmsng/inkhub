/**
 * Custom data sources: QuickJS sandbox (result, console, time, memory),
 * HTTP source (JSON/XML/text, query, auth, redirects, link-local also after DNS, 5 MB limit,
 * retries), templates on stored responses, webhook (token in the header and in the query),
 * bindings and the cache key (a new frame only when data changes), page script, secrets in responses
 * and admin-only management. No live network: fetch and DNS are fake.
 */
import { readFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App } from './app.js';
import { buildTestApp } from './test/auth.js';
import { loadConfig } from './config.js';
import { openDb } from './db/index.js';
import type { LookupFn } from './services/calendar.js';
import { PageScriptRunner } from './services/page-script.js';
import { Sandbox } from './services/sandbox.js';
import { SOURCE_TEMPLATES } from './services/source-templates.js';
import { checkSourceUrl, CustomSourceService, HttpConfig, parseBody } from './services/sources.js';
import { Page } from '@inkhub/protocol';

const FIX = new URL('./fixtures/sources/', import.meta.url);
const fixture = (name: string) => readFileSync(new URL(name, FIX), 'utf8');
const ORIGIN = 'https://inkhub.example.com';
const ADMIN = 'session=admin-session';
const USER = 'session=user-session';
const KEY = 'ab'.repeat(32);
const SECRET = 'secret-token-XYZ-987';

let clock = new Date('2026-11-08T10:00:00Z');

/** fake network: URL → response */
const net = new Map<string, (req: Request) => Response | Promise<Response>>();
const calls: Request[] = [];

const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  const headers = new Headers(init?.headers);
  const req = new Request(url, { method: init?.method ?? 'GET', headers, body: init?.body ?? null });
  calls.push(req);
  const h = net.get(url);
  if (h) return h(req);
  return new Response('not found', { status: 404 });
}) as typeof fetch;

/** evil.test → metadata server (DNS rebinding to link-local), otherwise a public address */
const lookup: LookupFn = async (host) => [{ address: host === 'evil.test' ? '169.254.169.254' : host === 'v6evil.test' ? 'fe80::1' : '93.184.216.34', family: 4 }];

let sandbox: Sandbox;
beforeAll(async () => {
  sandbox = await Sandbox.load();
});

// ── sandbox ──────────────────────────────────────────────────────────────────

describe('sandbox QuickJS', () => {
  it('returns the result and captures console.log', () => {
    const r = sandbox.call('function transform(response, ctx) {\n  console.log("temperature", response.body.t, { a: 1 });\n  return { t: response.body.t * 2, tz: ctx.tz };\n}', 'transform', [{ body: { t: 21 } }, { tz: 'Europe/Berlin' }]);
    expect(r).toMatchObject({ ok: true, result: { t: 42, tz: 'Europe/Berlin' }, logs: ['temperature 21 {"a":1}'], error: null });
  });

  it('an infinite loop ends after 500 ms', () => {
    const t0 = Date.now();
    const r = sandbox.call('function transform() { while (true) {} }', 'transform', []);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/time limit of 500 ms/);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('memory limit', () => {
    const r = sandbox.call('function transform() { const b = new ArrayBuffer(64 * 1024 * 1024); return b.byteLength; }', 'transform', []);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/memory/i);
  });

  it('an error with the line number, a missing function, no access to Node', () => {
    expect(sandbox.call('function transform(r) {\n  const x = 1;\n  return r.body.a.b;\n}', 'transform', [{ body: {} }], { filename: 'transform.js' }).error).toMatch(/TypeError.*line 3/);
    expect(sandbox.call('const x = 1;', 'transform', []).error).toMatch(/must define a function transform/);
    const r = sandbox.call('function transform() { return [typeof require, typeof process, typeof fetch, typeof globalThis.os, typeof std] }', 'transform', []);
    expect(r.result).toEqual(['undefined', 'undefined', 'undefined', 'undefined', 'undefined']);
  });

  it('the page script prepare(data, ctx) adds values; an error leaves them as they are', () => {
    const runner = new PageScriptRunner(sandbox, 'Europe/Berlin', () => clock);
    const page = Page.parse({ id: 'p', name: 'P', script: 'function prepare(data, ctx) { return { total: data.a.x + data.b.x, page: ctx.page.name } }' });
    const vars = { time: { now: 'x', clock: '10:00' }, a: { x: 1 }, b: { x: 2 } };
    const r = runner.apply(page, vars);
    expect(r.vars).toMatchObject({ a: { x: 1 }, total: 3, page: 'P' });
    expect(r.run?.ok).toBe(true);
    const bad = runner.apply({ ...page, script: 'function prepare() { return 5 }' }, vars);
    expect(bad.vars).toBe(vars);
    expect(bad.run?.error).toMatch(/must return an object/);
  });
});

// ── parsing and addresses ────────────────────────────────────────────────────

describe('parsing and addresses', () => {
  it('JSON, XML (@_ attributes), text; bad JSON and XML entities', () => {
    expect(parseBody('{"a":[1,2]}', 'json')).toEqual({ a: [1, 2] });
    expect(parseBody('', 'json')).toBeNull();
    expect(parseBody('hello', 'text')).toBe('hello');
    const x = parseBody(fixture('ecb.xml'), 'xml') as Record<string, any>;
    expect(x['gesmes:Envelope'].Cube.Cube['@_time']).toBe('2026-11-06');
    expect(x['gesmes:Envelope'].Cube.Cube.Cube[0]).toEqual({ '@_currency': 'USD', '@_rate': 1.0812 });
    expect(() => parseBody('<html>', 'json')).toThrow(/valid JSON/);
    expect(() => parseBody('<a><b></a>', 'xml')).toThrow(/valid XML/);
    expect(() => parseBody('<!DOCTYPE x [<!ENTITY a "aaaa">]><x>&a;</x>', 'xml')).toThrow(/ENTITY/);
  });

  it('link-local and metadata are blocked, private ranges are allowed', () => {
    expect(() => checkSourceUrl('http://169.254.169.254/latest/meta-data')).toThrow(/link-local/);
    expect(() => checkSourceUrl('http://[fe80::1]/')).toThrow(/link-local/);
    expect(() => checkSourceUrl('http://metadata.google.internal/')).toThrow(/link-local/);
    expect(() => checkSourceUrl('file:///etc/passwd')).toThrow(/http/);
    expect(() => checkSourceUrl('https://user:pass@example.com/')).toThrow(/Basic/);
    expect(checkSourceUrl('http://192.168.50.5:3000/api').hostname).toBe('192.168.50.5');
    expect(checkSourceUrl('http://internal-backend:3000/x').hostname).toBe('internal-backend');
  });
});

// ── HTTP source (service) ────────────────────────────────────────────────────

describe('HTTP source', () => {
  let svc: CustomSourceService;
  const cfg = (p: Partial<HttpConfig> & { url: string }) => HttpConfig.parse(p);

  beforeEach(() => {
    net.clear();
    calls.length = 0;
    svc = new CustomSourceService(openDb(':memory:'), fakeFetch, sandbox, { tz: 'Europe/Berlin', secretsKey: KEY }, () => clock, { lookup, retryDelaysMs: [0, 0] });
  });

  it('JSON: query, Bearer, transform with ctx.previous; data is stored and a change bumps the revision', async () => {
    let n = 1;
    net.set('https://api.example.com/v1/temp?city=LDN&units=c', () => Response.json({ temp: 20 + n++ }));
    const onUpdate = vi.fn();
    svc.onUpdate = onUpdate;
    const { source, sync } = await svc.create(
      {
        kind: 'http',
        name: 'Temperature',
        http: cfg({ url: 'https://api.example.com/v1/temp', query: [{ key: 'city', value: 'LDN' }, { key: 'units', value: 'c' }], auth: { type: 'bearer', username: '', name: '' } }),
        transform: 'function transform(r, ctx) { return { t: r.body.temp, before: ctx.previous ? ctx.previous.t : null } }',
        secret: SECRET,
      },
      'admin',
    );
    expect(sync).toMatchObject({ ok: true, httpStatus: 200, raw: { temp: 21 }, data: { t: 21, before: null } });
    expect(calls[0]!.headers.get('authorization')).toBe(`Bearer ${SECRET}`);
    expect(calls[0]!.headers.get('user-agent')).toMatch(/inkhub-server/);
    expect(svc.data(source.id)).toEqual({ t: 21, before: null });
    expect(onUpdate).toHaveBeenCalledTimes(1);
    const again = await svc.syncSource(source.id);
    expect(again.data).toEqual({ t: 22, before: 21 });
    expect(svc.view(source.id)).toMatchObject({ status: 'ok', dataRev: 2, secretSet: true });
    expect(JSON.stringify(svc.view(source.id))).not.toContain(SECRET);
  });

  it('XML and text, POST with a body, Basic, API key in the header and in the query', async () => {
    net.set('https://ecb.example/rates.xml', () => new Response(fixture('ecb.xml'), { headers: { 'content-type': 'application/xml' } }));
    const xml = await svc.test({ http: cfg({ url: 'https://ecb.example/rates.xml', format: 'xml', auth: { type: 'basic', username: 'alex', name: '' } }), secret: 'password' });
    expect(xml.ok).toBe(true);
    expect((xml.raw as any)['gesmes:Envelope'].Cube.Cube.Cube).toHaveLength(3);
    expect(calls[0]!.headers.get('authorization')).toBe(`Basic ${Buffer.from('alex:password').toString('base64')}`);

    net.set('http://192.168.50.5/status', async (req) => new Response(`${req.method} ${req.headers.get('x-api-key')} ${req.headers.get('content-type')} ${await req.text()}`));
    const text = await svc.test({
      http: cfg({ url: 'http://192.168.50.5/status', method: 'POST', body: '{"q":1}', format: 'text', auth: { type: 'header', username: '', name: 'X-API-Key' } }),
      secret: 'k123',
    });
    expect(text.data).toBe('POST k123 application/json {"q":1}');

    net.set('https://q.example/x?apikey=k9', () => Response.json({ ok: 1 }));
    expect((await svc.test({ http: cfg({ url: 'https://q.example/x', auth: { type: 'query', username: '', name: 'apikey' } }), secret: 'k9' })).ok).toBe(true);
  });

  it('link-local also after DNS and after a redirect; a redirect to a foreign server does not carry Authorization', async () => {
    await expect(svc.create({ kind: 'http', name: 'x', http: cfg({ url: 'http://169.254.169.254/latest' }), transform: null }, 'a')).rejects.toThrow(/link-local/);
    const dns = await svc.test({ http: cfg({ url: 'http://evil.test/x' }) });
    expect(dns).toMatchObject({ ok: false, stage: 'fetch' });
    expect(dns.error).toMatch(/link-local/);
    expect((await svc.test({ http: cfg({ url: 'http://v6evil.test/x' }) })).error).toMatch(/link-local/);

    net.set('https://a.example/r', () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data' } }));
    expect((await svc.test({ http: cfg({ url: 'https://a.example/r' }) })).error).toMatch(/link-local/);
    net.set('https://a.example/r2', () => new Response(null, { status: 302, headers: { location: 'http://evil.test/' } }));
    expect((await svc.test({ http: cfg({ url: 'https://a.example/r2' }) })).error).toMatch(/link-local/);
    expect(calls.some((c) => c.url.includes('169.254') || c.url.includes('evil.test'))).toBe(false);

    net.set('https://a.example/move', () => new Response(null, { status: 301, headers: { location: 'https://b.example/data' } }));
    net.set('https://b.example/data', (req) => Response.json({ auth: req.headers.get('authorization') }));
    const moved = await svc.test({ http: cfg({ url: 'https://a.example/move', auth: { type: 'bearer', username: '', name: '' } }), secret: SECRET });
    expect(moved.data).toEqual({ auth: null });
  });

  it('5 MB limit (Content-Length and stream), HTTP errors with a hint', async () => {
    net.set('https://big.example/a', () => new Response('x', { headers: { 'content-length': String(6 * 1024 * 1024) } }));
    expect((await svc.test({ http: cfg({ url: 'https://big.example/a' }) })).error).toMatch(/larger than 5 MB/);
    const chunk = new Uint8Array(1024 * 1024).fill(32);
    net.set(
      'https://big.example/b',
      () =>
        new Response(
          new ReadableStream({
            start(c) {
              for (let i = 0; i < 6; i++) c.enqueue(chunk);
              c.close();
            },
          }),
        ),
    );
    expect((await svc.test({ http: cfg({ url: 'https://big.example/b', format: 'text' }) })).error).toMatch(/larger than 5 MB/);
    net.set('https://e.example/401', () => new Response('no', { status: 401 }));
    expect((await svc.test({ http: cfg({ url: 'https://e.example/401' }) })).error).toMatch(/HTTP 401.*authentication/);
    net.set('https://e.example/json', () => new Response('<html>'));
    expect(await svc.test({ http: cfg({ url: 'https://e.example/json' }) })).toMatchObject({ ok: false, stage: 'parse' });
  });

  it('temporary error: a scheduled fetch retries; a transform error keeps the old data', async () => {
    let n = 0;
    net.set('https://flaky.example/', () => (++n < 3 ? new Response('busy', { status: 503 }) : Response.json({ v: n })));
    const { source, sync } = await svc.create({ kind: 'http', name: 'Flaky', http: cfg({ url: 'https://flaky.example/' }), transform: null }, 'a');
    expect(sync).toMatchObject({ ok: false, error: 'The source returned HTTP 503' });
    expect(svc.view(source.id)).toMatchObject({ status: 'error', lastError: 'The source returned HTTP 503' });
    // after an error the next attempt is after the interval (15 min), then 2 retries in one run
    clock = new Date(clock.getTime() + 16 * 60_000);
    await svc.syncDue();
    expect(svc.view(source.id)).toMatchObject({ status: 'ok' });
    expect(svc.data(source.id)).toEqual({ v: 3 });

    await svc.update(source.id, { transform: 'function transform(r) { throw new Error("bad") }' });
    expect(svc.view(source.id)).toMatchObject({ status: 'error', lastError: expect.stringMatching(/Transform: Error: bad/) });
    expect(svc.data(source.id)).toEqual({ v: 4 - 1 });
  });

  it('interval: nothing is fetched before it is due', async () => {
    let n = 0;
    net.set('https://i.example/', () => Response.json({ n: ++n }));
    await svc.create({ kind: 'http', name: 'I', http: cfg({ url: 'https://i.example/', intervalS: 600 }), transform: null }, 'a');
    clock = new Date(clock.getTime() + 5 * 60_000);
    await svc.syncDue();
    expect(n).toBe(1);
    clock = new Date(clock.getTime() + 6 * 60_000);
    await svc.syncDue();
    expect(n).toBe(2);
  });

  it('an interval below 60 s cannot be set', () => {
    expect(HttpConfig.safeParse({ url: 'https://x.example/', intervalS: 30 }).success).toBe(false);
  });
});

// ── templates ────────────────────────────────────────────────────────────────

describe('source templates', () => {
  const FIXTURES: Record<string, string> = {
    zenquotes: 'zenquotes.json',
    hackernews: 'hackernews.json',
    'github-repo': 'github.json',
    coingecko: 'coingecko.json',
    'ecb-rates': 'ecb.xml',
    todoist: 'todoist.json',
    reddit: 'reddit.json',
  };
  const expected: Record<string, unknown> = {
    zenquotes: { quote: 'The best way out is always through.', author: 'Robert Frost' },
    hackernews: { count: 2, first: { title: 'Show HN: An e-ink dashboard', points: 312, comments: 87, author: 'alice' } },
    'github-repo': { name: 'cpusmsng/inkhub', stars: 42, issues: 3, forks: 5, new_stars: 0 },
    coingecko: { bitcoin: { price: 61235, change_24h: -1.2 }, ethereum: { price: 2346, change_24h: 2.7 } },
    'ecb-rates': { date: '2026-11-06', rates: { USD: 1.0812, CZK: 25.112, HUF: 395.4 } },
    todoist: { count: 2, list: '• Pay the electricity bill\n• Buy milk' },
    reddit: { first: { title: 'London at sunset', score: 1234, comments: 56 } },
  };

  it.each(SOURCE_TEMPLATES.map((t) => [t.id, t] as const))('%s: the configuration is valid and the transform works on the sample', (id, t) => {
    expect(HttpConfig.parse(t.http)).toEqual(t.http);
    expect(() => checkSourceUrl(t.http.url)).not.toThrow();
    const file = FIXTURES[id];
    expect(file, `missing sample for template ${id}`).toBeDefined();
    const body = parseBody(fixture(file!), t.http.format);
    const r = sandbox.call(t.transform, 'transform', [{ status: 200, headers: {}, body }, { now: clock.toISOString(), tz: 'Europe/Berlin', previous: null }]);
    expect(r.error).toBeNull();
    expect(r.result).toMatchObject(expected[id] as object);
  });
});

// ── routes, webhook, bindings and frame ──────────────────────────────────────

describe('custom sources API', () => {
  let app: FastifyInstance;
  let built: App;

  const web = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown, cookie = ADMIN) =>
    app.inject({ method, url, headers: { cookie, origin: ORIGIN }, payload: payload as never });

  beforeEach(async () => {
    net.clear();
    calls.length = 0;
    clock = new Date('2026-11-08T10:00:00Z');
    const config = loadConfig({ NODE_ENV: 'test', SERVICE_URL: ORIGIN, SECRETS_KEY: KEY, DATA_DIR: mkdtempSync(join(tmpdir(), 'eink-sources-')) });
    built = await buildTestApp({ config, db: openDb(':memory:'), fetchFn: fakeFetch, now: () => clock, logger: false, lookup });
    app = built.app;
  });
  afterEach(async () => app.close());

  const httpBody = { kind: 'http', name: 'Price', http: { url: 'https://api.example.com/price', auth: { type: 'bearer' } }, transform: 'function transform(r) { return { price: r.body.price } }', secret: SECRET };

  it('management for admins only; the secret is never returned', async () => {
    net.set('https://api.example.com/price', (req) => (req.headers.get('authorization') === `Bearer ${SECRET}` ? Response.json({ price: 10 }) : new Response('', { status: 401 })));
    expect((await app.inject({ method: 'GET', url: '/api/sources' })).statusCode).toBe(401);
    expect((await web('GET', '/api/sources', undefined, USER)).statusCode).toBe(403);
    expect((await web('POST', '/api/sources', httpBody, USER)).statusCode).toBe(403);
    expect((await web('POST', '/api/sources/test', { http: httpBody.http }, USER)).statusCode).toBe(403);

    const created = await web('POST', '/api/sources', httpBody);
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ source: { kind: 'http', status: 'ok', secretSet: true }, sync: { ok: true, data: { price: 10 } } });
    const id = (created.json() as { source: { id: string } }).source.id;

    const responses = [
      created,
      await web('GET', '/api/sources'),
      await web('PATCH', `/api/sources/${id}`, { name: 'Price BTC' }),
      await web('POST', `/api/sources/${id}/sync`),
      await web('POST', '/api/sources/test', { id }),
      await web('GET', `/api/sources/${id}/payload`),
      await web('GET', '/api/sources/options', undefined, USER),
    ];
    for (const r of responses) {
      expect(r.statusCode).toBe(200 + (r === created ? 1 : 0));
      expect(r.body).not.toContain(SECRET);
    }
    // a test of a saved source uses the stored secret
    expect((await web('POST', '/api/sources/test', { id })).json()).toMatchObject({ result: { ok: true, data: { price: 10 } } });
    // a draft test with a deleted secret → 401
    expect((await web('POST', '/api/sources/test', { id, secret: null })).json()).toMatchObject({ result: { ok: false, error: expect.stringMatching(/HTTP 401/) } });
    expect((await web('GET', '/api/sources/options', undefined, USER)).json()).toEqual({ sources: [{ id, name: 'Price BTC', kind: 'http', status: 'ok' }] });
    expect((await web('PATCH', `/api/sources/${id}`, { name: 'x' }, USER)).statusCode).toBe(403);
    expect((await web('PATCH', `/api/sources/${id}`, { http: { url: 'http://169.254.169.254/' } })).statusCode).toBe(400);

    // deleting the secret
    expect((await web('PATCH', `/api/sources/${id}`, { secret: null })).json()).toMatchObject({ source: { secretSet: false }, sync: { ok: false } });
    expect((await web('DELETE', `/api/sources/${id}`, undefined, USER)).statusCode).toBe(403);
    expect((await web('DELETE', `/api/sources/${id}`)).json()).toEqual({ ok: true });
    expect((await web('DELETE', `/api/sources/${id}`)).statusCode).toBe(404);
  });

  it('without SECRETS_KEY neither a webhook nor a source with a secret can be created', async () => {
    await app.close();
    const config = loadConfig({ NODE_ENV: 'test', SERVICE_URL: ORIGIN, DATA_DIR: mkdtempSync(join(tmpdir(), 'eink-sources-')) });
    built = await buildTestApp({ config, db: openDb(':memory:'), fetchFn: fakeFetch, now: () => clock, logger: false, lookup });
    app = built.app;
    expect((await web('GET', '/api/sources')).json()).toMatchObject({ secretsReady: false });
    expect((await web('POST', '/api/sources', { kind: 'webhook', name: 'W' })).statusCode).toBe(503);
    expect((await web('POST', '/api/sources', httpBody)).statusCode).toBe(503);
  });

  it('webhook: token in the header and in the query, a wrong token, a new token, body limit, form', async () => {
    const created = await web('POST', '/api/sources', { kind: 'webhook', name: 'Sensor', transform: 'function transform(r, ctx) { console.log("received"); return { temperature: r.body.t, n: (ctx.previous ? ctx.previous.n : 0) + 1 } }' });
    expect(created.statusCode).toBe(201);
    const { source, token } = created.json() as { source: { id: string; hookPath: string; status: string; statusText: string }; token: string };
    expect(source.hookPath).toBe(`/api/hook/${source.id}`);
    expect(source.statusText).toBe('Waiting for the first data');
    expect(token).toMatch(/^[\w-]{32}$/);
    // the token is not in the list, only via the explicit show
    expect((await web('GET', '/api/sources')).body).not.toContain(token);
    expect((await web('GET', `/api/sources/${source.id}/token`)).json()).toEqual({ token });
    expect((await web('GET', `/api/sources/${source.id}/token`, undefined, USER)).statusCode).toBe(403);

    const hook = (payload: unknown, opts: { auth?: string; query?: string; origin?: string; type?: string } = {}) =>
      app.inject({
        method: 'POST',
        url: `${source.hookPath}${opts.query ? `?token=${encodeURIComponent(opts.query)}` : ''}`,
        headers: { ...(opts.auth ? { authorization: opts.auth } : {}), ...(opts.origin ? { origin: opts.origin } : {}), 'content-type': opts.type ?? 'application/json' },
        payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
      });

    expect((await hook({ t: 1 })).statusCode).toBe(401);
    expect((await hook({ t: 1 }, { auth: 'Bearer wrong' })).statusCode).toBe(401);
    expect((await hook({ t: 1 }, { query: 'wrong' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/hook/src_000000000000', headers: { authorization: `Bearer ${token}` }, payload: {} })).statusCode).toBe(404);
    // neither the session cookie nor Origin matter (the CSRF guard does not apply to the webhook)
    expect((await hook({ t: 21.5 }, { auth: `Bearer ${token}`, origin: 'https://foreign.example' })).json()).toEqual({ ok: true });
    expect(built.sources.data(source.id)).toEqual({ temperature: 21.5, n: 1 });
    expect((await hook({ t: 22 }, { query: token })).statusCode).toBe(200);
    expect(built.sources.data(source.id)).toEqual({ temperature: 22, n: 2 });
    expect((await hook('t=23', { query: token, type: 'application/x-www-form-urlencoded' })).statusCode).toBe(200);
    expect(built.sources.data(source.id)).toEqual({ temperature: '23', n: 3 });

    // the last body for the field tree and webhook "Test"
    expect((await web('GET', `/api/sources/${source.id}/payload`)).json()).toMatchObject({ raw: { t: '23' }, data: { temperature: '23', n: 3 } });
    expect((await web('POST', '/api/sources/test', { id: source.id })).json()).toMatchObject({ result: { ok: true, raw: { t: '23' }, logs: ['received'], data: { temperature: '23', n: 4 } } });
    expect((await web('POST', '/api/sources/test', { id: source.id, sample: { t: 5 } })).json()).toMatchObject({ result: { data: { temperature: 5 } } });

    // body limit 256 kB
    expect((await hook({ t: 'x'.repeat(300 * 1024) }, { auth: `Bearer ${token}` })).statusCode).toBe(413);

    // a new token: the old one stops working
    const fresh = (await web('POST', `/api/sources/${source.id}/token`)).json() as { token: string };
    expect(fresh.token).not.toBe(token);
    expect((await hook({ t: 1 }, { auth: `Bearer ${token}` })).statusCode).toBe(401);
    expect((await hook({ t: 1 }, { auth: `Bearer ${fresh.token}` })).statusCode).toBe(200);

    // a transform error → 422, the data stays
    await web('PATCH', `/api/sources/${source.id}`, { transform: 'function transform() { return undefinedVar }' });
    const bad = await hook({ t: 2 }, { auth: `Bearer ${fresh.token}` });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().error).toMatch(/ReferenceError/);
    expect(built.sources.view(source.id)).toMatchObject({ status: 'error' });
    expect(built.sources.data(source.id)).toEqual({ temperature: 1, n: 4 });
  });

  it('webhook: request limit', async () => {
    const { source, token } = (await web('POST', '/api/sources', { kind: 'webhook', name: 'W' })).json() as { source: { id: string }; token: string };
    let last = 0;
    for (let i = 0; i < 61; i++) last = (await app.inject({ method: 'POST', url: `/api/hook/${source.id}`, headers: { authorization: `Bearer ${token}` }, payload: { i } })).statusCode;
    expect(last).toBe(429);
  });

  async function pairDevice() {
    const body = { mac: '02:00:00:00:00:01', model: 'e1002', fw: '0.1.3', code: '123456' };
    await app.inject({ method: 'POST', url: '/api/device/v1/pair', payload: body });
    await web('POST', '/api/pairings/approve', { code: '123456', name: 'eink' });
    const { device_id } = (await app.inject({ method: 'POST', url: '/api/device/v1/pair', payload: body })).json();
    return device_id as string;
  }

  it('bindings: a new frame only when webhook data changes; page script; legacy Push wakes the display', async () => {
    const { source, token } = (await web('POST', '/api/sources', { kind: 'webhook', name: 'Outside' })).json() as { source: { id: string }; token: string };
    const push = (body: unknown) => app.inject({ method: 'POST', url: `/api/hook/${source.id}`, headers: { authorization: `Bearer ${token}` }, payload: body as never });
    await push({ t: 5 });

    const deviceId = await pairDevice();
    await web('POST', '/api/pages', { name: 'Outside' });
    const put = await web('PUT', '/api/pages/outside', {
      name: 'Outside',
      sources: { outside: { type: 'custom', source: source.id }, ext: { type: 'push', key: 'key1' } },
      script: 'function prepare(data, ctx) { return { label: data.outside && data.outside.t > 10 ? "warm" : "cold" } }',
      elements: [{ id: 't1', type: 'text', x: 20, y: 20, w: 760, h: 120, props: { text: '{{ outside.t }} °C {{ label }} {{ ext.v }}' } }],
    });
    expect(put.statusCode).toBe(200);
    await web('POST', '/api/pages/outside/publish');
    await web('PATCH', `/api/devices/${deviceId}`, { playlist: ['outside'] });

    const page = Page.parse((await web('GET', '/api/pages/outside')).json().published);
    expect(built.display.varsFor(page)).toMatchObject({ outside: { t: 5 }, label: 'cold' });

    const touch = vi.spyOn(built.display, 'touch');
    const etag = () => built.display.targetEtag(built.display.getDevice(deviceId)!);
    const e0 = etag();
    expect(etag()).toBe(e0);
    await push({ t: 5 });
    expect(touch).not.toHaveBeenCalled();
    expect(etag()).toBe(e0);
    await push({ t: 15 });
    expect(touch).toHaveBeenCalledWith('pages');
    const e1 = etag();
    expect(e1).not.toBe(e0);
    expect(built.display.varsFor(page)).toMatchObject({ outside: { t: 15 }, label: 'warm' });

    // Push via the ext API (legacy): a change wakes the display and changes the frame, the same data does not
    touch.mockClear();
    built.hub.push('key1', { v: 1 });
    expect(touch).toHaveBeenCalledWith('pages');
    const e2 = etag();
    expect(e2).not.toBe(e1);
    touch.mockClear();
    built.hub.push('key1', { v: 1 });
    expect(touch).not.toHaveBeenCalled();
    expect(etag()).toBe(e2);

    // the editor preview returns the script output
    const prev = await web('POST', '/api/data/preview', { sources: { outside: { type: 'custom', source: source.id } }, script: 'function prepare(d) { console.log("x", d.outside.t); return { double: d.outside.t * 2 } }' }, USER);
    expect(prev.json()).toMatchObject({ vars: { outside: { t: 15 }, double: 30 }, script: { ok: true, logs: ['x 15'] } });
    const prevErr = await web('POST', '/api/data/preview', { sources: {}, script: 'function prepare(d) {\n  return d.none.x\n}' }, USER);
    expect(prevErr.json()).toMatchObject({ script: { ok: false, error: expect.stringMatching(/line 2/) } });
  });
});
