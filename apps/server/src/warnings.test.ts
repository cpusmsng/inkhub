import { readFileSync } from 'node:fs';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { warningsRoutes } from './routes/warnings.js';
import { eventName, levelOf, parseMeteoAlarm, SK_REGIONS, WarningsService, type MeteoAlarmFeed } from './services/warnings.js';

/** A real response of https://feeds.meteoalarm.org/api/v1/warnings/feeds-slovakia from 8 Nov 2026 12:35 UTC. */
const FEED = JSON.parse(readFileSync(new URL('./fixtures/meteoalarm/feeds-slovakia-2026-11-08.json', import.meta.url), 'utf8')) as MeteoAlarmFeed;
const NOW = new Date('2026-11-08T12:44:00Z');

const clone = (): MeteoAlarmFeed => JSON.parse(JSON.stringify(FEED)) as MeteoAlarmFeed;
const okJson = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

describe('MeteoAlarm parser', () => {
  it('fixture: 38 district reports → 3 merged warnings in English', () => {
    expect(FEED.warnings).toHaveLength(38);
    const items = parseMeteoAlarm(FEED, NOW);
    expect(items.map((i) => [i.level, i.event, i.onset, i.expires, i.regions.length])).toEqual([
      ['yellow', 'Icing', '2026-11-09T01:00:00.000Z', '2026-11-09T07:00:00.000Z', 15],
      ['yellow', 'Icing', '2026-11-10T01:00:00.000Z', '2026-11-10T07:00:00.000Z', 15],
      ['yellow', 'Wind on mountains', '2026-11-10T08:00:00.000Z', '2026-11-10T15:00:00.000Z', 8],
    ]);
    const [ice, , wind] = items;
    expect(ice!.headline).toBe('Icing is expected');
    expect(ice!.regions).toContainEqual({ code: 'SK402', name: 'Levice' });
    expect(ice!.regions).toContainEqual({ code: 'SK124', name: 'Rožňava' });
    // regions in alphabetical order, the description without hard line breaks and without the name of one district
    expect(ice!.regions[0]!.name).toBe('Banská Bystrica');
    expect(ice!.description).toBe('We expect icing in the affected districts. Ground ice represents potential risk for human activities.');
    expect(wind!.description).toContain('speed of up to 30 - 37 m/s (110 - 135 km/h)');
    expect(new Set(items.map((i) => i.id)).size).toBe(3);
  });

  it('a single district keeps the original description', () => {
    const feed = clone();
    feed.warnings = feed.warnings!.filter((w) => w.uuid === '8607afc0-0158-43c5-a398-b32f409bdcd9');
    const [it1] = parseMeteoAlarm(feed, NOW);
    expect(it1!.regions).toEqual([{ code: 'SK402', name: 'Levice' }]);
    expect(it1!.description.startsWith('We expect icing in district Levice.')).toBe(true);
  });

  it('drops expired, canceled, replaced and non-actual ones; sorts levels from red', () => {
    const feed = clone();
    const ws = feed.warnings!;
    // first icing (9 Nov) in Levice: red, in Brezno orange (another group)
    const lv = ws.find((w) => w.uuid === '8607afc0-0158-43c5-a398-b32f409bdcd9')!.alert!;
    for (const i of lv.info!) i.parameter![0]!.value = '4; red; Extreme';
    const br = ws.find((w) => w.uuid === '6971c00e-318d-45fe-8247-fd2f80a8b188')!.alert!;
    for (const i of br.info!) i.parameter![0]!.value = '3; orange; Severe';
    // Dolný Kubín: canceled; Ružomberok: exercise; Tvrdošín: replaced by a newer report
    ws.find((w) => w.uuid === 'f4ab8e53-6e31-4ac3-ab87-922891faea86')!.alert!.msgType = 'Cancel';
    ws.find((w) => w.uuid === '075c2292-2e1c-43d6-8e2b-22fc81cac899')!.alert!.status = 'Exercise';
    const tv = ws.find((w) => w.uuid === '184df066-6ac1-4f72-85a7-acd5721e214a')!.alert!;
    ws.push({ uuid: 'x', alert: { ...JSON.parse(JSON.stringify(tv)), identifier: 'new', msgType: 'Update', references: `${tv.sender},${tv.identifier},${tv.sent}`, info: [] } });
    const items = parseMeteoAlarm(feed, NOW);
    expect(items.slice(0, 2).map((i) => [i.level, i.regions.map((r) => r.name)])).toEqual([
      ['red', ['Levice']],
      ['orange', ['Brezno']],
    ]);
    const wind = items.find((i) => i.event === 'Wind on mountains')!;
    expect(wind.regions.map((r) => r.name)).not.toContain('Dolný Kubín');
    expect(wind.regions.map((r) => r.name)).not.toContain('Ružomberok');
    expect(wind.regions.map((r) => r.name)).not.toContain('Tvrdošín');
    expect(wind.regions).toHaveLength(5);
    // after 9 Nov 07:00 UTC the first icing has expired
    expect(parseMeteoAlarm(FEED, new Date('2026-11-09T07:00:00Z')).map((i) => i.onset)).toEqual(['2026-11-10T01:00:00.000Z', '2026-11-10T08:00:00.000Z']);
  });

  it('level and event name', () => {
    expect(levelOf({ parameter: [{ valueName: 'awareness_level', value: '3; orange; Severe' }] })).toBe('orange');
    expect(levelOf({ severity: 'Extreme' })).toBe('red');
    expect(levelOf({ parameter: [{ valueName: 'awareness_level', value: '1; green; Minor' }], severity: 'Minor' })).toBeNull();
    expect(eventName('Výstraha pred búrkami')).toBe('Thunderstorms');
    expect(eventName('Výstraha pred snehovými jazykmi')).toBe('Snowdrifts');
    expect(eventName('Výstraha pred vysokými teplotami')).toBe('High temperatures');
    expect(eventName('Výstraha pred vetrom')).toBe('Wind');
    expect(eventName('Moderate thunderstorm warning')).toBe('Thunderstorms');
    expect(eventName('Something new', '12; flooding')).toBe('Flooding');
  });

  it('static district list: 79 districts, unique codes', () => {
    expect(SK_REGIONS).toHaveLength(79);
    expect(new Set(SK_REGIONS.map((r) => r.code)).size).toBe(79);
    expect(new Set(SK_REGIONS.map((r) => r.name)).size).toBe(79);
  });
});

describe('WarningsService', () => {
  it('cache 10 min: one call for several renders, then again; User-Agent', async () => {
    const calls: { url: string; ua: string | null }[] = [];
    let now = new Date('2026-11-08T12:00:00Z');
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), ua: new Headers(init?.headers).get('user-agent') });
      return okJson(FEED);
    }) as typeof fetch;
    const s = new WarningsService(fetchFn, () => now, { country: 'slovakia' });
    let updates = 0;
    s.onUpdate = () => updates++;
    expect(s.data()).toEqual({ items: [], fetchedAt: null });
    s.ensure();
    s.ensure();
    await tick();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ url: 'https://feeds.meteoalarm.org/api/v1/warnings/feeds-slovakia', ua: 'inkhub-server (https://github.com/cpusmsng/inkhub)' });
    expect(updates).toBe(1);
    expect(s.data().items).toHaveLength(3);
    expect(s.data().fetchedAt).toBe('2026-11-08T12:00:00.000Z');
    now = new Date('2026-11-08T12:09:00Z');
    s.ensure();
    await tick();
    expect(calls).toHaveLength(1);
    now = new Date('2026-11-08T12:11:00Z');
    s.ensure();
    await tick();
    expect(calls).toHaveLength(2);
  });

  it('data() hides warnings that have expired meanwhile; cacheKey changes when a warning starts', async () => {
    let now = new Date('2026-11-08T12:00:00Z');
    const s = new WarningsService((async () => okJson(FEED)) as typeof fetch, () => now, { country: 'slovakia' });
    await s.refresh();
    const k1 = s.cacheKey();
    now = new Date('2026-11-09T02:00:00Z');
    const k2 = s.cacheKey();
    expect(k2).not.toBe(k1);
    now = new Date('2026-11-09T08:00:00Z');
    expect(s.data().items).toHaveLength(2);
  });

  it('error: one retry, then the next attempt after 2 min at the earliest; the old cache stays', async () => {
    let calls = 0;
    let fail = false;
    let now = new Date('2026-11-08T12:00:00Z');
    const fetchFn = (async () => {
      calls++;
      return fail ? new Response('nope', { status: 503 }) : okJson(FEED);
    }) as typeof fetch;
    const s = new WarningsService(fetchFn, () => now, { country: 'slovakia' });
    await s.refresh();
    expect(calls).toBe(1);
    fail = true;
    now = new Date('2026-11-08T12:20:00Z');
    s.ensure();
    await tick(700);
    expect(calls).toBe(3); // attempt + one retry
    expect(s.data().items).toHaveLength(3);
    s.ensure();
    await tick();
    expect(calls).toBe(3);
    now = new Date('2026-11-08T12:23:00Z');
    s.ensure();
    await tick(700);
    expect(calls).toBe(5);
  });

  it('an unexpected response is not stored', async () => {
    const s = new WarningsService((async () => okJson({ error: 'x' })) as typeof fetch, () => NOW, { country: 'slovakia' });
    await s.refresh();
    expect(s.has()).toBe(false);
  });

  it('regions(): codes from the feed fix the static list (Rožňava SK124)', async () => {
    const s = new WarningsService((async () => okJson(FEED)) as typeof fetch, () => NOW, { country: 'slovakia' });
    expect(s.regions().find((r) => r.name === 'Rožňava')?.code).toBe('SK124');
    const feed = clone();
    const a = feed.warnings![0]!.alert!;
    for (const i of a.info!) i.area = [{ areaDesc: 'Senec', geocode: [{ valueName: 'EMMA_ID', value: 'SK999' }] }];
    const s2 = new WarningsService((async () => okJson(feed)) as typeof fetch, () => NOW, { country: 'slovakia' });
    await s2.refresh();
    const regs = s2.regions();
    expect(regs.filter((r) => r.name === 'Senec')).toEqual([{ code: 'SK999', name: 'Senec' }]);
    expect(regs).toHaveLength(79);
    expect(regs[0]!.name).toBe('Bánovce nad Bebravou'); // Slovak collation (á = a)
  });
});

describe('routes /api/warnings', () => {
  it('regions and data (the first call waits for the download); outage = 502', async () => {
    let fail = false;
    const s = new WarningsService((async () => (fail ? new Response('x', { status: 500 }) : okJson(FEED))) as typeof fetch, () => NOW, { country: 'slovakia' });
    const app = Fastify();
    let guarded = 0;
    warningsRoutes(app, s, async () => void guarded++);
    const regs = await app.inject({ method: 'GET', url: '/api/warnings/regions' });
    expect(regs.statusCode).toBe(200);
    expect(regs.json().regions).toHaveLength(79);
    const d = await app.inject({ method: 'GET', url: '/api/warnings' });
    expect(d.statusCode).toBe(200);
    expect(d.json().items).toHaveLength(3);
    expect(guarded).toBe(2);
    await app.close();

    fail = true;
    const s2 = new WarningsService((async () => new Response('x', { status: 500 })) as typeof fetch, () => NOW, { country: 'slovakia' });
    const app2 = Fastify();
    warningsRoutes(app2, s2, async () => {});
    const e = await app2.inject({ method: 'GET', url: '/api/warnings' });
    expect(e.statusCode).toBe(502);
    await app2.close();
  });
});
