import { canvasSize, Element, Page, type ElementInput, type Pattern, type PaletteColor } from '@inkhub/protocol';
import { IDEAL_RGB, PERCEIVED_RGB } from '@inkhub/render-core';

/** Editor helpers over the scene model (packages/protocol/src/scene.ts). */

export type ElementType = Element['type'];
export type Box = { x: number; y: number; w: number; h: number };

const hex = (rgb: readonly [number, number, number]) => '#' + rgb.map((v) => v.toString(16).padStart(2, '0')).join('');

export const COLOR_LABEL: Record<PaletteColor, string> = {
  black: 'black',
  white: 'white',
  yellow: 'yellow',
  red: 'red',
  blue: 'blue',
  green: 'green',
};
export const PALETTE: PaletteColor[] = ['black', 'white', 'yellow', 'red', 'blue', 'green'];

/** The editor canvas draws "perceived" colors (closer to the panel); the color picker shows ideal ones. */
export function colorHex(c: PaletteColor, kind: 'ideal' | 'perceived' = 'perceived'): string {
  return hex(kind === 'ideal' ? IDEAL_RGB[c] : PERCEIVED_RGB[c]);
}

/** 4×4 px pattern tile for Konva fillPatternImage (same rules as render-core). */
const tileCache = new Map<string, HTMLCanvasElement>();
export function patternTile(p: Pattern): HTMLCanvasElement {
  const key = `${p.kind}:${p.fg}:${p.bg}`;
  const hit = tileCache.get(key);
  if (hit) return hit;
  const c = document.createElement('canvas');
  c.width = 4;
  c.height = 4;
  const ctx = c.getContext('2d')!;
  for (let y = 0; y < 4; y++)
    for (let x = 0; x < 4; x++) {
      let fg = false;
      if (p.kind === 'checker50') fg = ((x + y) & 1) === 0;
      else if (p.kind === 'checker25') fg = (x & 1) === 0 && (y & 1) === 0;
      else if (p.kind === 'checker75') fg = !((x & 1) === 1 && (y & 1) === 1);
      else if (p.kind === 'hatch') fg = (x + y) % 4 === 0;
      else if (p.kind === 'hatchBack') fg = (((x - y) % 4) + 4) % 4 === 0;
      else if (p.kind === 'dots') fg = x % 4 === 0 && y % 4 === 0;
      ctx.fillStyle = colorHex(fg ? p.fg : p.bg);
      ctx.fillRect(x, y, 1, 1);
    }
  tileCache.set(key, c);
  return c;
}

let counter = 0;
export function newId(type: string): string {
  counter = (counter + 1) % 10_000;
  return `${type}-${Date.now().toString(36)}${counter.toString(36)}`;
}

export const POLYGON_PRESETS: Record<string, { label: string; points: [number, number][] }> = {
  triangle: { label: 'Triangle', points: [[0.5, 0], [1, 1], [0, 1]] },
  right: { label: 'Right triangle', points: [[0, 0], [1, 1], [0, 1]] },
  diamond: { label: 'Diamond', points: [[0.5, 0], [1, 0.5], [0.5, 1], [0, 0.5]] },
  pentagon: { label: 'Pentagon', points: regular(5) },
  hexagon: { label: 'Hexagon', points: regular(6) },
  star: { label: 'Star', points: star(5) },
  arrow: { label: 'Arrow', points: [[0, 0.3], [0.6, 0.3], [0.6, 0], [1, 0.5], [0.6, 1], [0.6, 0.7], [0, 0.7]] },
};

function regular(n: number): [number, number][] {
  return Array.from({ length: n }, (_, i) => {
    const a = -Math.PI / 2 + (i * 2 * Math.PI) / n;
    return [0.5 + 0.5 * Math.cos(a), 0.5 + 0.5 * Math.sin(a)] as [number, number];
  });
}
function star(n: number): [number, number][] {
  return Array.from({ length: n * 2 }, (_, i) => {
    const a = -Math.PI / 2 + (i * Math.PI) / n;
    const r = i % 2 === 0 ? 0.5 : 0.2;
    return [0.5 + r * Math.cos(a), 0.5 + r * Math.sin(a)] as [number, number];
  });
}

export const ELEMENT_LABEL: Record<ElementType, string> = {
  text: 'Text',
  rect: 'Rectangle',
  ellipse: 'Ellipse',
  line: 'Line',
  polygon: 'Polygon',
  image: 'Image',
  datetime: 'Date and time',
  countdown: 'Day countdown',
  board: 'Board',
  steps: 'Steps',
  savings: 'Savings',
  weather: 'Weather',
  icon: 'Icon',
  warnings: 'Weather warnings',
  calendar: 'Calendar',
  clock: 'Clock',
  qr: 'QR code',
  barcode: 'Barcode',
  chart: 'Chart',
  table: 'Table',
  list: 'List',
  gauge: 'Gauge',
  album: 'Photo album',
  buttons: 'Buttons',
};

/** New element with sensible defaults, placed in the center of the visible area. */
export function createElement(type: ElementType, at: { x: number; y: number }, extra: Partial<ElementInput> = {}): Element {
  const id = newId(type);
  const base = { id, x: Math.round(at.x), y: Math.round(at.y) };
  let input: ElementInput;
  switch (type) {
    case 'text':
      input = { ...base, type, w: 320, h: 64, props: { text: 'Text', size: 40 } };
      break;
    case 'rect':
      input = { ...base, type, w: 200, h: 120, style: { fill: 'yellow', stroke: 'black', strokeWidth: 2 } };
      break;
    case 'ellipse':
      input = { ...base, type, w: 140, h: 140, style: { fill: 'blue' } };
      break;
    case 'line':
      input = { ...base, type, w: 240, h: 0, props: { x2: 240, y2: 0 }, style: { stroke: 'black', strokeWidth: 3 } };
      break;
    case 'polygon':
      input = { ...base, type, w: 160, h: 140, style: { fill: 'red' } };
      break;
    case 'image':
      input = { ...base, type, w: 320, h: 200, props: { imageId: 'img_none', fit: 'cover' }, render: { mode: 'dither', dither: {} } };
      break;
    case 'datetime':
      input = { ...base, type, w: 420, h: 56, props: { size: 36, format: 'weekday_date' } };
      break;
    case 'countdown':
      input = { ...base, type, w: 420, h: 56, props: { size: 32 } };
      break;
    case 'board':
      input = { ...base, x: 0, y: 0, type, w: 800, h: 480 };
      break;
    case 'steps':
      input = { ...base, x: 0, y: 0, type, w: 800, h: 480 };
      break;
    case 'savings':
      input = { ...base, x: 0, y: 0, type, w: 800, h: 480 };
      break;
    case 'weather':
      input = { ...base, type, w: 480, h: 240 };
      break;
    case 'icon':
      input = { ...base, type, w: 96, h: 96, props: { name: 'clear-day' } };
      break;
    case 'warnings':
      input = { ...base, type, w: 520, h: 160 };
      break;
    case 'calendar':
      input = { ...base, type, w: 480, h: 320 };
      break;
    case 'clock':
      input = { ...base, type, w: 240, h: 240, style: { fill: 'white' } };
      break;
    case 'qr':
      input = { ...base, type, w: 200, h: 200 };
      break;
    case 'barcode':
      input = { ...base, type, w: 360, h: 120 };
      break;
    case 'chart':
      input = { ...base, type, w: 480, h: 240 };
      break;
    case 'table':
      input = { ...base, type, w: 560, h: 240 };
      break;
    case 'list':
      input = { ...base, type, w: 400, h: 200 };
      break;
    case 'gauge':
      input = { ...base, type, w: 240, h: 200 };
      break;
    case 'album':
      input = { ...base, type, w: 400, h: 300, render: { mode: 'dither', dither: {} } };
      break;
    case 'buttons':
      // strip at the top, under the physical buttons
      input = { ...base, x: 0, y: 0, type, w: 800, h: 36 };
      break;
  }
  return Element.parse({ ...input, ...extra });
}

/** Element bounds without rotation (line: bounding box of the end points). */
export function boxOf(el: Element): Box {
  if (el.type === 'line') {
    const xs = [el.x + el.props.x1, el.x + el.props.x2];
    const ys = [el.y + el.props.y1, el.y + el.props.y2];
    const x = Math.min(...xs), y = Math.min(...ys);
    return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
  }
  return { x: el.x, y: el.y, w: el.w, h: el.h };
}

/** Bounds after rotation around the center (same as render-core). */
export function rotatedBox(el: Element): Box {
  const b = boxOf(el);
  if (!el.rotation || el.type === 'line') return b;
  const cx = el.x + el.w / 2, cy = el.y + el.h / 2;
  const a = (el.rotation * Math.PI) / 180;
  const pts = [[b.x, b.y], [b.x + b.w, b.y], [b.x, b.y + b.h], [b.x + b.w, b.y + b.h]].map(([x, y]) => [
    cx + (x! - cx) * Math.cos(a) - (y! - cy) * Math.sin(a),
    cy + (x! - cx) * Math.sin(a) + (y! - cy) * Math.cos(a),
  ]);
  const xs = pts.map((p) => p[0]!), ys = pts.map((p) => p[1]!);
  return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
}

export function unionBox(boxes: Box[]): Box | null {
  if (!boxes.length) return null;
  const x = Math.min(...boxes.map((b) => b.x)), y = Math.min(...boxes.map((b) => b.y));
  const r = Math.max(...boxes.map((b) => b.x + b.w)), bt = Math.max(...boxes.map((b) => b.y + b.h));
  return { x, y, w: r - x, h: bt - y };
}

export function intersects(a: Box, b: Box): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

/** Move an element (line coordinates are relative to x,y, so x,y is enough). */
export function moved(el: Element, dx: number, dy: number): Element {
  return { ...el, x: el.x + dx, y: el.y + dy };
}

/** Group-aware selection: clicking a group member selects the whole group (except the entered one). */
export function expandGroups(page: Page, ids: string[], enteredGroup: string | null): string[] {
  const out = new Set<string>();
  for (const id of ids) {
    const el = page.elements.find((e) => e.id === id);
    if (!el) continue;
    if (el.groupId && el.groupId !== enteredGroup) page.elements.filter((e) => e.groupId === el.groupId).forEach((e) => out.add(e.id));
    else out.add(id);
  }
  return [...out];
}

export function emptyPage(id: string, name: string): Page {
  return Page.parse({ id, name });
}

export function pageSize(page: Page) {
  return canvasSize(page);
}

/** "Format" properties for the format painter (style and typography, not content or position). */
export function formatOf(el: Element): { style: Element['style']; typo: Record<string, unknown> | null } {
  const typoKeys = ['font', 'size', 'bold', 'italic', 'color', 'align', 'valign', 'lineHeight', 'padding'];
  const props = el.props as Record<string, unknown>;
  const typo = typoKeys.some((k) => k in props) ? Object.fromEntries(typoKeys.filter((k) => k in props).map((k) => [k, props[k]])) : null;
  return { style: el.style, typo };
}

export function applyFormat(el: Element, f: ReturnType<typeof formatOf>): Element {
  const props = { ...(el.props as Record<string, unknown>) };
  if (f.typo) for (const [k, v] of Object.entries(f.typo)) if (k in props) props[k] = v;
  return Element.parse({ ...el, style: f.style, props });
}
