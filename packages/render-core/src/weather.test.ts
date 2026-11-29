/**
 * Golden tests of the weather widget: fixed data (no network) and the real recolored icons
 * from assets/weather. Look at the results: golden/weather-*.png.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadImage } from '@napi-rs/canvas';
import { Page, type PageInput } from '@inkhub/protocol';
import { describe, expect, it } from 'vitest';
import type { RenderData } from './data.js';
import { codeTable } from './palette.js';
import { renderPage } from './render.js';
import { readPngRgba, skiaCanvas, writePng } from './test-utils.js';
import { explodeWeather, locationKey, WEATHER_ICON_NAMES, weatherIcon, weatherText, weatherVars, type WeatherData } from './weather.js';
import { resolveTemplate } from './bindings.js';

const GOLDEN_DIR = fileURLToPath(new URL('../golden/', import.meta.url));
const ICON_DIR = fileURLToPath(new URL('../assets/weather/', import.meta.url));
const UPDATE = import.meta.env.MODE === 'golden';

const icons = new Map<string, unknown>();
for (const set of ['color', 'mono', 'inverse'])
  for (const name of WEATHER_ICON_NAMES) icons.set(`${set}/${name}`, await loadImage(readFileSync(`${ICON_DIR}${set}/${name}.svg`)));

const LOC = { lat: 51.5074, lon: -0.1278, name: 'London' };
const NOW = new Date('2026-11-08T12:44:00Z');
// precipitation, sunrise/sunset and wind are shown only by the new day rows (the old goldens do not have them enabled)
const day = (date: string, code: number, tmax: number, tmin: number, prob: number) => ({
  date, code, tmax, tmin, tavg: (tmax + tmin) / 2, precipSum: prob / 20, precipProbMax: prob,
  sunrise: `${date}T05:52:00.000Z`, sunset: `${date}T15:21:00.000Z`, uvMax: 1, windMax: 10 + prob / 10,
});
const WX: WeatherData = {
  current: { time: '2026-11-08T12:30:00.000Z', temp: 8.4, apparent: 4.3, humidity: 54, precip: 0, code: 2, isDay: true, wind: 13.2, gust: 28, windDir: 125, pressure: 1027 },
  hourly: Array.from({ length: 24 }, (_, i) => ({
    time: new Date(Date.UTC(2026, 10, 8, 11 + i)).toISOString(),
    temp: 8 - i * 0.4,
    precipProb: i * 4,
    precip: 0,
    code: [2, 2, 3, 3, 61, 63, 61, 3, 45, 45][i % 10]!,
    isDay: 11 + i < 16,
  })),
  daily: [day('2026-11-08', 2, 8.2, -0.3, 0), day('2026-11-09', 3, 9.2, 3, 0), day('2026-11-10', 61, 7.6, 1.7, 56), day('2026-11-11', 71, 2.5, -2.8, 70), day('2026-11-12', 95, 13.5, 6.3, 80), day('2026-11-13', 80, 16.2, 3.4, 71), day('2026-11-14', 0, 6.9, -0.2, 0)],
  fetchedAt: '2026-11-08T12:44:00.000Z',
  source: 'Open-Meteo',
};
const data: RenderData = { now: NOW, timeZone: 'Europe/Berlin', weather: new Map([[locationKey(LOC), WX]]), icons };

const scenes: Record<string, PageInput> = {
  'weather-current': { id: 'w1', name: 'Current', elements: [{ id: 'w', type: 'weather', x: 0, y: 0, w: 800, h: 480, props: { preset: 'current', location: LOC, showSource: true } }] },
  'weather-days': {
    id: 'w2',
    name: '5 days and compact',
    elements: [
      { id: 'a', type: 'weather', x: 0, y: 0, w: 800, h: 300, props: { preset: 'days5', location: LOC, accent: 'red' } },
      { id: 'b', type: 'weather', x: 0, y: 312, w: 380, h: 160, props: { preset: 'compact', location: LOC, iconSet: 'mono', showLocation: false } },
      { id: 'c', type: 'weather', x: 400, y: 312, w: 400, h: 160, style: { fill: 'black' }, props: { preset: 'today_tomorrow', location: LOC, iconSet: 'inverse', color: 'white', accent: 'yellow', showLocation: false } },
    ],
  },
  // choice of fields: 3 days with temperature only, current with temperature and icon only (no wind and details)
  'weather-fields': {
    id: 'w4',
    name: 'Choice of fields',
    elements: [
      {
        id: 'a', type: 'weather', x: 0, y: 0, w: 520, h: 480,
        props: { preset: 'days5', days: 3, location: LOC, showLocation: false, fields: { icon: true, temp: true, description: false, minmax: false, apparent: false, wind: false, humidity: false, precipProb: false, dayLabel: true } },
      },
      {
        id: 'b', type: 'weather', x: 528, y: 0, w: 272, h: 240,
        props: { preset: 'current', location: LOC, showLocation: false, fields: { icon: true, temp: true, description: false, minmax: false, apparent: false, wind: false, humidity: false, precipProb: false, dayLabel: true } },
      },
      {
        id: 'c', type: 'weather', x: 528, y: 240, w: 272, h: 240,
        props: { preset: 'current', location: LOC, accent: 'red', fields: { icon: false, temp: true, description: true, minmax: true, apparent: false, wind: false, humidity: true, precipProb: false, dayLabel: true } },
      },
    ],
  },
  'weather-hourly': { id: 'w3', name: 'Hourly', elements: [{ id: 'w', type: 'weather', x: 0, y: 0, w: 800, h: 480, props: { preset: 'hourly', location: LOC } }] },
  // each day separately: today all the new rows, tomorrow hidden, the day after only day/description/max, the next like the others
  'weather-perday': {
    id: 'w5',
    name: 'Days separately',
    elements: [
      {
        id: 'a', type: 'weather', x: 0, y: 0, w: 800, h: 480,
        props: {
          preset: 'days5', days: 4, location: LOC, accent: 'red',
          dayConfig: [
            { mode: 'custom', rows: ['label', 'icon', 'max', 'min', 'avg', 'precipSum', 'wind', 'sunrise', 'sunset', 'uv'] },
            { mode: 'hidden' },
            { mode: 'custom', rows: ['label', 'desc', 'max'] },
          ],
        },
      },
    ],
  },
};

const render = (input: PageInput, d: RenderData = data) => renderPage(Page.parse(input), { createCanvas: skiaCanvas, data: d }).frame;
type WeatherInput = Extract<PageInput['elements'] extends (infer E)[] | undefined ? E : never, { type: 'weather' }>;
/** Expands the widget into elements with bindings to the source `weather` (like the editor "Expand into elements"). */
function exploded(el: WeatherInput): PageInput {
  const page = Page.parse({ id: 'x', name: 'x', elements: [el] });
  const w = page.elements[0] as Extract<Page['elements'][number], { type: 'weather' }>;
  const ctx = skiaCanvas(800, 480).getContext('2d');
  const els = explodeWeather(ctx, w, data, 'weather');
  if (!els) throw new Error('no data');
  return { id: 'x', name: 'x', elements: els, sources: { weather: { type: 'weather', location: w.props.location } } };
}
const vars = { weather: weatherVars(WX, LOC.name, NOW, 'Europe/Berlin') };

describe('weather', () => {
  it('WMO codes: text and day/night icon', () => {
    expect([weatherText(2), weatherIcon(2, true), weatherIcon(2, false)]).toEqual(['Partly cloudy', 'partly-cloudy-day', 'partly-cloudy-night']);
    expect(weatherIcon(65)).toBe('extreme-rain');
    expect(weatherIcon(1234)).toBe('not-available');
  });

  for (const [name, input] of Object.entries(scenes)) {
    it(`golden ${name}`, () => {
      const { frame } = renderPage(Page.parse(input), { createCanvas: skiaCanvas, data });
      for (const c of new Set(frame.data)) expect([0, 1, 2, 3, 5, 6]).toContain(c);
      const path = `${GOLDEN_DIR}${name}.png`;
      const golden = readPngRgba(path);
      if (UPDATE || !golden) {
        writePng(path, frame);
        writePng(`${GOLDEN_DIR}perceived/${name}.png`, frame, 'perceived');
        if (!UPDATE) throw new Error(`golden ${name}.png did not exist, created – look at it`);
        return;
      }
      // comparison via ideal RGB (as in golden.test.ts)
      const t = codeTable('ideal');
      const ideal: Record<number, number> = {};
      for (const code of [0, 1, 2, 3, 5, 6]) ideal[(t[code * 3]! << 16) | (t[code * 3 + 1]! << 8) | t[code * 3 + 2]!] = code;
      let diff = 0;
      for (let i = 0; i < frame.data.length; i++) {
        const key = (golden.data[i * 4]! << 16) | (golden.data[i * 4 + 1]! << 8) | golden.data[i * 4 + 2]!;
        if (frame.data[i] !== ideal[key]) diff++;
      }
      expect(diff, `${name}: ${diff} differing pixels`).toBe(0);
    });
  }

  it('days "like the others" look exactly like without day settings (old pages)', () => {
    const base = scenes['weather-days']!.elements![0] as WeatherInput;
    const same = { ...base, props: { ...base.props, dayConfig: Array.from({ length: 5 }, () => ({ mode: 'same' as const })) } };
    const a = render({ id: 'a', name: 'a', elements: [base] });
    const b = render({ id: 'b', name: 'b', elements: [same] });
    expect(Buffer.compare(Buffer.from(a.data), Buffer.from(b.data))).toBe(0);
  });

  it('binding filters for weather', () => {
    const v = { k: 61, n: 2, day: false, dir: 125 };
    expect(resolveTemplate('{{ k | weather_icon }}|{{ n | weather_icon(day) }}|{{ k | weather_text }}|{{ dir | wind_dir }}|{{ x | weather_icon }}', v)).toBe(
      'rain|partly-cloudy-night|Light rain|SE|not-available',
    );
    const wv = vars.weather as { days: { code: number }[]; hours: { is_day: boolean }[] };
    expect(wv.days[2]!.code).toBe(61);
    expect(typeof wv.hours[0]!.is_day).toBe('boolean');
  });

  // "Expand into elements": elements with bindings look the same as the widget with the same data
  const explodeCases: Record<string, WeatherInput> = {
    current: scenes['weather-current']!.elements![0] as WeatherInput,
    days5: scenes['weather-days']!.elements![0] as WeatherInput,
    compact: scenes['weather-days']!.elements![1] as WeatherInput,
    today_tomorrow: scenes['weather-days']!.elements![2] as WeatherInput,
    fields: scenes['weather-fields']!.elements![2] as WeatherInput,
    hourly: scenes['weather-hourly']!.elements![0] as WeatherInput,
    perday: scenes['weather-perday']!.elements![0] as WeatherInput,
  };
  for (const [name, el] of Object.entries(explodeCases)) {
    it(`expanded widget (${name}) looks the same as the widget`, () => {
      const page = exploded(el);
      const json = JSON.stringify(page.elements);
      // the values are bindings, not baked-in numbers
      expect(json).toContain('{{ weather.');
      expect(json).not.toContain('8°');
      const widget = render({ id: 'w', name: 'w', elements: [el] });
      const parts = render(page, { ...data, vars });
      let diff = 0;
      for (let i = 0; i < widget.data.length; i++) if (widget.data[i] !== parts.data[i]) diff++;
      expect(diff, `${name}: ${diff} differing pixels`).toBe(0);
    });
  }

  it('expanded icons and days change with the data (another code = another icon)', () => {
    const page = exploded(explodeCases.days5!);
    const icons = page.elements!.filter((e) => e.type === 'icon').map((e) => (e.props as { name: string }).name);
    expect(icons[2]).toBe('{{ weather.days.2.code | weather_icon }}');
    const labels = page.elements!.filter((e) => e.type === 'text').map((e) => (e.props as { text: string }).text);
    expect(labels).toContain('Today');
    expect(labels).toContain('{{ weather.days.2.date | date("EEE") }}');
    expect(labels).toContain('{{ weather.days.1.max | round }}°');
  });

  it('expansion is not possible without data', () => {
    const page = Page.parse({ id: 'x', name: 'x', elements: [explodeCases.current] });
    const w = page.elements[0] as Extract<Page['elements'][number], { type: 'weather' }>;
    expect(explodeWeather(skiaCanvas(10, 10).getContext('2d'), w, { now: NOW, timeZone: 'Europe/Berlin' }, 'weather')).toBeNull();
  });

  it('without data it shows "loading" and does not crash', () => {
    const { frame } = renderPage(Page.parse(scenes['weather-current']!), { createCanvas: skiaCanvas, data: { now: NOW, timeZone: 'Europe/Berlin' } });
    expect(frame.data.some((c) => c === 0)).toBe(true);
  });
});
