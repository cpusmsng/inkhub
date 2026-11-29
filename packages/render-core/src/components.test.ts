/**
 * F6 components: clock, QR and barcode, chart, table, list, gauge, album.
 * Golden PNGs in `golden/` (ideal colors) – after a render change run `golden:update` and LOOK at them.
 */
import { fileURLToPath } from 'node:url';
import { Page, type PageInput } from '@inkhub/protocol';
import { describe, expect, it } from 'vitest';
import type { RasterImage, RenderData } from './data.js';
import { codeTable } from './palette.js';
import { renderPage } from './render.js';
import { readPngRgba, skiaCanvas, writePng } from './test-utils.js';
import { CODE128_WIDTHS, code128Values, eanCheckDigit, encodeCode128, encodeEan13, qrMatrix } from './barcode.js';
import { albumImageId, timeKey } from './datetime.js';
import { gaugeColor, usesBindings } from './components.js';

const GOLDEN_DIR = fileURLToPath(new URL('../golden/', import.meta.url));
const UPDATE = import.meta.env.MODE === 'golden';
const TZ = 'Europe/Berlin';
// 10:08:42 in Berlin (the classic hand position)
const NOW = new Date('2026-11-08T09:08:42Z');

const hours = Array.from({ length: 24 }, (_, i) => ({
  time: new Date(Date.UTC(2026, 10, 8, 9 + i)).toISOString(),
  temperature: Math.round((6 + 5 * Math.sin((i - 3) / 3.5) - (i > 14 ? (i - 14) * 0.9 : 0)) * 10) / 10,
  precip_prob: [0, 0, 5, 10, 30, 60, 80, 70, 40, 20, 10, 5][i % 12],
}));

const VARS: Record<string, unknown> = {
  time: { date: '8 Nov 2026', clock: '10:08' },
  weather: { temperature: 7.4, hours },
  device: { battery: 76, temperature: 22.5, humidity: 48 },
  calendar: {
    events: [
      { title: 'Football training', start: '2026-11-08T16:00:00Z', location: 'City Sports Hall' },
      { title: 'Dinner at the grandparents with a long title that does not fit', start: '2026-11-08T18:30:00Z', location: null },
      { title: 'Dentist', start: '2026-11-09T07:15:00Z', location: 'Health center' },
      { title: 'Piano', start: '2026-11-10T15:30:00Z', location: 'Music school' },
      { title: 'Trash pickup', start: '2026-11-11T06:00:00Z', location: null },
    ],
  },
  board: {
    notes: [
      { text: 'Buy milk and bread', author: 'Alex', time: '2026-11-08T07:05:00Z' },
      { text: 'Pick up the parcel at the post office by 20:00', author: 'Kate', time: '2026-11-08T07:40:00Z' },
      { text: 'Training tomorrow at 17:00, take your football boots', author: 'Cyril', time: '2026-11-08T08:02:00Z' },
    ],
  },
  shopping: ['milk', 'bread', 'butter', 'apples', 'coffee'],
};

function gradient(w: number, h: number): RasterImage {
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      rgba[i] = (x / w) * 255;
      rgba[i + 1] = (y / h) * 255;
      rgba[i + 2] = 160;
      rgba[i + 3] = 255;
    }
  return { width: w, height: h, rgba };
}

const DATA: RenderData = { now: NOW, timeZone: TZ, vars: VARS, images: new Map([['g', gradient(320, 240)]]) };

const scenes: Record<string, PageInput> = {
  'f6-clock': {
    id: 'clock',
    name: 'Clock',
    elements: [
      { id: 'c1', type: 'clock', x: 16, y: 16, w: 300, h: 300, style: { fill: 'white' } },
      { id: 'c2', type: 'clock', x: 340, y: 16, w: 200, h: 200, style: { fill: 'yellow' }, props: { face: 'minimal', numerals: 'none', hourHand: 'blue', minuteHand: 'blue' } },
      { id: 'c3', type: 'clock', x: 560, y: 16, w: 224, h: 224, props: { face: 'bold', numerals: 'quarters', showSeconds: true, hourHand: 'black', minuteHand: 'black', secondHand: 'red' } },
      { id: 'c4', type: 'clock', x: 340, y: 240, w: 220, h: 220, style: { fill: 'black' }, props: { dialColor: 'white', hourHand: 'white', minuteHand: 'yellow', ticks: false } },
      { id: 'c5', type: 'clock', x: 600, y: 300, w: 120, h: 120, props: { numerals: 'none' } },
    ],
  },
  'f6-codes': {
    id: 'codes',
    name: 'Codes',
    elements: [
      { id: 'q1', type: 'qr', x: 16, y: 16, w: 220, h: 220, props: { content: 'https://inkhub.example.com' } },
      { id: 'q2', type: 'qr', x: 252, y: 16, w: 220, h: 220, props: { content: 'Grüße {{ time.date }}', ecLevel: 'H', color: 'blue' } },
      { id: 'q3', type: 'qr', x: 488, y: 16, w: 120, h: 120, props: { content: 'WIFI:T:WPA;S:home;P:password123;;', quietZone: 1 } },
      { id: 'q4', type: 'qr', x: 624, y: 16, w: 160, h: 120, props: { content: '' } },
      { id: 'b1', type: 'barcode', x: 16, y: 260, w: 380, h: 110, props: { content: 'EINK-2026' } },
      { id: 'b2', type: 'barcode', x: 412, y: 260, w: 372, h: 110, props: { format: 'ean13', content: '590123412345' } },
      { id: 'b3', type: 'barcode', x: 16, y: 386, w: 380, h: 80, props: { content: '12345678', showText: false, color: 'red' } },
      { id: 'b4', type: 'barcode', x: 412, y: 386, w: 372, h: 80, props: { format: 'ean13', content: '5901234123450' } },
    ],
  },
  'f6-chart': {
    id: 'chart',
    name: 'Charts',
    elements: [
      { id: 'g1', type: 'chart', x: 8, y: 8, w: 480, h: 230, props: { kind: 'line', data: 'weather.hours', value: 'temperature', label: 'time | date("H")', limit: 12, showValues: true } },
      { id: 'g2', type: 'chart', x: 496, y: 8, w: 296, h: 230, props: { kind: 'bar', data: 'weather.hours', value: 'precip_prob', label: 'time | date("H")', limit: 12, color: 'blue', max: 100 } },
      { id: 'g3', type: 'chart', x: 8, y: 250, w: 480, h: 220, props: { kind: 'line', limit: 24, color: 'green', lineWidth: 2, fontSize: 14 } },
      { id: 'g4', type: 'chart', x: 496, y: 250, w: 296, h: 90, style: { stroke: 'black', strokeWidth: 1 }, props: { kind: 'sparkline', limit: 24, color: 'red' } },
      { id: 'g5', type: 'chart', x: 496, y: 352, w: 296, h: 118, props: { data: 'nothing.here', fontSize: 18 } },
    ],
  },
  'f6-table-list': {
    id: 'tables',
    name: 'Table and list',
    elements: [
      {
        id: 't1', type: 'table', x: 8, y: 8, w: 784, h: 220,
        props: {
          zebra: 'color', lineColor: null, fontSize: 22,
          columns: [
            { field: 'start | date("EEE d MMM")', header: 'Day', width: 150 },
            { field: 'start | date("HH:mm")', header: 'Time', width: 90, align: 'right' },
            { field: 'title', header: 'Event' },
            { field: 'location | default("–")', header: 'Where', width: 170 },
          ],
        },
      },
      { id: 'l1', type: 'list', x: 8, y: 240, w: 384, h: 140, props: { template: '{{ text }} ({{ author }})', fontSize: 20, lineColor: 'black' } },
      { id: 'l2', type: 'list', x: 408, y: 240, w: 384, h: 230, props: { data: 'shopping', template: '{{ item | upper }}', bullet: 'number', bulletColor: 'blue', zebra: 'dots', zebraColor: 'blue', fontSize: 24 } },
      { id: 'l3', type: 'list', x: 8, y: 392, w: 384, h: 80, props: { data: 'calendar.events', template: '{{ title }}', bullet: 'check', bulletColor: 'green', rowLimit: 2, fontSize: 20 } },
    ],
  },
  'f6-gauge': {
    id: 'gauge',
    name: 'Gauges',
    elements: [
      { id: 'a1', type: 'gauge', x: 8, y: 8, w: 260, h: 220 },
      { id: 'a2', type: 'gauge', x: 276, y: 8, w: 260, h: 220, props: { value: '15', label: 'Low' } },
      { id: 'a3', type: 'gauge', x: 544, y: 8, w: 248, h: 220, props: { value: '{{ weather.temperature }}', min: -20, max: 40, unit: '°C', decimals: 1, label: 'Outside', thresholds: [{ from: -20, color: 'blue' }, { from: 0, color: 'green' }, { from: 25, color: 'red' }], thickness: 14 } },
      { id: 'a4', type: 'gauge', x: 16, y: 250, w: 380, h: 100, props: { shape: 'bar', value: '{{ device.humidity }}', label: 'Humidity' } },
      { id: 'a5', type: 'gauge', x: 412, y: 250, w: 372, h: 100, props: { shape: 'bar', value: '{{ nothing }}', label: 'No data', showMinMax: false } },
      { id: 'a6', type: 'gauge', x: 16, y: 370, w: 140, h: 100, props: { value: '100', label: '' } },
    ],
  },
  'f6-album': {
    id: 'album',
    name: 'Album',
    elements: [
      { id: 'al1', type: 'album', x: 16, y: 16, w: 480, h: 360, props: { images: ['g'] }, render: { mode: 'dither', dither: {} } },
      { id: 'al2', type: 'album', x: 512, y: 16, w: 272, h: 200, props: { images: [] } },
    ],
  },
};

const IDEAL = (() => {
  const t = codeTable('ideal');
  const m = new Map<number, number>();
  for (const code of [0, 1, 2, 3, 5, 6]) m.set((t[code * 3]! << 16) | (t[code * 3 + 1]! << 8) | t[code * 3 + 2]!, code);
  return m;
})();

describe('F6 golden', () => {
  for (const [name, input] of Object.entries(scenes)) {
    it(name, () => {
      const { frame } = renderPage(Page.parse(input), { createCanvas: skiaCanvas, data: DATA });
      for (const c of new Set(frame.data)) expect([0, 1, 2, 3, 5, 6]).toContain(c);
      const path = `${GOLDEN_DIR}${name}.png`;
      const golden = readPngRgba(path);
      if (UPDATE || !golden) {
        writePng(path, frame);
        writePng(`${GOLDEN_DIR}perceived/${name}.png`, frame, 'perceived');
        if (!UPDATE) throw new Error(`golden ${name}.png did not exist, created – look at it`);
        return;
      }
      let diff = 0;
      for (let i = 0; i < frame.data.length; i++) {
        const key = (golden.data[i * 4]! << 16) | (golden.data[i * 4 + 1]! << 8) | golden.data[i * 4 + 2]!;
        if (frame.data[i] !== IDEAL.get(key)) diff++;
      }
      expect(diff, `${name}: ${diff} differing pixels`).toBe(0);
    });
  }

  it('QR modules are whole px (sharp edges, exact number of dark pixels)', () => {
    const page = Page.parse({ id: 'q', name: 'q', elements: [{ id: 'q', type: 'qr', x: 10, y: 10, w: 200, h: 200, props: { content: 'https://inkhub.example.com' } }] });
    const { frame } = renderPage(page, { createCanvas: skiaCanvas, data: DATA });
    const m = qrMatrix('https://inkhub.example.com', 'M')!;
    let dark = 0;
    for (let r = 0; r < m.size; r++) for (let c = 0; c < m.size; c++) if (m.dark(r, c)) dark++;
    const mod = Math.floor(200 / (m.size + 4));
    const black = frame.data.reduce((s, c) => s + (c === 0 ? 1 : 0), 0);
    expect(black).toBe(dark * mod * mod);
  });
});

describe('barcodes', () => {
  it('Code 128 table: every symbol has 11 modules (stop 13)', () => {
    expect(CODE128_WIDTHS).toHaveLength(107);
    CODE128_WIDTHS.forEach((w, i) => expect([...w].reduce((s, d) => s + Number(d), 0), `symbol ${i}`).toBe(i === 106 ? 13 : 11));
    // all patterns are different
    expect(new Set(CODE128_WIDTHS).size).toBe(107);
  });

  it('Code 128: start B, checksum, stop', () => {
    // PJJ123C: 104 + 48·1 + 42·2 + 42·3 + 17·4 + 18·5 + 19·6 + 35·7 = 879, 879 mod 103 = 55
    expect(code128Values('PJJ123C')).toEqual([104, 48, 42, 42, 17, 18, 19, 35, 55]);
    // even number of digits: set C
    expect(code128Values('123456')).toEqual([105, 12, 34, 56, (105 + 12 + 34 * 2 + 56 * 3) % 103]);
    const enc = encodeCode128('Ab')!;
    expect(enc.bits.startsWith('11010010000')).toBe(true);
    expect(enc.bits.endsWith('1100011101011')).toBe(true);
    expect(enc.bits).toHaveLength(11 * 4 + 13);
    // diacritics are stripped, non-ASCII outside Latin = error
    expect(encodeCode128('Crème')!.text).toBe('Creme');
    expect(encodeCode128('😀')).toBeNull();
  });

  it('EAN-13: check digit and 95 modules', () => {
    expect(eanCheckDigit('590123412345')).toBe(7);
    expect(eanCheckDigit('400638133393')).toBe(1);
    const e = encodeEan13('590123412345')!;
    expect(e.text).toBe('5901234123457');
    expect(e.bits).toHaveLength(95);
    expect(e.bits.slice(0, 3)).toBe('101');
    expect(e.bits.slice(45, 50)).toBe('01010');
    expect(encodeEan13('5901234123457')).not.toBeNull();
    expect(encodeEan13('5901234123450')).toBeNull();
    expect(encodeEan13('12345')).toBeNull();
  });

  it('QR: UTF-8 content, content that is too long = null', () => {
    expect(qrMatrix('Grüße ñ €', 'M')!.size).toBeGreaterThanOrEqual(21);
    expect(qrMatrix('x'.repeat(4000), 'H')).toBeNull();
  });
});

describe('time and bindings', () => {
  const els = (input: PageInput['elements']) => Page.parse({ id: 'k', name: 'k', elements: input }).elements;

  it('the clock changes the key once a minute, with seconds every second', () => {
    const clock = els([{ id: 'c', type: 'clock', x: 0, y: 0, w: 100, h: 100 }]);
    expect(timeKey(clock, new Date('2026-11-08T09:08:01Z'))).toBe(timeKey(clock, new Date('2026-11-08T09:08:59Z')));
    expect(timeKey(clock, new Date('2026-11-08T09:08:59Z'))).not.toBe(timeKey(clock, new Date('2026-11-08T09:09:00Z')));
    const sec = els([{ id: 'c', type: 'clock', x: 0, y: 0, w: 100, h: 100, props: { showSeconds: true } }]);
    expect(timeKey(sec, new Date('2026-11-08T09:08:01Z'))).not.toBe(timeKey(sec, new Date('2026-11-08T09:08:02Z')));
  });

  it('album: a window of N minutes in local time, shuffling is deterministic', () => {
    const props = { images: ['a', 'b', 'c'], intervalMin: 60, order: 'sequence' as const };
    const at = (iso: string) => albumImageId(props, new Date(iso), TZ);
    expect(at('2026-11-08T09:00:00Z')).toBe(at('2026-11-08T09:59:00Z'));
    expect(at('2026-11-08T09:59:00Z')).not.toBe(at('2026-11-08T10:00:00Z'));
    const seen = new Set(['2026-11-08T09:00:00Z', '2026-11-08T10:00:00Z', '2026-11-08T11:00:00Z'].map(at));
    expect(seen.size).toBe(3);
    const sh = { ...props, order: 'shuffle' as const };
    const round = ['T09', 'T10', 'T11'].map((h) => albumImageId(sh, new Date(`2026-11-08${h}:00:00Z`), TZ));
    // in one round every photo exactly once, and the same on a repeated calculation
    expect(new Set(round).size).toBe(3);
    expect(['T09', 'T10', 'T11'].map((h) => albumImageId(sh, new Date(`2026-11-08${h}:00:00Z`), TZ))).toEqual(round);
    expect(albumImageId({ ...props, images: [] }, NOW, TZ)).toBeNull();
  });

  it('gauge thresholds and elements with bindings', () => {
    const th = [{ from: 50, color: 'green' as const }, { from: 0, color: 'red' as const }, { from: 20, color: 'yellow' as const }];
    expect([gaugeColor(th, 5, 'black'), gaugeColor(th, 20, 'black'), gaugeColor(th, 99, 'black'), gaugeColor(th, -1, 'black')]).toEqual(['red', 'yellow', 'green', 'black']);
    const [chart, qr, qrPlain] = els([
      { id: 'a', type: 'chart', x: 0, y: 0, w: 10, h: 10 },
      { id: 'b', type: 'qr', x: 0, y: 0, w: 10, h: 10, props: { content: '{{ time.date }}' } },
      { id: 'c', type: 'qr', x: 0, y: 0, w: 10, h: 10 },
    ]);
    expect([usesBindings(chart!), usesBindings(qr!), usesBindings(qrPlain!)]).toEqual([true, true, false]);
  });
});
