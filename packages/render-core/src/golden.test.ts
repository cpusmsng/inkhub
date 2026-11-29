/**
 * Render golden tests. Each scene is rendered and compared pixel by pixel
 * (tolerance 0, crisp mode) with the PNG in `golden/`. The PNGs are in ideal colors so
 * they can be opened and looked at. After a render change: `pnpm --filter @inkhub/render-core
 * golden:update` and LOOK at the result, do not just measure it.
 */
import { fileURLToPath } from 'node:url';
import { Page, type PageInput } from '@inkhub/protocol';
import { describe, expect, it } from 'vitest';
import type { RasterImage, RenderData } from './data.js';
import { IndexedFrame } from './frame.js';
import { codeTable } from './palette.js';
import { renderPage } from './render.js';
import { boardPage, imagePage, messagePage, stepsPage } from './templates.js';
import { readPngRgba, skiaCanvas, writePng } from './test-utils.js';
import { timeKey } from './datetime.js';

const GOLDEN_DIR = fileURLToPath(new URL('../golden/', import.meta.url));
const UPDATE = import.meta.env.MODE === 'golden';

/** font coverage of Latin diacritics (intentionally non-English) */
const DIACRITICS = 'Žltý kôň úpel ďábelské ódy. ľ ĺ ť ž ň ô ď ŕ ä č š ý á í é ú';

const HEXAGON: [number, number][] = [[0.25, 0], [0.75, 0], [1, 0.5], [0.75, 1], [0.25, 1], [0, 0.5]];
/** five-pointed star: alternating outer and inner radius */
const STAR: [number, number][] = Array.from({ length: 10 }, (_, i) => {
  const a = -Math.PI / 2 + (i * Math.PI) / 5;
  const r = i % 2 === 0 ? 0.5 : 0.2;
  return [0.5 + r * Math.cos(a), 0.5 + r * Math.sin(a)];
});

const scenes: Record<string, PageInput> = {
  shapes: {
    id: 'shapes',
    name: 'Shapes',
    elements: [
      { id: 'r1', type: 'rect', x: 16, y: 16, w: 200, h: 120, style: { fill: 'red' } },
      { id: 'r2', type: 'rect', x: 232, y: 16, w: 200, h: 120, style: { fill: 'yellow', stroke: 'black', strokeWidth: 4, radius: 24 } },
      { id: 'e1', type: 'ellipse', x: 448, y: 16, w: 160, h: 120, style: { fill: 'blue', stroke: 'black', strokeWidth: 2 } },
      { id: 'e2', type: 'ellipse', x: 624, y: 16, w: 120, h: 120, style: { stroke: 'green', strokeWidth: 6 } },
      { id: 'p1', type: 'rect', x: 16, y: 152, w: 120, h: 120, style: { pattern: { kind: 'checker50', fg: 'black', bg: 'white' } } },
      { id: 'p2', type: 'rect', x: 152, y: 152, w: 120, h: 120, style: { pattern: { kind: 'checker25', fg: 'black', bg: 'white' } } },
      { id: 'p3', type: 'rect', x: 288, y: 152, w: 120, h: 120, style: { pattern: { kind: 'hatch', fg: 'blue', bg: 'white' } } },
      { id: 'p4', type: 'rect', x: 424, y: 152, w: 120, h: 120, style: { pattern: { kind: 'dots', fg: 'red', bg: 'yellow' }, stroke: 'black', strokeWidth: 2 } },
      { id: 'rot', type: 'rect', x: 600, y: 170, w: 120, h: 80, rotation: 30, style: { fill: 'green' } },
      { id: 'l1', type: 'line', x: 16, y: 300, w: 768, h: 0, props: { x2: 768, y2: 0 }, style: { stroke: 'black', strokeWidth: 1 } },
      { id: 'l2', type: 'line', x: 16, y: 320, w: 768, h: 0, props: { x2: 768, y2: 0 }, style: { stroke: 'red', strokeWidth: 4, dash: [16, 8] } },
      { id: 'l3', type: 'line', x: 16, y: 340, w: 768, h: 120, props: { x2: 768, y2: 120 }, style: { stroke: 'blue', strokeWidth: 3 } },
      { id: 'hid', type: 'rect', x: 0, y: 0, w: 800, h: 480, hidden: true, style: { fill: 'black' } },
    ],
  },
  text: {
    id: 'text',
    name: 'Text',
    elements: [
      { id: 't1', type: 'text', x: 16, y: 12, w: 768, h: 48, props: { text: DIACRITICS, size: 26 } },
      { id: 't2', type: 'text', x: 16, y: 64, w: 768, h: 48, props: { text: DIACRITICS, size: 26, bold: true, color: 'red' } },
      { id: 't3', type: 'text', x: 16, y: 116, w: 768, h: 48, props: { text: DIACRITICS, size: 26, font: 'DejaVu Serif', italic: true, color: 'blue' } },
      { id: 't4', type: 'text', x: 16, y: 168, w: 768, h: 40, props: { text: 'Mono 0123456789 ľščťž', size: 26, font: 'DejaVu Sans Mono', color: 'green' } },
      {
        id: 't5', type: 'text', x: 16, y: 216, w: 372, h: 120,
        style: { fill: 'yellow', radius: 8 },
        props: { text: 'Centered text, wrapped over several lines', size: 24, align: 'center', valign: 'middle', padding: 8 },
      },
      {
        id: 't6', type: 'text', x: 412, y: 216, w: 372, h: 120,
        style: { stroke: 'black', strokeWidth: 2 },
        props: { text: 'Autoscale: this text has to fit into the box, so the font gets smaller.', size: 88, minSize: 12, autoscale: true, padding: 8 },
      },
      {
        id: 't7', type: 'text', x: 16, y: 352, w: 768, h: 40,
        props: { text: 'A very long line without wrapping that has to be cut off with an ellipsis at the end because it does not fit', size: 28, wrap: false },
      },
      { id: 't8', type: 'text', x: 16, y: 400, w: 768, h: 64, style: { fill: 'black' }, props: { text: 'White text on black', size: 40, color: 'white', align: 'right', valign: 'middle', padding: 12 } },
    ],
  },
  board: {
    id: 'board',
    name: 'Board (one note)',
    elements: [
      { id: 'hdr', type: 'rect', x: 0, y: 0, w: 800, h: 56, style: { fill: 'black' } },
      { id: 'ht', type: 'text', x: 24, y: 0, w: 400, h: 56, props: { text: 'HERMES', size: 30, bold: true, color: 'white', valign: 'middle' } },
      { id: 'hd', type: 'text', x: 400, y: 0, w: 376, h: 56, props: { text: '8 Nov  09:30', size: 24, color: 'white', valign: 'middle', align: 'right' } },
      { id: 'msg', type: 'text', x: 24, y: 84, w: 752, h: 340, props: { text: 'Buy milk and bread, please. Thanks!', size: 88, minSize: 18, autoscale: true, valign: 'middle', lineHeight: 1.32 } },
      { id: 'fl', type: 'line', x: 24, y: 440, w: 752, h: 0, props: { x2: 752, y2: 0 }, style: { stroke: 'black', strokeWidth: 1 } },
      { id: 'ft', type: 'text', x: 24, y: 444, w: 752, h: 32, props: { text: 'from Alex', size: 20, valign: 'middle' } },
      { id: 'ft2', type: 'text', x: 24, y: 444, w: 752, h: 32, props: { text: 'green = done', size: 20, valign: 'middle', align: 'right', color: 'green' } },
    ],
  },
  polygons: {
    id: 'polygons',
    name: 'Polygons',
    elements: [
      { id: 'tri', type: 'polygon', x: 16, y: 16, w: 200, h: 180, style: { fill: 'red' } },
      {
        id: 'hex', type: 'polygon', x: 240, y: 16, w: 220, h: 190,
        props: { points: HEXAGON },
        style: { pattern: { kind: 'checker50', fg: 'black', bg: 'white' }, stroke: 'blue', strokeWidth: 4 },
      },
      { id: 'rot', type: 'polygon', x: 520, y: 36, w: 180, h: 150, rotation: 30, style: { fill: 'green', stroke: 'black', strokeWidth: 2 } },
      {
        id: 'star', type: 'polygon', x: 16, y: 230, w: 240, h: 240,
        props: { points: STAR },
        style: { fill: 'yellow', stroke: 'black', strokeWidth: 3, dash: [12, 6] },
      },
      {
        id: 'arrow', type: 'polygon', x: 300, y: 260, w: 480, h: 180,
        props: { points: [[0, 0.3], [0.65, 0.3], [0.65, 0], [1, 0.5], [0.65, 1], [0.65, 0.7], [0, 0.7]] },
        style: { stroke: 'red', strokeWidth: 6 },
      },
    ],
  },
  portrait: {
    id: 'portrait',
    name: 'Portrait',
    orientation: 'portrait',
    elements: [
      { id: 'top', type: 'rect', x: 0, y: 0, w: 480, h: 80, style: { fill: 'red' } },
      { id: 'tt', type: 'text', x: 0, y: 0, w: 480, h: 80, props: { text: 'TOP', size: 48, bold: true, color: 'white', align: 'center', valign: 'middle' } },
    ],
  },
};

// ── pages with data (board, steps, messages, image) ─────────────────────────
const NOW = new Date('2026-11-08T08:30:00Z');
const TZ = 'Europe/Berlin';
const at = (hhmm: string) => `2026-11-08T${hhmm}:00Z`;
const SAVERS = [
  { id: 'k1', name: 'Anna', color: 'red', balanceCents: 4250, goal: { name: 'Lego fire station', targetCents: 5000 }, level: { n: 3, name: 'Little saver', next: { name: 'Treasurer', atCents: 10000 } }, lifetimeCents: 6250, streakWeeks: 5, badges: [{ key: 'first_coin', name: 'First coin' }, { key: 'streak_4', name: 'A month in a row' }], goalsDone: 1 },
  { id: 'k2', name: 'Ben', color: 'blue', balanceCents: 3000, goal: { name: 'Ball', targetCents: 2500 }, level: { n: 2, name: 'Coin collector', next: { name: 'Little saver', atCents: 5000 } }, lifetimeCents: 3000, streakWeeks: 2, badges: [{ key: 'first_coin', name: 'First coin' }], goalsDone: 0 },
  { id: 'k3', name: 'Dora', color: 'green', balanceCents: 720, goal: null, level: { n: 0, name: 'Seedling', next: { name: 'Piggy', atCents: 1000 } }, lifetimeCents: 720, streakWeeks: 0, badges: [], goalsDone: 0 },
] as const;

/** Synthetic image: a rainbow from left to right, light at the top, dark at the bottom (no binary fixtures). */
function gradient(w: number, h: number): RasterImage {
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const hue = (x / w) * 6;
      const c = [Math.abs(hue - 3) - 1, 2 - Math.abs(hue - 2), 2 - Math.abs(hue - 4)].map((v) => Math.min(1, Math.max(0, v)));
      const v = 1 - y / h;
      const i = (y * w + x) * 4;
      rgba[i] = c[0]! * 255 * v + (1 - v) * 20;
      rgba[i + 1] = c[1]! * 255 * v + (1 - v) * 20;
      rgba[i + 2] = c[2]! * 255 * v + (1 - v) * 20;
      rgba[i + 3] = 255;
    }
  return { width: w, height: h, rgba };
}

const ITEMS = [
  { id: 1, text: 'Buy milk and bread', sender: 'Alex', createdAt: at('07:05') },
  { id: 2, text: 'Pick up the parcel at the post office by 20:00', sender: 'Kate', createdAt: at('07:40') },
  { id: 3, text: 'Training tomorrow at 17:00, take your football boots', sender: 'Cyril', createdAt: at('08:02') },
];

const dataScenes: Record<string, { page: PageInput; data: RenderData }> = {
  'board-empty': { page: boardPage(), data: { now: NOW, timeZone: TZ, board: [] } },
  'board-one': { page: boardPage(), data: { now: NOW, timeZone: TZ, board: [{ id: 7, text: 'Buy milk and bread, please. Thanks!', sender: 'Alex', createdAt: at('07:05') }] } },
  'board-list': { page: boardPage(), data: { now: NOW, timeZone: TZ, board: ITEMS, buttons: { left: 'Weather', right: 'Calendar', green: 'Refresh' } } },
  // savings: jars (goal, reached goal, no goal = toward the next level) and a small widget with bars
  savings: {
    page: { id: 'sp', name: 'Savings', elements: [{ id: 's', type: 'savings', x: 0, y: 0, w: 800, h: 480 }] },
    data: { now: NOW, timeZone: TZ, savings: { kids: SAVERS } },
  },
  ...Object.fromEntries(
    (['coins', 'thermo', 'mountain', 'jar'] as const).map((look) => [
      `savings-${look}`,
      { page: { id: `sp-${look}`, name: `Savings ${look}`, elements: [{ id: 's', type: 'savings', x: 0, y: 0, w: 800, h: 480, props: { look } }] }, data: { now: NOW, timeZone: TZ, savings: { kids: SAVERS } } },
    ]),
  ),
  // a separate widget for each kid (kid selection in the inspector)
  'savings-split': {
    page: {
      id: 'sps',
      name: 'Savings per kid',
      elements: [
        { id: 'a', type: 'savings', x: 0, y: 0, w: 400, h: 480, props: { kids: ['k1'], title: 'Anna' } },
        { id: 'b', type: 'savings', x: 400, y: 0, w: 400, h: 480, props: { kids: ['k2'], look: 'coins', title: 'Ben', accent: 'blue' } },
      ],
    },
    data: { now: NOW, timeZone: TZ, savings: { kids: SAVERS } },
  },
  'savings-bars': {
    page: {
      id: 'spb',
      name: 'Savings small',
      elements: [
        { id: 't', type: 'text', x: 16, y: 16, w: 768, h: 60, props: { text: 'Good morning', size: 44, bold: true } },
        { id: 's', type: 'savings', x: 0, y: 300, w: 800, h: 180, props: { showHeader: false } },
      ],
    },
    data: { now: NOW, timeZone: TZ, savings: { kids: SAVERS } },
  },
  // no header and footer: notes over the whole area
  'board-bare': {
    page: { id: 'nb', name: 'Board', elements: [{ id: 'board', type: 'board', x: 0, y: 0, w: 800, h: 480, props: { showHeader: false, showFooter: false } }] },
    data: { now: NOW, timeZone: TZ, board: ITEMS },
  },
  steps: {
    page: stepsPage(),
    data: {
      now: NOW,
      timeZone: TZ,
      steps: { updatedAt: at('08:15'), people: [{ name: 'Alex', steps: 7421, goal: 13600 }, { name: 'Cyril', steps: 10240, goal: 10000 }, { name: 'Dora', steps: 3200, goal: 8000 }] },
    },
  },
  // no header and "total", with a person whose entry did not arrive this time (as of 07:30)
  'steps-compact': {
    page: { id: 'steps-k', name: 'Steps', elements: [{ id: 'steps', type: 'steps', x: 0, y: 0, w: 680, h: 270, props: { showHeader: false, showTotal: false } }] },
    data: {
      now: NOW,
      timeZone: TZ,
      steps: {
        updatedAt: at('08:15'),
        people: [
          { name: 'Alex', steps: 14615, goal: 13600, updatedAt: at('08:15') },
          { name: 'Anna', steps: 6120, goal: 9000, updatedAt: at('07:30') },
          { name: 'Ben', steps: 4380, goal: 9000, updatedAt: at('08:15') },
        ],
      },
    },
  },
  // small widget with a header (as in the editor on 9 Nov): the rows must not overlap
  'steps-small': {
    page: { id: 'steps-s', name: 'Steps', elements: [{ id: 'steps', type: 'steps', x: 0, y: 0, w: 440, h: 175, props: {} }] },
    data: {
      now: NOW,
      timeZone: TZ,
      steps: {
        updatedAt: at('08:15'),
        people: [
          { name: 'Anna', steps: 0, goal: 8000, updatedAt: at('07:00') },
          { name: 'Ben', steps: 0, goal: 8000, updatedAt: at('07:00') },
          { name: 'Alex', steps: 72, goal: 13940, updatedAt: at('08:15') },
        ],
      },
    },
  },
  // small widget without a header and total: the update time next to the first track, adds no height
  'steps-small-inline': {
    page: { id: 'steps-si', name: 'Steps', elements: [{ id: 'steps', type: 'steps', x: 0, y: 0, w: 440, h: 110, props: { showHeader: false, showTotal: false } }] },
    data: {
      now: NOW,
      timeZone: TZ,
      steps: {
        updatedAt: at('08:15'),
        people: [
          { name: 'Anna', steps: 3120, goal: 8000, updatedAt: at('07:00') },
          { name: 'Ben', steps: 0, goal: 8000, updatedAt: at('08:15') },
          { name: 'Alex', steps: 14200, goal: 13940, updatedAt: at('08:15') },
        ],
      },
    },
  },
  // button hints: a strip at the top (left/right white) and a separate green one at the bottom right
  buttons: {
    page: {
      id: 'tl',
      name: 'Buttons',
      elements: [
        { id: 'b', type: 'buttons', x: 0, y: 0, w: 800, h: 36, style: { fill: 'black' }, props: { color: 'white' } },
        { id: 'g', type: 'buttons', x: 560, y: 430, w: 230, h: 40, props: { keys: 'green', size: 26, color: 'green' } },
        { id: 'n', type: 'buttons', x: 0, y: 200, w: 300, h: 40, props: { keys: 'left_right', arrows: false } },
      ],
    },
    data: { now: NOW, timeZone: TZ, buttons: { left: 'Steps', right: 'Calendar for the whole week', green: 'Refresh' } },
  },
  'message-plain': { page: messagePage({ text: 'Dinner is ready', author: 'Alex' }, NOW, TZ), data: { now: NOW, timeZone: TZ } },
  'message-important': {
    page: messagePage({ text: "Don't forget to close the garage!", template: 'important', author: 'Hermes' }, NOW, TZ),
    data: { now: NOW, timeZone: TZ },
  },
  'message-notice': { page: messagePage({ text: 'No water tomorrow from 8:00 to 12:00', template: 'notice', align: 'left' }, NOW, TZ), data: { now: NOW, timeZone: TZ } },
  'message-reminder': {
    page: messagePage({ text: 'Piano at 16:30', template: 'reminder', color: 'blue', author: 'Kate' }, NOW, TZ),
    data: { now: NOW, timeZone: TZ },
  },
  datetime: {
    page: {
      id: 'datetime',
      name: 'Date and time',
      elements: [
        { id: 'tm', type: 'datetime', x: 16, y: 8, w: 380, h: 110, props: { format: 'time', size: 96, bold: true } },
        { id: 'dt', type: 'datetime', x: 404, y: 8, w: 380, h: 110, props: { format: 'date', size: 44, align: 'right', valign: 'middle', color: 'blue' } },
        { id: 'wd', type: 'datetime', x: 16, y: 124, w: 768, h: 48, props: { format: 'weekday_date', size: 34 } },
        { id: 'lg', type: 'datetime', x: 16, y: 176, w: 768, h: 48, props: { format: 'long', size: 34, font: 'DejaVu Serif', italic: true } },
        {
          id: 'cu', type: 'datetime', x: 16, y: 228, w: 768, h: 56,
          style: { fill: 'black' },
          props: { format: 'custom', pattern: "'Today is' EEEE, d MMMM 'at' HH:mm", size: 30, color: 'white', valign: 'middle', padding: 10 },
        },
        { id: 'xmas', type: 'countdown', x: 16, y: 296, w: 768, h: 56, props: { date: '2026-12-24', template: 'Until Christmas: {n} days', size: 40, bold: true, color: 'red', align: 'center', valign: 'middle' } },
        { id: 'today', type: 'countdown', x: 16, y: 356, w: 380, h: 56, style: { stroke: 'green', strokeWidth: 3 }, props: { date: '2026-11-08', doneText: 'Today is D-day!', size: 32, color: 'green', align: 'center', valign: 'middle' } },
        { id: 'past', type: 'countdown', x: 404, y: 356, w: 380, h: 56, props: { date: '2026-10-01', template: 'Since the holiday: {n} days', size: 28, align: 'right', valign: 'middle' } },
        { id: 'trunc', type: 'datetime', x: 16, y: 420, w: 300, h: 50, rotation: -4, props: { format: 'long', size: 32, valign: 'middle' } },
      ],
    },
    data: { now: NOW, timeZone: TZ },
  },
  'image-cover': {
    page: imagePage('g', { fit: 'cover', dither: 'floyd-steinberg', caption: 'Rainbow · Floyd–Steinberg' }),
    data: { now: NOW, timeZone: TZ, images: new Map([['g', gradient(400, 300)]]) },
  },
  'image-contain-bayer': {
    page: imagePage('g', { fit: 'contain', dither: 'bayer8' }),
    data: { now: NOW, timeZone: TZ, images: new Map([['g', gradient(400, 300)]]) },
  },
};

function toIndexed(png: { width: number; height: number; data: Buffer }): IndexedFrame {
  const t = codeTable('ideal');
  const lookup = new Map<number, number>();
  for (const code of [0, 1, 2, 3, 5, 6]) lookup.set((t[code * 3]! << 16) | (t[code * 3 + 1]! << 8) | t[code * 3 + 2]!, code);
  const f = new IndexedFrame(png.width, png.height);
  for (let i = 0; i < f.data.length; i++) {
    const key = (png.data[i * 4]! << 16) | (png.data[i * 4 + 1]! << 8) | png.data[i * 4 + 2]!;
    f.data[i] = lookup.get(key) ?? 0x0f;
  }
  return f;
}

const allScenes: Record<string, { page: PageInput; data?: RenderData }> = {
  ...Object.fromEntries(Object.entries(scenes).map(([k, page]) => [k, { page }])),
  ...dataScenes,
};

describe('golden', () => {
  for (const [name, { page: input, data }] of Object.entries(allScenes)) {
    it(name, () => {
      const { frame } = renderPage(Page.parse(input), { createCanvas: skiaCanvas, data });
      expect(frame.width).toBe(800);
      expect(frame.height).toBe(480);
      const path = `${GOLDEN_DIR}${name}.png`;
      const golden = readPngRgba(path);
      if (UPDATE || !golden) {
        writePng(path, frame);
        writePng(`${GOLDEN_DIR}perceived/${name}.png`, frame, 'perceived');
        if (!UPDATE) throw new Error(`golden ${name}.png did not exist, created – look at it and run the test again`);
        return;
      }
      const expected = toIndexed(golden);
      let diff = 0;
      for (let i = 0; i < frame.data.length; i++) if (frame.data[i] !== expected.data[i]) diff++;
      expect(diff, `${name}: ${diff} differing pixels`).toBe(0);
    });
  }

  it('the crisp render contains palette codes only', () => {
    const { frame } = renderPage(Page.parse(scenes.text), { createCanvas: skiaCanvas });
    const codes = new Set(frame.data);
    for (const c of codes) expect([0, 1, 2, 3, 5, 6]).toContain(c);
  });

  it('a missing image is reported and the page does not change', () => {
    const page = Page.parse(imagePage('missing', { fit: 'cover', dither: 'none' }));
    const before = JSON.stringify(page);
    const { missingImages } = renderPage(page, { createCanvas: skiaCanvas });
    expect(missingImages).toEqual(['missing']);
    expect(JSON.stringify(page)).toBe(before);
  });

  it('dithering gives palette codes only', () => {
    const { frame } = renderPage(Page.parse(dataScenes['image-cover']!.page), { createCanvas: skiaCanvas, data: dataScenes['image-cover']!.data });
    for (const c of new Set(frame.data)) expect([0, 1, 2, 3, 5, 6]).toContain(c);
  });

  it('date/time is drawn as text and one that does not fit is reported by element id', () => {
    const { page, data } = dataScenes.datetime!;
    const { truncated } = renderPage(Page.parse(page), { createCanvas: skiaCanvas, data });
    expect(truncated).toEqual(['trunc']);
  });

  it('steps: the update time with a date fits even a narrow widget; what does not fit is reported under the widget id', () => {
    const people = [
      { name: 'Anna', steps: 11008, goal: 10000, updatedAt: '2026-11-07T19:40:00Z' },
      { name: 'Ben', steps: 16091, goal: 10000, updatedAt: '2026-11-07T19:40:00Z' },
      { name: 'Alex', steps: 4579, goal: 10000, updatedAt: '2026-11-07T19:40:00Z' },
    ];
    const data = { now: NOW, timeZone: TZ, steps: { updatedAt: '2026-11-07T19:40:00Z', people } };
    const steps = (w: number, h: number) =>
      Page.parse({ id: 'k', name: 'k', elements: [{ id: 'steps', type: 'steps', x: 0, y: 0, w, h, props: { showHeader: false } }] });
    for (const [w, h] of [[330, 170], [380, 180], [440, 200]] as const) expect(renderPage(steps(w, h), { createCanvas: skiaCanvas, data }).truncated).toEqual([]);
    // narrow tall widget: the font shrinks (previously a negative track width → ZodError and a render crash)
    expect(() => renderPage(steps(240, 220), { createCanvas: skiaCanvas, data })).not.toThrow();
    const tiny = renderPage(steps(90, 60), { createCanvas: skiaCanvas, data }).truncated;
    expect(tiny).toEqual(['steps']);
  });

  it('autoscale reports text that does not fit', () => {
    const { truncated } = renderPage(Page.parse(scenes.text), { createCanvas: skiaCanvas });
    expect(truncated).toContain('t7');
    expect(truncated).not.toContain('t6');
  });
});

describe('timeKey', () => {
  const key = (elements: PageInput['elements'], iso: string) => timeKey(Page.parse({ id: 'k', name: 'k', elements }).elements, new Date(iso));
  const dateOnly: PageInput['elements'] = [
    { id: 'd', type: 'datetime', x: 0, y: 0, w: 100, h: 40, props: { format: 'long' } },
    { id: 'c', type: 'countdown', x: 0, y: 40, w: 100, h: 40, props: { date: '2026-12-24' } },
  ];

  it('a date without minutes does not change during the day, it does after midnight in Berlin', () => {
    const morning = key(dateOnly, '2026-11-08T08:30:00Z');
    expect(key(dateOnly, '2026-11-08T09:45:00Z')).toBe(morning);
    // 23:59 in Berlin (UTC+1) is still 8 November
    expect(key(dateOnly, '2026-11-08T22:59:00Z')).toBe(morning);
    // 00:00 in Berlin = 9 November
    const next = key(dateOnly, '2026-11-08T23:00:00Z');
    expect(next).not.toBe(morning);
    expect(next).toContain('Monday 9 November 2026');
    expect(next).toContain('Until Christmas: 45 days');
  });

  it('a pattern with HH:mm changes every minute', () => {
    const els: PageInput['elements'] = [{ id: 't', type: 'datetime', x: 0, y: 0, w: 100, h: 40, props: { format: 'custom', pattern: 'HH:mm' } }];
    const a = key(els, '2026-11-08T08:30:00Z');
    expect(a).toBe('|09:30');
    expect(key(els, '2026-11-08T08:30:59Z')).toBe(a);
    expect(key(els, '2026-11-08T08:31:00Z')).toBe('|09:31');
  });
});

