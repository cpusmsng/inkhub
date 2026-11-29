import type { Element, ElementInput, FontFamily, PaletteColor, Pattern, Style } from '@inkhub/protocol';
import type { Ctx2D } from './canvas.js';
import type { RenderData } from './data.js';
import { evalExpression, resolveTemplate, stringify, type Vars } from './bindings.js';
import { albumImageId, clockTime } from './datetime.js';
import { encodeBarcode, qrMatrix } from './barcode.js';
import { fontString } from './text.js';

/**
 * F6 components (parity with SenseCraft): analog clock, QR and barcode,
 * chart, table, list, gauge and photo album. Like the other widgets they are expanded into
 * basic elements (text, rect, line, ellipse, polygon, image) before rendering, so they go
 * through the same crisp render. They take data from the bindings (`RenderData.vars`) computed by the server.
 */

type Box = { x: number; y: number; w: number; h: number };
type El<T extends Element['type']> = Extract<Element, { type: T }>;

let seq = 0;
const nid = (p: string) => `f6~${p}${(seq = (seq + 1) % 1e6)}`;

const DARK: ReadonlySet<PaletteColor> = new Set(['black', 'red', 'blue', 'green']);
/** readable text color on the given background */
const onFill = (fill: PaletteColor): PaletteColor => (DARK.has(fill) ? 'white' : 'black');
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

interface TextOpts {
  size: number;
  color: PaletteColor;
  font: FontFamily;
  bold?: boolean;
  align?: 'left' | 'center' | 'right';
  valign?: 'top' | 'middle' | 'bottom';
  autoscale?: boolean;
  minSize?: number;
}

function txt(b: Box, text: string, o: TextOpts): ElementInput {
  const size = Math.max(6, Math.round(o.size));
  return {
    id: nid('t'),
    type: 'text',
    ...b,
    props: {
      text,
      font: o.font,
      size,
      // tiny font in bold, otherwise it falls apart on the panel after thresholding
      bold: (o.bold ?? false) || size < 13,
      color: o.color,
      align: o.align ?? 'left',
      valign: o.valign ?? 'middle',
      lineHeight: 1.2,
      wrap: !!o.autoscale,
      autoscale: o.autoscale ?? false,
      minSize: Math.min(size, Math.max(6, Math.round(o.minSize ?? 10))),
      ellipsis: true,
    },
  };
}

function rect(b: Box, style: Partial<Style>): ElementInput {
  return { id: nid('r'), type: 'rect', ...b, style };
}

function ellipse(cx: number, cy: number, r: number, style: Partial<Style>): ElementInput {
  return { id: nid('e'), type: 'ellipse', x: cx - r, y: cy - r, w: 2 * r, h: 2 * r, style };
}

function line(x1: number, y1: number, x2: number, y2: number, color: PaletteColor, width: number, dash: number[] | null = null): ElementInput {
  return { id: nid('l'), type: 'line', x: x1, y: y1, w: Math.abs(x2 - x1), h: Math.abs(y2 - y1), props: { x1: 0, y1: 0, x2: x2 - x1, y2: y2 - y1 }, style: { stroke: color, strokeWidth: width, dash } };
}

/** Polygon from absolute points (the polygon element has points 0–1 in its box). */
function polygon(pts: [number, number][], style: Partial<Style>): ElementInput {
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  const x = Math.min(...xs), y = Math.min(...ys);
  const w = Math.max(1e-3, Math.max(...xs) - x), h = Math.max(1e-3, Math.max(...ys) - y);
  return { id: nid('p'), type: 'polygon', x, y, w, h, props: { points: pts.map(([px, py]) => [clamp((px - x) / w, 0, 1), clamp((py - y) / h, 0, 1)] as [number, number]) }, style };
}

/** Widget background and outline from the style (as with the calendar). */
function background(el: Element): ElementInput[] {
  const s = el.style;
  return s.fill || s.pattern || (s.stroke && s.strokeWidth > 0) ? [rect({ x: el.x, y: el.y, w: el.w, h: el.h }, s)] : [];
}

function measure(ctx: Ctx2D, value: string, font: FontFamily, size: number, bold = false): number {
  ctx.font = fontString({ font, bold, italic: false }, size);
  return ctx.measureText(value).width;
}

function toNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    // "21.5 °C", "1,234", "42 %", "-3" (a decimal comma "21,5" works too); spaces incl. NBSP and narrow NBSP removed
    const s = v.replace(/[\s  ]/g, '');
    const m = /-?\d{1,3}(?:,\d{3})+(?:\.\d+)?|-?\d+(?:[.,]\d+)?/.exec(s);
    if (m) return Number(/^-?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(m[0]) ? m[0].replace(/,/g, '') : m[0].replace(',', '.'));
  }
  return null;
}

function fmtNum(n: number, decimals: number): string {
  return n.toLocaleString('en-GB', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

/** Array from a binding (a path or an expression, e.g. `weather.hours`); other values = null. */
export function arrayFromVars(vars: Vars, path: string, timeZone: string): unknown[] | null {
  const v = evalExpression(path, vars, timeZone);
  return Array.isArray(v) ? v : null;
}

/** Variables for an expression over one item: the item's fields + `item`, `index`, global sources. */
export function itemVars(vars: Vars, item: unknown, index: number): Vars {
  const own = item && typeof item === 'object' && !Array.isArray(item) ? (item as Record<string, unknown>) : { value: item };
  return { ...vars, ...own, item, index: index + 1 };
}

// ── analog clock ─────────────────────────────────────────────────────────────
function hand(cx: number, cy: number, angle: number, len: number, tail: number, width: number, tip: number, color: PaletteColor): ElementInput {
  const ux = Math.sin(angle), uy = -Math.cos(angle);
  const nx = -uy, ny = ux;
  return polygon(
    [
      [cx - ux * tail + (nx * width) / 2, cy - uy * tail + (ny * width) / 2],
      [cx + ux * len + (nx * width * tip) / 2, cy + uy * len + (ny * width * tip) / 2],
      [cx + ux * len - (nx * width * tip) / 2, cy + uy * len - (ny * width * tip) / 2],
      [cx - ux * tail - (nx * width) / 2, cy - uy * tail - (ny * width) / 2],
    ],
    { fill: color },
  );
}

export function expandClock(el: El<'clock'>, data: RenderData): ElementInput[] {
  const p = el.props;
  const r = Math.min(el.w, el.h) / 2 - 1;
  if (r < 8) return [];
  const cx = el.x + el.w / 2, cy = el.y + el.h / 2;
  const out: ElementInput[] = [];
  const ring = p.face === 'minimal' ? 0 : Math.max(2, Math.round(r * (p.face === 'bold' ? 0.08 : 0.025)));
  // dial: fill from the style, rim in the dial color (the outer edge of the rim = radius r)
  if (el.style.fill || el.style.pattern || ring) out.push(ellipse(cx, cy, r - ring / 2, { fill: el.style.fill, pattern: el.style.pattern, stroke: ring ? p.dialColor : null, strokeWidth: ring }));
  const edge = r - ring - Math.max(2, r * 0.035);
  const hourLen = r * 0.12;
  for (let i = 0; i < 60; i++) {
    const isHour = i % 5 === 0;
    if (!isHour && (!p.ticks || p.face === 'minimal')) continue;
    const len = isHour ? hourLen : r * 0.05;
    const w = isHour ? Math.max(2, r * (p.face === 'bold' ? 0.05 : 0.035)) : Math.max(1, r * 0.014);
    const a = (i * Math.PI) / 30;
    const ux = Math.sin(a), uy = -Math.cos(a);
    out.push(line(cx + ux * edge, cy + uy * edge, cx + ux * (edge - len), cy + uy * (edge - len), p.dialColor, w));
  }
  if (p.numerals !== 'none') {
    const fs = r * (p.numerals === 'quarters' ? 0.22 : 0.17);
    const rn = edge - hourLen - fs * 0.75;
    for (let h = 1; h <= 12; h++) {
      if (p.numerals === 'quarters' && h % 3 !== 0) continue;
      const a = (h * Math.PI) / 6;
      const nx = cx + Math.sin(a) * rn, ny = cy - Math.cos(a) * rn;
      out.push(txt({ x: nx - fs * 1.2, y: ny - fs * 0.75, w: fs * 2.4, h: fs * 1.5 }, String(h), { size: fs, color: p.dialColor, font: p.font, bold: p.face === 'bold', align: 'center' }));
    }
  }
  const t = clockTime(data.now, p);
  const ha = (((t.h % 12) + t.m / 60) * Math.PI) / 6;
  const ma = ((t.m + t.s / 60) * Math.PI) / 30;
  out.push(hand(cx, cy, ha, r * 0.5, r * 0.12, r * 0.09, 0.45, p.hourHand));
  out.push(hand(cx, cy, ma, r * 0.78, r * 0.14, r * 0.06, 0.4, p.minuteHand));
  if (p.showSeconds) {
    const sa = (t.s * Math.PI) / 30;
    out.push(line(cx - Math.sin(sa) * r * 0.18, cy + Math.cos(sa) * r * 0.18, cx + Math.sin(sa) * r * 0.86, cy - Math.cos(sa) * r * 0.86, p.secondHand, Math.max(1, r * 0.016)));
  }
  out.push(ellipse(cx, cy, Math.max(2, r * 0.06), { fill: p.showSeconds ? p.secondHand : p.minuteHand }));
  return out;
}

// ── QR and barcode ───────────────────────────────────────────────────────────
function warnBox(el: Element, msg: string, color: PaletteColor = 'black'): ElementInput[] {
  return [
    rect({ x: el.x, y: el.y, w: el.w, h: el.h }, { stroke: color, strokeWidth: 1, dash: [6, 4] }),
    txt({ x: el.x + 4, y: el.y + 4, w: el.w - 8, h: el.h - 8 }, msg, { size: clamp(el.h / 5, 10, 22), color, font: 'DejaVu Sans', align: 'center', autoscale: true }),
  ];
}

export function expandQr(el: El<'qr'>, vars: Vars, timeZone: string): ElementInput[] {
  const p = el.props;
  const content = resolveTemplate(p.content, vars, timeZone).trim();
  if (!content) return warnBox(el, 'QR: empty content');
  const m = qrMatrix(content, p.ecLevel);
  if (!m) return warnBox(el, 'QR: content too long');
  const n = m.size + 2 * p.quietZone;
  // whole px per module, otherwise the modules would have different widths and a reader might not read the code
  const mod = Math.floor(Math.min(el.w, el.h) / n);
  if (mod < 1) return warnBox(el, 'QR: box too small');
  const total = n * mod;
  const ox = Math.round(el.x + (el.w - total) / 2) + p.quietZone * mod;
  const oy = Math.round(el.y + (el.h - total) / 2) + p.quietZone * mod;
  const out: ElementInput[] = [];
  if (p.background) out.push(rect({ x: ox - p.quietZone * mod, y: oy - p.quietZone * mod, w: total, h: total }, { fill: p.background }));
  // dark modules as rectangles: horizontal runs, equal runs one below the other are merged
  let open = new Map<string, { x: number; y: number; w: number; h: number }>();
  const done: Box[] = [];
  for (let r = 0; r < m.size; r++) {
    const next = new Map<string, Box>();
    for (let c = 0; c < m.size; ) {
      if (!m.dark(r, c)) {
        c++;
        continue;
      }
      let e = c;
      while (e < m.size && m.dark(r, e)) e++;
      const key = `${c}:${e}`;
      const prev = open.get(key);
      if (prev) {
        prev.h += mod;
        next.set(key, prev);
        open.delete(key);
      } else next.set(key, { x: ox + c * mod, y: oy + r * mod, w: (e - c) * mod, h: mod });
      c = e;
    }
    done.push(...open.values());
    open = next;
  }
  done.push(...open.values());
  for (const b of done) out.push(rect(b, { fill: p.color }));
  return out;
}

export function expandBarcode(ctx: Ctx2D, el: El<'barcode'>, vars: Vars, timeZone: string): ElementInput[] {
  const p = el.props;
  const content = resolveTemplate(p.content, vars, timeZone).trim();
  const code = encodeBarcode(p.format, content);
  if (!code) return warnBox(el, p.format === 'ean13' ? 'EAN-13: enter 12 or 13 digits (with a correct check digit)' : 'Code 128: ASCII characters only');
  const modules = code.quiet[0] + code.bits.length + code.quiet[1];
  const mod = Math.floor(el.w / modules);
  if (mod < 1) return warnBox(el, 'Barcode: box too narrow');
  const total = modules * mod;
  const x0 = Math.round(el.x + (el.w - total) / 2);
  const fs = p.showText ? clamp(Math.round(Math.min(el.h * 0.2, mod * 9)), 9, 48) : 0;
  const textH = p.showText ? Math.round(fs * 1.25) : 0;
  const barsH = Math.max(4, Math.round(el.h - textH));
  const y0 = Math.round(el.y);
  const out: ElementInput[] = [];
  if (p.background) out.push(rect({ x: x0, y: y0, w: total, h: Math.round(el.h) }, { fill: p.background }));
  const bx = x0 + code.quiet[0] * mod;
  for (let i = 0; i < code.bits.length; ) {
    if (code.bits[i] !== '1') {
      i++;
      continue;
    }
    let e = i;
    while (e < code.bits.length && code.bits[e] === '1') e++;
    // EAN: guard bars reach into the text
    const guard = code.guards?.has(i) ?? false;
    out.push(rect({ x: bx + i * mod, y: y0, w: (e - i) * mod, h: barsH + (guard ? Math.round(textH / 2) : 0) }, { fill: p.color }));
    i = e;
  }
  if (p.showText) {
    const ty = y0 + barsH;
    const font = p.font;
    if (p.format === 'ean13' && code.guards) {
      // the first digit before the code, then two groups of 6 between the guard bars
      out.push(txt({ x: x0, y: ty, w: code.quiet[0] * mod - 2, h: textH }, code.text[0]!, { size: fs, color: p.color, font, align: 'right' }));
      out.push(txt({ x: bx + 3 * mod, y: ty, w: 42 * mod, h: textH }, code.text.slice(1, 7), { size: fs, color: p.color, font, align: 'center' }));
      out.push(txt({ x: bx + 50 * mod, y: ty, w: 42 * mod, h: textH }, code.text.slice(7), { size: fs, color: p.color, font, align: 'center' }));
    } else {
      const w = measure(ctx, code.text, font, fs);
      out.push(txt({ x: el.x, y: ty, w: el.w, h: textH }, code.text, { size: w > el.w ? fs * (el.w / w) : fs, color: p.color, font, align: 'center' }));
    }
  }
  return out;
}

// ── chart ────────────────────────────────────────────────────────────────────
export function expandChart(ctx: Ctx2D, el: El<'chart'>, vars: Vars, timeZone: string): ElementInput[] {
  const p = el.props;
  const b: Box = { x: el.x, y: el.y, w: el.w, h: el.h };
  const out = background(el);
  const list = (arrayFromVars(vars, p.data, timeZone) ?? []).slice(0, p.limit);
  const pts = list.map((it, i) => {
    const iv = itemVars(vars, it, i);
    return { v: toNumber(evalExpression(p.value, iv, timeZone)), l: stringify(evalExpression(p.label, iv, timeZone)) };
  });
  const vals = pts.map((x) => x.v).filter((v): v is number => v !== null);
  if (!vals.length) return [...out, txt(b, p.emptyText, { size: p.fontSize, color: p.axisColor, font: p.font, align: 'center' })];

  let lo = p.min ?? Math.min(...vals);
  let hi = p.max ?? Math.max(...vals);
  if (p.kind === 'bar') {
    // bars grow from zero if it is in range
    if (p.min === null) lo = Math.min(lo, 0);
    if (p.max === null) hi = Math.max(hi, 0);
  } else {
    const pad = (hi - lo) * 0.08 || 1;
    if (p.min === null) lo -= pad;
    if (p.max === null) hi += pad;
  }
  if (p.min === null) lo = Math.floor(lo);
  if (p.max === null) hi = Math.ceil(hi);
  if (hi <= lo) hi = lo + 1;

  const fs = p.fontSize;
  const axis = p.showAxis && p.kind !== 'sparkline';
  const fmt = (n: number) => fmtNum(n, p.decimals);
  const valTop = p.showValues ? Math.round(fs * 1.3) : 0;
  let plot: Box;
  if (axis) {
    const yLabelW = Math.ceil(Math.max(measure(ctx, fmt(hi), p.font, fs), measure(ctx, fmt(lo), p.font, fs))) + 6;
    const xLabelH = Math.round(fs * 1.5);
    const top = Math.max(Math.round(fs * 0.6), valTop);
    plot = { x: b.x + yLabelW + 4, y: b.y + top, w: b.w - yLabelW - 8, h: b.h - top - xLabelH };
  } else {
    const m = p.kind === 'sparkline' ? Math.ceil(p.lineWidth * 1.5) : 2;
    plot = { x: b.x + m, y: b.y + m + valTop, w: b.w - 2 * m, h: b.h - 2 * m - valTop };
  }
  if (plot.w < 4 || plot.h < 4) return [...out, txt(b, 'Chart: box too small', { size: 12, color: p.axisColor, font: p.font, align: 'center' })];

  const n = pts.length;
  const yOf = (v: number) => plot.y + plot.h - ((clamp(v, lo, hi) - lo) / (hi - lo)) * plot.h;
  // bars and the line chart with axes: points in the middle of the slots (labels are not cut off); sparkline edge to edge
  const xOf = (i: number) => (p.kind === 'sparkline' ? (n === 1 ? plot.x + plot.w / 2 : plot.x + (i * plot.w) / (n - 1)) : plot.x + ((i + 0.5) * plot.w) / n);
  const slot = plot.w / n;

  if (axis) {
    out.push(line(plot.x, plot.y, plot.x, plot.y + plot.h, p.axisColor, 1));
    out.push(line(plot.x, plot.y + plot.h, plot.x + plot.w, plot.y + plot.h, p.axisColor, 1));
    const yLabel = (v: number) => out.push(txt({ x: b.x, y: yOf(v) - fs * 0.75, w: plot.x - b.x - 6, h: fs * 1.5 }, fmt(v), { size: fs, color: p.axisColor, font: p.font, align: 'right' }));
    yLabel(hi);
    yLabel(lo);
    if (lo < 0 && hi > 0) {
      out.push(line(plot.x, yOf(0), plot.x + plot.w, yOf(0), p.axisColor, 1, [4, 4]));
      if (yOf(0) - yOf(hi) > fs * 1.6 && yOf(lo) - yOf(0) > fs * 1.6) yLabel(0);
    }
    // X axis labels: every k-th, so they do not overlap
    const labelW = Math.max(...pts.map((x) => measure(ctx, x.l, p.font, fs))) + 8;
    const step = Math.max(1, Math.ceil(labelW / slot));
    for (let i = 0; i < n; i += step) {
      if (!pts[i]!.l) continue;
      const w = Math.min(labelW, slot * step);
      out.push(txt({ x: clamp(xOf(i) - w / 2, b.x, b.x + b.w - w), y: plot.y + plot.h + 2, w, h: fs * 1.4 }, pts[i]!.l, { size: fs, color: p.axisColor, font: p.font, align: 'center' }));
    }
  }

  if (p.kind === 'bar') {
    const barW = Math.max(1, Math.floor(slot * 0.7));
    const base = yOf(clamp(0, lo, hi));
    pts.forEach((x, i) => {
      if (x.v === null) return;
      const y = yOf(x.v);
      out.push(rect({ x: Math.round(xOf(i) - barW / 2), y: Math.round(Math.min(y, base)), w: barW, h: Math.max(1, Math.round(Math.abs(base - y))) }, { fill: p.color }));
    });
  } else {
    let prev: [number, number] | null = null;
    pts.forEach((x, i) => {
      if (x.v === null) {
        prev = null;
        return;
      }
      const cur: [number, number] = [xOf(i), yOf(x.v)];
      if (prev) out.push(line(prev[0], prev[1], cur[0], cur[1], p.color, p.lineWidth));
      // round joins (segments have flat ends)
      if (p.lineWidth > 2) out.push(ellipse(cur[0], cur[1], p.lineWidth / 2, { fill: p.color }));
      prev = cur;
    });
    if (p.kind === 'sparkline') {
      const last = [...pts.keys()].reverse().find((i) => pts[i]!.v !== null)!;
      out.push(ellipse(xOf(last), yOf(pts[last]!.v!), Math.max(3, p.lineWidth * 1.3), { fill: p.color }));
    }
  }

  if (p.showValues) {
    const valW = Math.max(...vals.map((v) => measure(ctx, fmt(v), p.font, fs))) + 6;
    const step = Math.max(1, Math.ceil(valW / slot));
    for (let i = 0; i < n; i += step) {
      const v = pts[i]!.v;
      if (v === null) continue;
      const y = p.kind === 'bar' ? Math.min(yOf(v), yOf(clamp(0, lo, hi))) : yOf(v);
      out.push(txt({ x: clamp(xOf(i) - valW / 2, b.x, b.x + b.w - valW), y: y - fs * 1.35 - p.lineWidth / 2, w: valW, h: fs * 1.3 }, fmt(v), { size: fs, color: p.axisColor, font: p.font, align: 'center' }));
    }
  }
  return out;
}

// ── table and list ───────────────────────────────────────────────────────────
type RowsEl = El<'table'> | El<'list'>;

/** Row background (zebra) and the text color on it. */
function rowFill(p: RowsEl['props'], i: number, b: Box): { els: ElementInput[]; color: PaletteColor } {
  if (p.zebra === 'none' || i % 2 === 0) return { els: [], color: p.color };
  if (p.zebra === 'dots') return { els: [rect(b, { pattern: { kind: 'checker25', fg: p.zebraColor, bg: 'white' } as Pattern })], color: p.color };
  return { els: [rect(b, { fill: p.zebraColor })], color: DARK.has(p.zebraColor) && DARK.has(p.color) ? 'white' : p.color };
}

export function expandTable(el: El<'table'>, vars: Vars, timeZone: string): ElementInput[] {
  const p = el.props;
  const b: Box = { x: el.x, y: el.y, w: el.w, h: el.h };
  const out = background(el);
  const fs = p.fontSize;
  const rowH = Math.round(fs * 1.5);
  const padX = Math.round(fs * 0.35);
  // widths: fixed px, the rest in equal parts; when the fixed ones exceed the box, they shrink
  const fixed = p.columns.reduce((s, c) => s + c.width, 0);
  const autoN = p.columns.filter((c) => c.width === 0).length;
  const scale = fixed > b.w ? b.w / fixed : 1;
  const autoW = autoN ? Math.max(0, b.w - fixed * scale) / autoN : 0;
  const cols: { x: number; w: number; c: (typeof p.columns)[number] }[] = [];
  let cx = b.x;
  for (const c of p.columns) {
    const w = c.width ? c.width * scale : autoW;
    cols.push({ x: cx, w, c });
    cx += w;
  }
  let y = b.y;
  if (p.showHeader && rowH <= b.h) {
    out.push(rect({ x: b.x, y, w: b.w, h: rowH }, { fill: p.headerFill }));
    for (const col of cols)
      out.push(txt({ x: col.x + padX, y, w: col.w - 2 * padX, h: rowH }, col.c.header, { size: fs, color: onFill(p.headerFill), font: p.font, bold: true, align: col.c.align }));
    y += rowH;
  }
  const list = arrayFromVars(vars, p.data, timeZone) ?? [];
  if (!list.length) return [...out, txt({ x: b.x, y, w: b.w, h: Math.min(rowH * 2, b.y + b.h - y) }, p.emptyText, { size: fs, color: p.color, font: p.font, align: 'center' })];
  const rows = Math.min(p.rowLimit, list.length, Math.floor((b.y + b.h - y) / rowH));
  for (let i = 0; i < rows; i++) {
    const iv = itemVars(vars, list[i], i);
    const rb = { x: b.x, y, w: b.w, h: rowH };
    const f = rowFill(p, i, rb);
    out.push(...f.els);
    for (const col of cols)
      out.push(txt({ x: col.x + padX, y, w: col.w - 2 * padX, h: rowH }, stringify(evalExpression(col.c.field, iv, timeZone)), { size: fs, color: f.color, font: p.font, align: col.c.align }));
    if (p.lineColor && i < rows - 1) out.push(line(b.x, y + rowH, b.x + b.w, y + rowH, p.lineColor, 1));
    y += rowH;
  }
  return out;
}

export function expandList(ctx: Ctx2D, el: El<'list'>, vars: Vars, timeZone: string): ElementInput[] {
  const p = el.props;
  const b: Box = { x: el.x, y: el.y, w: el.w, h: el.h };
  const out = background(el);
  const fs = p.fontSize;
  const rowH = Math.round(fs * 1.5);
  const list = arrayFromVars(vars, p.data, timeZone) ?? [];
  if (!list.length) return [...out, txt({ x: b.x, y: b.y, w: b.w, h: Math.min(rowH * 2, b.h) }, p.emptyText, { size: fs, color: p.color, font: p.font, align: 'center' })];
  const rows = Math.min(p.rowLimit, list.length, Math.max(1, Math.floor(b.h / rowH)));
  const padX = Math.round(fs * 0.3);
  const bulletW = p.bullet === 'none' ? 0 : p.bullet === 'number' ? Math.ceil(measure(ctx, `${rows}.`, p.font, fs, true)) + Math.round(fs * 0.4) : Math.round(fs * 1.1);
  let y = b.y;
  for (let i = 0; i < rows; i++) {
    const rb = { x: b.x, y, w: b.w, h: rowH };
    const f = rowFill(p, i, rb);
    out.push(...f.els);
    const bx = b.x + padX, mid = y + rowH / 2;
    if (p.bullet === 'dot') out.push(ellipse(bx + fs * 0.3, mid, Math.max(2, fs * 0.18), { fill: p.bulletColor }));
    else if (p.bullet === 'dash') out.push(rect({ x: bx, y: Math.round(mid - Math.max(1, fs * 0.06)), w: Math.round(fs * 0.55), h: Math.max(2, Math.round(fs * 0.12)) }, { fill: p.bulletColor }));
    else if (p.bullet === 'number') out.push(txt({ x: bx, y, w: bulletW - Math.round(fs * 0.3), h: rowH }, `${i + 1}.`, { size: fs, color: p.bulletColor, font: p.font, bold: true, align: 'right' }));
    else if (p.bullet === 'check') out.push(txt({ x: bx, y, w: bulletW, h: rowH }, '✓', { size: fs, color: p.bulletColor, font: p.font, bold: true }));
    const text = resolveTemplate(p.template, itemVars(vars, list[i], i), timeZone);
    out.push(txt({ x: bx + bulletW, y, w: b.w - bulletW - 2 * padX, h: rowH }, text, { size: fs, color: f.color, font: p.font }));
    if (p.lineColor && i < rows - 1) out.push(line(b.x, y + rowH, b.x + b.w, y + rowH, p.lineColor, 1));
    y += rowH;
  }
  return out;
}

// ── gauge ────────────────────────────────────────────────────────────────────
/** Color by thresholds: the last threshold with `from <= v`. */
export function gaugeColor(thresholds: El<'gauge'>['props']['thresholds'], v: number, fallback: PaletteColor): PaletteColor {
  let c = fallback;
  for (const t of [...thresholds].sort((a, b) => a.from - b.from)) if (v >= t.from) c = t.color;
  return c;
}

/** Annulus from angle a0 to a1 (radians, 0 = right, clockwise) as polygons of ≤ 60°. */
function arcBand(cx: number, cy: number, r0: number, r1: number, a0: number, a1: number, style: Partial<Style>): ElementInput[] {
  const out: ElementInput[] = [];
  const chunk = Math.PI / 3;
  for (let s = a0; s < a1 - 1e-6; s += chunk) {
    // 0.5° overlap against gaps between the pieces
    const e = Math.min(a1, s + chunk + (s + chunk < a1 ? 0.0087 : 0));
    const k = Math.max(2, Math.ceil(((e - s) * 180) / Math.PI / 2));
    const outer: [number, number][] = [];
    const inner: [number, number][] = [];
    for (let i = 0; i <= k; i++) {
      const a = s + ((e - s) * i) / k;
      outer.push([cx + r1 * Math.cos(a), cy + r1 * Math.sin(a)]);
      inner.push([cx + r0 * Math.cos(a), cy + r0 * Math.sin(a)]);
    }
    out.push(polygon([...outer, ...inner.reverse()], style));
  }
  return out;
}

export function expandGauge(el: El<'gauge'>, vars: Vars, timeZone: string): ElementInput[] {
  const p = el.props;
  const b: Box = { x: el.x, y: el.y, w: el.w, h: el.h };
  const out = background(el);
  const v = toNumber(resolveTemplate(p.value, vars, timeZone));
  const span = p.max - p.min;
  const frac = v === null || span <= 0 ? 0 : clamp((v - p.min) / span, 0, 1);
  const color = v === null ? p.trackColor : gaugeColor(p.thresholds, v, p.color);
  const unit = p.unit ? ` ${p.unit}` : '';
  const valueText = v === null ? '–' : `${fmtNum(v, p.decimals)}${unit}`;
  const track: Partial<Style> = { pattern: { kind: 'checker25', fg: p.trackColor, bg: 'white' } };
  // end values without unnecessary decimals ("-20", not "-20.0")
  const fmtEnd = (n: number) => fmtNum(n, Number.isInteger(n) ? 0 : p.decimals);

  if (p.shape === 'bar') {
    const t = p.thickness || clamp(Math.round(b.h * 0.3), 6, 80);
    const smallFs = clamp(Math.round(b.h * 0.14), 10, 28);
    const topH = Math.max(0, b.h - t - (p.showMinMax ? smallFs * 1.4 : 0));
    const barY = b.y + topH;
    if (topH > 8) {
      if (p.label) out.push(txt({ x: b.x, y: b.y, w: b.w * 0.55, h: topH }, p.label, { size: Math.min(topH * 0.6, 40), color: p.color, font: p.font, valign: 'bottom' }));
      if (p.showValue) out.push(txt({ x: b.x + b.w * 0.4, y: b.y, w: b.w * 0.6, h: topH }, valueText, { size: Math.min(topH * 0.8, 72), color: p.color, font: p.font, bold: true, align: 'right', valign: 'bottom', autoscale: true }));
    }
    out.push(rect({ x: b.x, y: barY, w: b.w, h: t }, track));
    if (frac > 0) out.push(rect({ x: b.x, y: barY, w: Math.max(1, Math.round(b.w * frac)), h: t }, { fill: color }));
    out.push(rect({ x: b.x, y: barY, w: b.w, h: t }, { stroke: p.trackColor, strokeWidth: 1 }));
    if (p.showMinMax) {
      out.push(txt({ x: b.x, y: barY + t, w: b.w / 2, h: smallFs * 1.4 }, fmtEnd(p.min), { size: smallFs, color: p.color, font: p.font }));
      out.push(txt({ x: b.x + b.w / 2, y: barY + t, w: b.w / 2, h: smallFs * 1.4 }, fmtEnd(p.max), { size: smallFs, color: p.color, font: p.font, align: 'right' }));
    }
    return out;
  }

  // 240° arc open at the bottom: from 150° to 390° (0° = right, clockwise)
  const a0 = (150 * Math.PI) / 180;
  const sweep = (240 * Math.PI) / 180;
  const smallFs = clamp(Math.round(Math.min(b.w, b.h) * 0.07), 10, 28);
  const below = p.showMinMax ? smallFs * 1.3 : 0;
  const R = Math.max(10, Math.min(b.w / 2 - 2, (b.h - 4 - below) / 1.5));
  const t = Math.min(R * 0.6, p.thickness || Math.max(4, Math.round(R * 0.18)));
  const cx = b.x + b.w / 2;
  const cy = b.y + (b.h - 1.5 * R - below) / 2 + R;
  out.push(...arcBand(cx, cy, R - t, R, a0, a0 + sweep, track));
  if (frac > 0) out.push(...arcBand(cx, cy, R - t, R, a0, a0 + sweep * frac, { fill: color }));
  if (p.showValue) {
    const vs = R * 0.42;
    out.push(txt({ x: cx - (R - t) * 0.9, y: cy - vs * 0.75, w: (R - t) * 1.8, h: vs * 1.4 }, valueText, { size: vs, color: p.color, font: p.font, bold: true, align: 'center', autoscale: true, minSize: 10 }));
  }
  if (p.label) {
    const ls = R * 0.15;
    out.push(txt({ x: cx - (R - t) * 0.9, y: cy + R * 0.3, w: (R - t) * 1.8, h: ls * 1.4 }, p.label, { size: ls, color: p.color, font: p.font, align: 'center' }));
  }
  if (p.showMinMax) {
    const ex = Math.cos(a0) * (R - t / 2);
    const ey = cy + Math.sin(a0) * R + 2;
    const w = R * 0.8;
    out.push(txt({ x: cx + ex - w / 2, y: ey, w, h: smallFs * 1.3 }, fmtEnd(p.min), { size: smallFs, color: p.color, font: p.font, align: 'center' }));
    out.push(txt({ x: cx - ex - w / 2, y: ey, w, h: smallFs * 1.3 }, fmtEnd(p.max), { size: smallFs, color: p.color, font: p.font, align: 'center' }));
  }
  return out;
}

// ── album ────────────────────────────────────────────────────────────────────
/** The album turns into a plain image with the selected photo (dithering as with an image). */
export function expandAlbum(el: El<'album'>, data: RenderData): ElementInput[] {
  const id = albumImageId(el.props, data.now, data.timeZone);
  if (!id) return warnBox(el, 'Album: add photos in the inspector');
  return [{ ...el, type: 'image', props: { imageId: id, fit: el.props.fit, background: el.props.background } }];
}

/** The element reads binding values (the server must supply it with `vars`). */
export function usesBindings(el: Element): boolean {
  switch (el.type) {
    case 'text':
      return el.props.text.includes('{{');
    case 'qr':
    case 'barcode':
      return el.props.content.includes('{{');
    case 'gauge':
      return el.props.value.includes('{{');
    case 'icon':
      return el.props.name.includes('{{');
    case 'chart':
    case 'table':
    case 'list':
      return true;
    default:
      return false;
  }
}
