import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Page, type WeatherLocation } from '@inkhub/protocol';
import type { WeatherData } from '@inkhub/render-core';
import { describe, expect, it } from 'vitest';
import { buildTestApp } from './test/auth.js';
import { loadConfig } from './config.js';
import { openDb } from './db/index.js';
import { parseOpenMeteo, WeatherService, type WeatherProvider } from './services/weather.js';

const ORIGIN = 'https://inkhub.example.com';

/** Excerpt of a real Open-Meteo response (Europe/Berlin = UTC+1). */
const OM = {
  utc_offset_seconds: 3600,
  current: { time: '2026-11-08T13:30', temperature_2m: 8, apparent_temperature: 3.8, relative_humidity_2m: 55, precipitation: 0, weather_code: 3, is_day: 1, wind_speed_10m: 13.3, wind_gusts_10m: 28.1, wind_direction_10m: 128, pressure_msl: 1027.3 },
  hourly: {
    time: ['2026-11-08T00:00', '2026-11-08T12:00', '2026-11-09T00:00'],
    temperature_2m: [2, 8, 4],
    precipitation_probability: [0, 10, 40],
    precipitation: [0, 0, 0.2],
    weather_code: [0, 3, 61],
    is_day: [0, 1, 0],
  },
  daily: {
    time: ['2026-11-08', '2026-11-09'],
    weather_code: [3, 61],
    temperature_2m_max: [8.2, 9.2],
    temperature_2m_min: [-0.3, 3],
    precipitation_sum: [0, 1.2],
    precipitation_probability_max: [10, 56],
    sunrise: ['2026-11-08T06:49', '2026-11-09T06:50'],
    sunset: ['2026-11-08T16:21', '2026-11-09T16:20'],
    uv_index_max: [1.5, 1],
    wind_speed_10m_max: [15, 12],
  },
};

describe('Open-Meteo', () => {
  it('converts local times to UTC and computes the average daily temperature', () => {
    const w = parseOpenMeteo(OM, new Date('2026-11-08T12:44:00Z'));
    expect(w.current).toMatchObject({ temp: 8, code: 3, isDay: true, time: '2026-11-08T12:30:00.000Z', windDir: 128 });
    expect(w.hourly[0]!.time).toBe('2026-11-07T23:00:00.000Z');
    expect(w.daily[0]).toMatchObject({ date: '2026-11-08', tmax: 8.2, tmin: -0.3, tavg: 5, sunrise: '2026-11-08T05:49:00.000Z' });
    expect(w.daily[1]!.tavg).toBe(4);
  });

  it('cache per location: one call for several pages, again after 15 min', async () => {
    let calls = 0;
    let now = new Date('2026-11-08T12:00:00Z');
    const provider: WeatherProvider = { name: 'fake', fetch: async () => (calls++, parseOpenMeteo(OM, now)) };
    const ws = new WeatherService(provider, fetch, 'Europe/Berlin', () => now);
    const loc = { lat: 51.5074, lon: -0.1278, name: '' };
    ws.ensure(loc);
    ws.ensure({ ...loc, lat: 51.50741 }); // ~1 m away = the same key
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toBe(1);
    now = new Date('2026-11-08T12:16:00Z');
    ws.ensure(loc);
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toBe(2);
  });
});

describe('weather widget', () => {
  it('"loading" first, a new frame after the data arrives; a provider outage does not break rendering', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const provider: WeatherProvider = {
      name: 'fake',
      fetch: async (_loc: WeatherLocation): Promise<WeatherData> => {
        calls++;
        await gate;
        return parseOpenMeteo(OM, new Date());
      },
    };
    const config = loadConfig({ NODE_ENV: 'test', SERVICE_URL: ORIGIN, DATA_DIR: mkdtempSync(join(tmpdir(), 'inkhub-w-')) });
    const built = await buildTestApp({ config, db: openDb(':memory:'), logger: false, weatherProvider: provider });
    const page = Page.parse({ id: 'p', name: 'Weather', elements: [{ id: 'w', type: 'weather', x: 0, y: 0, w: 800, h: 480, props: { preset: 'days5', location: { lat: 51.5074, lon: -0.1278, name: 'London' } } }] });
    const loading = built.display.renderPreview(page).etag;
    expect(calls).toBe(1);
    release();
    await new Promise((r) => setTimeout(r, 20));
    const ready = built.display.renderPreview(page).etag;
    expect(ready).not.toBe(loading);
    // the next render comes from the cache
    built.display.renderPreview(page);
    expect(calls).toBe(1);
    await built.app.close();
  });

  it('Open-Meteo outage: rendering shows "loading" and retries only after 2 min', async () => {
    let calls = 0;
    let now = new Date('2026-11-08T12:00:00Z');
    const provider: WeatherProvider = { name: 'fake', fetch: async () => (calls++, Promise.reject(new Error('503'))) };
    const ws = new WeatherService(provider, fetch, 'Europe/Berlin', () => now);
    const loc = { lat: 51.5, lon: -0.1, name: '' };
    ws.ensure(loc);
    await new Promise((r) => setTimeout(r, 10));
    ws.ensure(loc);
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toBe(1);
    expect(ws.peek(loc)).toBeNull();
    now = new Date('2026-11-08T12:03:00Z');
    ws.ensure(loc);
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toBe(2);
  });
});

describe('exploding the weather widget into elements (editor)', () => {
  it('returns texts and icons bound to the source; render with bindings = render of the widget', async () => {
    // fixed time: the OM fixture has days from 8 Nov; with the real time "days.1" would not exist
    const fixed = new Date('2026-11-08T12:00:00Z');
    const provider: WeatherProvider = { name: 'fake', fetch: async () => parseOpenMeteo(OM, fixed) };
    const fakeFetch = (async () => new Response('{}', { status: 404 })) as typeof fetch;
    const config = loadConfig({ NODE_ENV: 'test', SERVICE_URL: ORIGIN, DATA_DIR: mkdtempSync(join(tmpdir(), 'inkhub-wx-')) });
    const built = await buildTestApp({ config, db: openDb(':memory:'), logger: false, weatherProvider: provider, fetchFn: fakeFetch, now: () => fixed });
    const loc = { lat: 51.5074, lon: -0.1278, name: 'London' };
    const element = { id: 'w', type: 'weather', x: 0, y: 0, w: 800, h: 480, props: { preset: 'today_tomorrow', location: loc } };
    const r = await built.app.inject({ method: 'POST', url: '/api/editor/explode-weather', headers: { cookie: 'session=user-session', origin: ORIGIN }, payload: { element, src: 'weather' } });
    expect(r.statusCode).toBe(200);
    const els = r.json().elements as { type: string; props: { text?: string; name?: string } }[];
    expect(els.some((e) => e.type === 'icon' && e.props.name === '{{ weather.days.1.code | weather_icon }}')).toBe(true);
    expect(els.some((e) => e.type === 'text' && e.props.text === '{{ weather.days.0.max | round }}°')).toBe(true);
    // the server renders bound elements (page source) the same as the original widget
    const widget = built.display.renderPreview(Page.parse({ id: 'a', name: 'a', elements: [element] }));
    const parts = built.display.renderPreview(Page.parse({ id: 'b', name: 'b', elements: els, sources: { weather: { type: 'weather', location: loc } } }));
    expect(Buffer.compare(Buffer.from(parts.frame.data), Buffer.from(widget.frame.data))).toBe(0);
    await built.app.close();
  });
});
