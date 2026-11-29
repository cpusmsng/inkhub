/**
 * Warnings widget: fixed data (no network), golden scenes and helper functions.
 * Look at the results: golden/warnings-*.png (and golden/perceived/).
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadImage } from '@napi-rs/canvas';
import { Page, type PageInput } from '@inkhub/protocol';
import { describe, expect, it } from 'vitest';
import type { RenderData, WarningItem, WarningsData } from './data.js';
import { codeTable } from './palette.js';
import { renderPage } from './render.js';
import { readPngRgba, skiaCanvas, writePng } from './test-utils.js';
import { WEATHER_ICON_NAMES } from './weather.js';
import { filterWarnings, moreWarningsText, warningIcon, warningTimeText } from './warnings.js';

const GOLDEN_DIR = fileURLToPath(new URL('../golden/', import.meta.url));
const ICON_DIR = fileURLToPath(new URL('../assets/weather/', import.meta.url));
const UPDATE = import.meta.env.MODE === 'golden';
const TZ = 'Europe/Berlin';

const icons = new Map<string, unknown>();
for (const set of ['color', 'inverse'])
  for (const name of WEATHER_ICON_NAMES) icons.set(`${set}/${name}`, await loadImage(readFileSync(`${ICON_DIR}${set}/${name}.svg`)));

/** 8 Nov 2026 13:44 local time */
const NOW = new Date('2026-11-08T12:44:00Z');
const R = (code: string, name: string) => ({ code, name });

const ITEMS: WarningItem[] = [
  {
    id: 'ice',
    level: 'yellow',
    event: 'Icing',
    headline: 'Icing is expected',
    description:
      'In the affected districts icing is expected IN PLACES.\nIcing is a potential hazard for human activities (traffic, walking, infrastructure).',
    onset: '2026-11-09T01:00:00.000Z',
    expires: '2026-11-09T07:00:00.000Z',
    regions: [R('R01', 'Ashford'), R('R02', 'Bexley'), R('R03', 'Camden'), R('R04', 'Dover'), R('R05', 'Ealing'), R('R06', 'Fareham'), R('R07', 'Gosport'), R('R08', 'Harlow'), R('R09', 'Ipswich'), R('R10', 'Kendal'), R('R11', 'Luton'), R('R12', 'Margate'), R('R13', 'Norwich'), R('R14', 'Oxford'), R('R15', 'Preston')],
  },
  {
    id: 'storm',
    level: 'red',
    event: 'Thunderstorms',
    headline: 'Severe thunderstorms are expected',
    description: 'In the affected districts severe thunderstorms are expected with wind gusts over 100 km/h, hail and 30 to 50 mm of rain in a short time.\nA very dangerous phenomenon.',
    onset: '2026-11-08T12:00:00.000Z',
    expires: '2026-11-08T18:00:00.000Z',
    regions: [R('R21', 'Westminster'), R('R22', 'Croydon'), R('R23', 'Bromley'), R('R24', 'Barnet')],
  },
  {
    id: 'wind',
    level: 'orange',
    event: 'Wind on mountains',
    headline: 'Wind gusts of up to 37 m/s are expected in the mountains',
    description: 'In the affected districts wind is expected in the mountains IN PLACES, with gusts reaching 30 - 37 m/s (110 - 135 km/h), i.e. up to a storm.',
    onset: '2026-11-09T05:00:00.000Z',
    expires: '2026-11-09T17:00:00.000Z',
    regions: [R('R31', 'Keswick'), R('R32', 'Ambleside'), R('R33', 'Penrith')],
  },
  {
    id: 'fog',
    level: 'yellow',
    event: 'Fog',
    headline: 'Dense fog is expected',
    description: 'In the Fareham district dense fog is expected with visibility below 100 m.',
    onset: '2026-11-08T22:00:00.000Z',
    expires: '2026-11-09T09:00:00.000Z',
    regions: [R('R06', 'Fareham')],
  },
  {
    id: 'old',
    level: 'red',
    event: 'Rain',
    headline: 'no longer valid',
    description: '',
    onset: '2026-11-07T10:00:00.000Z',
    expires: '2026-11-08T10:00:00.000Z',
    regions: [R('R06', 'Fareham')],
  },
];
const WARN: WarningsData = { items: ITEMS.filter((i) => i.id !== 'fog'), fetchedAt: '2026-11-08T12:40:00.000Z' };
const data: RenderData = { now: NOW, timeZone: TZ, warnings: WARN, icons };

const scenes: Record<string, { page: PageInput; data: RenderData }> = {
  'warnings-list': {
    data,
    page: {
      id: 'wl',
      name: 'Warnings',
      elements: [
        { id: 'a', type: 'warnings', x: 0, y: 0, w: 800, h: 300, props: {} },
        // Fareham district without a description (2 warnings, compact)
        {
          id: 'b',
          type: 'warnings',
          x: 0,
          y: 312,
          w: 800,
          h: 168,
          props: { region: { code: 'R06', name: 'Fareham' }, showDescription: false },
        },
      ],
    },
  },
  'warnings-empty': {
    data,
    page: {
      id: 'we',
      name: 'No warnings',
      elements: [
        // small box without a header: nothing from level 3 in Fareham
        { id: 'a', type: 'warnings', x: 16, y: 16, w: 360, h: 96, props: { region: { code: 'R06', name: 'Fareham' }, minLevel: 'red' } },
        // larger box with a header, inverse
        { id: 'b', type: 'warnings', x: 400, y: 16, w: 384, h: 180, style: { fill: 'black' }, props: { region: { code: 'R41', name: 'Leeds' }, color: 'white', emptyText: 'No warnings' } },
        // overflow: small box, 4 warnings for the whole country
        { id: 'c', type: 'warnings', x: 16, y: 216, w: 768, h: 248, style: { stroke: 'black', strokeWidth: 2 }, props: { showDescription: true } },
      ],
    },
  },
};
// the third box in "empty" has more warnings than fit (overflow "+N more")
scenes['warnings-empty']!.data = { ...data, warnings: { ...WARN, items: [...ITEMS, { ...ITEMS[0]!, id: 'ice2', onset: '2026-11-10T01:00:00.000Z', expires: '2026-11-10T07:00:00.000Z' }] } };

describe('warnings', () => {
  it('validity time in Europe/Berlin', () => {
    expect(warningTimeText(ITEMS[1]!, NOW, TZ)).toBe('valid until 19:00');
    expect(warningTimeText(ITEMS[0]!, NOW, TZ)).toBe('from tomorrow 2:00 until 8:00');
    expect(warningTimeText({ onset: '2026-11-08T15:00:00Z', expires: '2026-11-09T05:00:00Z' }, NOW, TZ)).toBe('from 16:00 until tomorrow 6:00');
    expect(warningTimeText({ onset: '2026-11-10T07:00:00Z', expires: '2026-11-10T14:00:00Z' }, NOW, TZ)).toBe('from Tuesday 8:00 until 15:00');
    expect(warningTimeText({ onset: '2026-11-20T07:00:00Z', expires: null }, NOW, TZ)).toBe('from 20 Nov 8:00');
    expect(warningTimeText({ onset: null, expires: null }, NOW, TZ)).toBe('in effect');
  });

  it('filter: region (code or name), level, expired; order from red', () => {
    const all = filterWarnings(ITEMS, { code: '', name: 'All regions' }, 'yellow', NOW);
    expect(all.map((i) => i.id)).toEqual(['storm', 'wind', 'fog', 'ice']);
    expect(filterWarnings(ITEMS, { code: 'R06', name: 'Fareham' }, 'yellow', NOW).map((i) => i.id)).toEqual(['fog', 'ice']);
    // wrong code from the static list, but the district name matches
    expect(filterWarnings(ITEMS, { code: 'R99', name: 'Kendal' }, 'yellow', NOW).map((i) => i.id)).toEqual(['ice']);
    expect(filterWarnings(ITEMS, { code: '', name: '' }, 'orange', NOW).map((i) => i.id)).toEqual(['storm', 'wind']);
  });

  it('helper texts and icons', () => {
    expect([1, 2, 4, 5].map(moreWarningsText)).toEqual(['+1 more warning', '+2 more warnings', '+4 more warnings', '+5 more warnings']);
    expect(warningIcon('Wind on mountains')).toBe('wind');
    expect(warningIcon('Icing')).toBe('sleet');
    expect(warningIcon('Fires')).toBeNull();
    for (const e of ['Thunderstorms', 'Hail', 'Snow', 'Fog', 'High temperatures', 'Flooding', 'Rain', 'Avalanches']) expect(WEATHER_ICON_NAMES).toContain(warningIcon(e));
  });

  for (const [name, s] of Object.entries(scenes)) {
    it(`golden ${name}`, () => {
      const { frame, truncated } = renderPage(Page.parse(s.page), { createCanvas: skiaCanvas, data: s.data });
      void truncated;
      for (const c of new Set(frame.data)) expect([0, 1, 2, 3, 5, 6]).toContain(c);
      const path = `${GOLDEN_DIR}${name}.png`;
      const golden = readPngRgba(path);
      if (UPDATE || !golden) {
        writePng(path, frame);
        writePng(`${GOLDEN_DIR}perceived/${name}.png`, frame, 'perceived');
        if (!UPDATE) throw new Error(`golden ${name}.png did not exist, created – look at it`);
        return;
      }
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

  it('without data "Loading weather warnings…", does not crash without icons', () => {
    const page = Page.parse(scenes['warnings-list']!.page);
    const loading = renderPage(page, { createCanvas: skiaCanvas, data: { now: NOW, timeZone: TZ } });
    expect(loading.frame.data.some((c) => c === 0)).toBe(true);
    const notYet = renderPage(page, { createCanvas: skiaCanvas, data: { now: NOW, timeZone: TZ, warnings: { items: [], fetchedAt: null } } });
    expect(Buffer.compare(Buffer.from(notYet.frame.data), Buffer.from(loading.frame.data))).toBe(0);
    const noIcons = renderPage(page, { createCanvas: skiaCanvas, data: { now: NOW, timeZone: TZ, warnings: WARN } });
    expect(noIcons.frame.data.some((c) => c === 3)).toBe(true);
  });
});
