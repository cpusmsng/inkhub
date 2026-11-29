import type { Element, ElementInput, FontFamily, PaletteColor } from '@inkhub/protocol';
import type { Ctx2D } from './canvas.js';
import type { CalendarData, CalendarEvent, RenderData } from './data.js';
import { formatPattern } from './datetime.js';
import { fontString, wrapText } from './text.js';

/**
 * Calendar: views Today and tomorrow, Agenda, Week, Month and Next event.
 * Expanded into basic elements (text, rect, line, ellipse). All dates and times are formatted
 * in `data.timeZone` (e.g. Europe/Berlin), never in the server zone. Multi-day events are shown
 * on every day they cover.
 */

type CalendarEl = Extract<Element, { type: 'calendar' }>;
type Props = CalendarEl['props'];
type Box = { x: number; y: number; w: number; h: number };

const DAY_MS = 86_400_000;
/** month names (month title) */
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEK_SHORT = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

let seq = 0;
const nid = (p: string) => `cal~${p}${(seq = (seq + 1) % 1e6)}`;

// ── basic elements (pattern of weather.ts / widgets.ts) ──────────────────────

interface TextOpts {
  size: number;
  bold?: boolean;
  color: PaletteColor;
  font: FontFamily;
  align?: 'left' | 'center' | 'right';
  valign?: 'top' | 'middle' | 'bottom';
  wrap?: boolean;
  lineHeight?: number;
  fill?: PaletteColor | null;
  radius?: number;
  padding?: number;
}

/**
 * Below this size the thin strokes of the font fall apart in crisp mode (50 % threshold),
 * so small text is drawn in bold.
 */
const SMALL_BOLD = 16;

function txt(b: Box, text: string, o: TextOpts): ElementInput {
  const size = Math.max(10, Math.round(o.size));
  return {
    id: nid('t'),
    type: 'text',
    ...b,
    style: o.fill ? { fill: o.fill, radius: o.radius ?? 0 } : undefined,
    props: {
      text,
      font: o.font,
      size,
      bold: (o.bold ?? false) || size < SMALL_BOLD,
      color: o.color,
      align: o.align ?? 'left',
      valign: o.valign ?? 'middle',
      wrap: o.wrap ?? false,
      ellipsis: true,
      lineHeight: o.lineHeight ?? 1.15,
      padding: o.padding ?? 0,
    },
  };
}

function rect(b: Box, fill: PaletteColor, radius = 0): ElementInput {
  return { id: nid('r'), type: 'rect', ...b, style: { fill, radius } };
}

function frame(b: Box, stroke: PaletteColor, width: number): ElementInput {
  return { id: nid('f'), type: 'rect', ...b, style: { stroke, strokeWidth: width } };
}

/** lines on whole pixels (odd width at .5), otherwise the crisp threshold drops them in places */
const snap = (v: number, width: number) => Math.round(v) + (width % 2 ? 0.5 : 0);

function hline(x: number, y: number, w: number, color: PaletteColor, width = 1): ElementInput {
  const x0 = Math.round(x);
  const w0 = Math.round(x + w) - x0;
  return { id: nid('l'), type: 'line', x: x0, y: snap(y, width), w: w0, h: 0, props: { x2: w0, y2: 0 }, style: { stroke: color, strokeWidth: width } };
}

function vline(x: number, y: number, h: number, color: PaletteColor, width = 1): ElementInput {
  const y0 = Math.round(y);
  const h0 = Math.round(y + h) - y0;
  return { id: nid('l'), type: 'line', x: snap(x, width), y: y0, w: 0, h: h0, props: { x2: 0, y2: h0 }, style: { stroke: color, strokeWidth: width } };
}

function dot(cx: number, cy: number, r: number, fill: PaletteColor): ElementInput {
  return { id: nid('e'), type: 'ellipse', x: cx - r, y: cy - r, w: 2 * r, h: 2 * r, style: { fill } };
}

function textW(ctx: Ctx2D, text: string, font: FontFamily, bold: boolean, size: number): number {
  const s = Math.max(10, Math.round(size));
  ctx.font = fontString({ font, bold: bold || s < SMALL_BOLD, italic: false }, s);
  return ctx.measureText(text).width;
}

/** The text shrinks to fit the width (on a single line). */
function fitSize(ctx: Ctx2D, text: string, font: FontFamily, bold: boolean, size: number, maxW: number, min = 10): number {
  let s = Math.round(size);
  while (s > min && textW(ctx, text, font, bold, s) > maxW) s -= 1;
  return s;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
/** text on a colored fill */
const onFill = (c: PaletteColor): PaletteColor => (c === 'yellow' || c === 'white' ? 'black' : 'white');
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** "+1 more", "+3 more" */
export function moreText(n: number): string {
  return `+${n} more`;
}

// ── days in the zone ─────────────────────────────────────────────────────────

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function offsetMs(ms: number, tz: string): number {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    fmtCache.set(tz, f);
  }
  const p: Record<string, number> = {};
  for (const x of f.formatToParts(new Date(ms))) if (x.type !== 'literal') p[x.type] = Number(x.value);
  return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour! % 24, p.minute!, p.second!) - Math.floor(ms / 1000) * 1000;
}

/** midnight of a local day (y, M, d may overflow, e.g. 32 October) in UTC ms */
function midnight(y: number, M: number, d: number, tz: string): number {
  const n = new Date(Date.UTC(y, M - 1, d));
  const guess = Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate());
  const off1 = offsetMs(guess - offsetMs(guess, tz), tz);
  const t = guess - off1;
  const off2 = offsetMs(t, tz);
  return off2 === off1 ? t : guess - off2;
}

interface Day {
  key: string;
  y: number;
  M: number;
  d: number;
  /** 0 = Monday … 6 = Sunday */
  wd: number;
  start: number;
  end: number;
}

function dayAt(y: number, M: number, d: number, tz: string): Day {
  const n = new Date(Date.UTC(y, M - 1, d));
  const [yy, mm, dd] = [n.getUTCFullYear(), n.getUTCMonth() + 1, n.getUTCDate()];
  return {
    key: `${yy}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`,
    y: yy,
    M: mm,
    d: dd,
    wd: (n.getUTCDay() + 6) % 7,
    start: midnight(yy, mm, dd, tz),
    end: midnight(yy, mm, dd + 1, tz),
  };
}

function today(now: Date, tz: string): Day {
  const [y, M, d] = formatPattern(now, 'yyyy-MM-dd', tz).split('-').map(Number) as [number, number, number];
  return dayAt(y, M, d, tz);
}

const addDays = (day: Day, n: number, tz: string) => dayAt(day.y, day.M, day.d + n, tz);

// ── events ───────────────────────────────────────────────────────────────────

interface Ev {
  src: CalendarEvent;
  title: string;
  start: number;
  end: number;
  allDay: boolean;
  color: PaletteColor;
  location: string | null;
  calendarName: string;
}

/** The panel font cannot draw emoji (an empty glyph would show) – they are left out of titles. */
const EMOJI = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}\u{FE0F}\u{200D}\u{20E3}]/gu;
export function stripEmoji(s: string): string {
  const out = s.replace(EMOJI, '').replace(/\s+/g, ' ').trim();
  return out || s.trim();
}

function prepare(cal: CalendarData, p: Props): Ev[] {
  const known = new Map(cal.calendars.map((c) => [c.id, c]));
  const wanted = p.calendars.length ? new Set(p.calendars) : null;
  return cal.events
    .filter((e) => (wanted ? wanted.has(e.calendarId) : true))
    .map((e) => {
      const c = known.get(e.calendarId);
      const hide = p.hidePrivate && e.private;
      return {
        src: e,
        title: hide ? 'Private' : stripEmoji(e.title),
        start: Date.parse(e.start),
        end: Date.parse(e.end),
        allDay: e.allDay,
        color: c?.color ?? p.accent,
        location: hide ? null : e.location && stripEmoji(e.location),
        calendarName: c?.name ?? '',
      };
    })
    .filter((e) => Number.isFinite(e.start) && Number.isFinite(e.end))
    .sort((a, b) => a.start - b.start || Number(b.allDay) - Number(a.allDay) || a.title.localeCompare(b.title, 'en'));
}

/** Events of a day: all-day and whole-day-covering first, then by start. */
function eventsOn(events: Ev[], day: Day): Ev[] {
  const on = events.filter((e) => e.start < day.end && (e.end > day.start || (e.end === e.start && e.start >= day.start)));
  const whole = (e: Ev) => e.allDay || (e.start <= day.start && e.end >= day.end);
  return on.sort((a, b) => Number(whole(b)) - Number(whole(a)) || a.start - b.start || a.title.localeCompare(b.title, 'en'));
}

/** "09:30", "all day" or "until 10:00" (a multi-day event continuing from the previous day) */
function timeLabel(e: Ev, day: Day, tz: string): string {
  if (e.allDay || (e.start <= day.start && e.end >= day.end)) return 'all day';
  if (e.start < day.start) return `until ${formatPattern(new Date(e.end), 'HH:mm', tz)}`;
  return formatPattern(new Date(e.start), 'HH:mm', tz);
}

const isWhole = (e: Ev, day: Day) => e.allDay || (e.start <= day.start && e.end >= day.end);

// ── shared parts ─────────────────────────────────────────────────────────────

interface Ctx {
  ctx: Ctx2D;
  p: Props;
  tz: string;
  now: Date;
  today: Day;
  out: ElementInput[];
}

/** Width of the strip and the offset after it. */
function barSpace(c: Ctx, size: number): { bw: number; adv: number } {
  if (!c.p.showCalendarBar) return { bw: 0, adv: 0 };
  const bw = Math.max(4, Math.round(size * 0.28));
  return { bw, adv: bw + Math.round(size * 0.45) };
}

/** height of the next line of a wrapped title */
const titleLineH = (size: number) => Math.round(size * 1.22);

/** Title lines: with `wrapTitles` the whole title wrapped, otherwise one line (with "…"). */
function titleLines(c: Ctx, e: Ev, size: number, w: number, timeW: number): string[] {
  if (!c.p.wrapTitles) return [e.title];
  const s = Math.max(10, Math.round(size));
  c.ctx.font = fontString({ font: c.p.font, bold: s < SMALL_BOLD, italic: false }, s);
  const lines = wrapText(c.ctx, e.title, Math.max(20, w - barSpace(c, size).adv - timeW));
  return lines.length ? lines : [e.title];
}

/** Event height: the first line `rowH`, each further title line `titleLineH`. */
function eventH(c: Ctx, e: Ev, size: number, w: number, timeW: number, rowH: number): number {
  return rowH + (titleLines(c, e, size, w, timeW).length - 1) * titleLineH(size);
}

/** Event row: color strip, time, title (a long title wrapped below). */
function eventRow(c: Ctx, b: Box, e: Ev, label: string, size: number, timeW: number, rowH = b.h): void {
  const { p, out } = c;
  const lines = titleLines(c, e, size, b.w, timeW);
  let x = b.x;
  const { bw, adv } = barSpace(c, size);
  if (bw) {
    const inset = Math.round(rowH * 0.14);
    out.push(rect({ x, y: b.y + inset, w: bw, h: Math.max(4, b.h - 2 * inset) }, e.color));
    x += adv;
  }
  out.push(txt({ x, y: b.y, w: timeW, h: rowH }, label, { size: /^\d/.test(label) ? size : size * 0.8, bold: true, color: p.accent, font: p.font }));
  x += timeW;
  if (lines.length <= 1) {
    out.push(txt({ x, y: b.y, w: b.x + b.w - x, h: rowH }, e.title, { size, color: p.color, font: p.font }));
    return;
  }
  const lh = titleLineH(size);
  const y0 = b.y + Math.round((rowH - lh) / 2);
  out.push(
    txt({ x, y: y0, w: b.x + b.w - x, h: lines.length * lh }, lines.join('\n'), {
      size,
      color: p.color,
      font: p.font,
      wrap: true,
      valign: 'top',
      lineHeight: lh / Math.max(10, Math.round(size)),
    }),
  );
}

function timeColumn(c: Ctx, size: number): number {
  const { ctx, p } = c;
  return Math.ceil(Math.max(textW(ctx, '00:00', p.font, true, size), textW(ctx, 'until 00:00', p.font, true, size * 0.8), textW(ctx, 'all day', p.font, true, size * 0.8)) + size * 0.45);
}

function dayTitle(c: Ctx, day: Day, long = true): string {
  const date = formatPattern(new Date(day.start + DAY_MS / 2), long ? 'EEEE d MMMM' : 'EEEE d MMM', c.tz);
  if (day.key === c.today.key) return `Today, ${date}`;
  if (day.key === addDays(c.today, 1, c.tz).key) return `Tomorrow, ${date}`;
  return cap(date);
}

/** List of one day's events under a heading (Today and tomorrow). */
function daySection(c: Ctx, b: Box, day: Day, events: Ev[], empty: string, size: number): void {
  const { ctx, p, out } = c;
  const headH = Math.round(size * 1.75);
  const head = dayTitle(c, day);
  out.push(txt({ x: b.x, y: b.y, w: b.w, h: headH - 4 }, head, { size: fitSize(ctx, head, p.font, true, size * 1.12, b.w), bold: true, color: p.accent, font: p.font }));
  out.push(hline(b.x, b.y + headH - 2, b.w, p.accent, 2));
  const list: Box = { x: b.x, y: b.y + headH + Math.round(size * 0.3), w: b.w, h: b.h - headH - Math.round(size * 0.3) };
  const rowH = Math.round(size * 1.55);
  if (!events.length) {
    out.push(txt({ ...list, h: Math.min(list.h, rowH) }, empty, { size: size * 0.9, color: p.color, font: p.font }));
    return;
  }
  const timeW = timeColumn(c, size);
  const hs = events.map((e) => eventH(c, e, size, list.w, timeW, rowH));
  // how many events fit; if not all, leave a row for "+N more"
  let n = 0;
  let used = 0;
  while (n < events.length && used + hs[n]! <= list.h) used += hs[n++]!;
  if (n < events.length) while (n > 0 && used + rowH > list.h) used -= hs[--n]!;
  let y = list.y;
  for (let i = 0; i < n; i++) {
    eventRow(c, { x: list.x, y, w: list.w, h: hs[i]! }, events[i]!, timeLabel(events[i]!, day, c.tz), size, timeW, rowH);
    y += hs[i]!;
  }
  if (n < events.length) {
    out.push(txt({ x: list.x, y, w: list.w, h: rowH }, moreText(events.length - n), { size: size * 0.9, bold: true, color: p.color, font: p.font }));
  }
}

// ── views ────────────────────────────────────────────────────────────────────

function viewTodayTomorrow(c: Ctx, b: Box, events: Ev[]): void {
  const days = [c.today, addDays(c.today, 1, c.tz)];
  const side = b.w >= b.h * 1.4;
  const gap = Math.round(Math.min(b.w, b.h) * 0.05);
  const colW = side ? (b.w - gap) / 2 : b.w;
  const colH = side ? b.h : (b.h - gap) / 2;
  const size = clamp(Math.round(Math.min(colW / 16, colH / (side ? 12 : 6.5))), 12, 28);
  days.forEach((day, i) => {
    const box = side ? { x: b.x + i * (colW + gap), y: b.y, w: colW, h: colH } : { x: b.x, y: b.y + i * (colH + gap), w: colW, h: colH };
    daySection(c, box, day, eventsOn(events, day), i === 0 ? c.p.emptyText : 'Nothing planned', size);
  });
  if (side) c.out.push(vline(b.x + colW + gap / 2, b.y, b.h, c.p.color, 1));
}

function viewAgenda(c: Ctx, b: Box, events: Ev[]): void {
  const { ctx, p, out } = c;
  const cols = p.columns === 1 || p.columns === 2 ? p.columns : b.w >= 640 ? 2 : 1;
  const gap = Math.round(b.w * 0.03);
  const colW = (b.w - gap * (cols - 1)) / cols;
  const size = clamp(Math.round(Math.min(colW / 17, b.h / 15)), 12, 24);
  const rowH = Math.round(size * 1.5);
  const headH = Math.round(size * 1.6);
  const timeW = timeColumn(c, size);
  type Item = { kind: 'day'; day: Day } | { kind: 'ev'; day: Day; e: Ev; h: number };
  const items: Item[] = [];
  let total = 0;
  for (let i = 0; i < p.days; i++) {
    const day = addDays(c.today, i, c.tz);
    const evs = eventsOn(events, day);
    if (!evs.length) continue;
    items.push({ kind: 'day', day });
    for (const e of evs) items.push({ kind: 'ev', day, e, h: eventH(c, e, size, colW, timeW, rowH) });
    total += evs.length;
  }
  if (!total) {
    out.push(txt(b, p.emptyText, { size: clamp(b.h / 8, 12, 32), color: p.color, font: p.font, align: 'center' }));
    return;
  }
  // distribution into columns; a day heading does not stay alone at the bottom of a column
  type Placed = { item: Item; col: number; y: number };
  const placed: Placed[] = [];
  let col = 0;
  let y = 0;
  const h = (it: Item) => (it.kind === 'day' ? headH : it.h);
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    const next = items[i + 1];
    const need = it.kind === 'day' ? headH + (next?.kind === 'ev' ? next.h : rowH) : it.h;
    if (y + need > b.h) {
      col++;
      y = 0;
      if (col >= cols) break;
      // a day continuing in a new column: repeat the heading
      if (it.kind === 'ev') {
        placed.push({ item: { kind: 'day', day: it.day }, col, y });
        y += headH;
      }
    }
    placed.push({ item: it, col, y });
    y += h(it);
  }
  let shown = placed.filter((x) => x.item.kind === 'ev').length;
  if (shown < total) {
    // room for "+N more": free the last rows until it fits
    while (placed.length && placed[placed.length - 1]!.y + h(placed[placed.length - 1]!.item) + rowH > b.h) {
      const last = placed.pop()!;
      if (last.item.kind === 'ev') shown--;
    }
    while (placed.length && placed[placed.length - 1]!.item.kind === 'day') placed.pop();
  }
  for (const { item, col: ci, y: yy } of placed) {
    const x = b.x + ci * (colW + gap);
    if (item.kind === 'day') {
      const t = dayTitle(c, item.day);
      out.push(txt({ x, y: b.y + yy, w: colW, h: headH - 3 }, t, { size: fitSize(ctx, t, p.font, true, size * 1.05, colW), bold: true, color: p.accent, font: p.font, valign: 'bottom' }));
      out.push(hline(x, b.y + yy + headH - 2, colW, p.accent, 1));
    } else eventRow(c, { x, y: b.y + yy, w: colW, h: item.h }, item.e, timeLabel(item.e, item.day, c.tz), size, timeW, rowH);
  }
  if (shown < total) {
    const last = placed[placed.length - 1];
    const ci = last?.col ?? 0;
    const yy = last ? last.y + h(last.item) : 0;
    out.push(txt({ x: b.x + ci * (colW + gap), y: b.y + yy, w: colW, h: rowH }, moreText(total - shown), { size: size * 0.9, bold: true, color: p.color, font: p.font }));
  }
  if (cols === 2) out.push(vline(b.x + colW + gap / 2, b.y, b.h, p.color, 1));
}

function viewWeek(c: Ctx, b: Box, events: Ev[]): void {
  const { ctx, p, out, tz } = c;
  const monday = addDays(c.today, -c.today.wd, tz);
  const colW = b.w / 7;
  const headH = Math.round(clamp(b.h * 0.1, 20, 44));
  const size = clamp(Math.round(colW / 8), 12, 17);
  const lineH = Math.round(size * 1.25);
  const pad = Math.max(2, Math.round(colW * 0.04));
  // one heading size for all columns
  const heads = Array.from({ length: 7 }, (_, i) => `${WEEK_SHORT[i]} ${addDays(monday, i, tz).d}`);
  const headSize = Math.min(...heads.map((t) => fitSize(ctx, t, p.font, true, headH * 0.55, colW - 2 * pad)));
  for (let i = 0; i < 7; i++) {
    const day = addDays(monday, i, tz);
    const x = b.x + i * colW;
    const isToday = day.key === c.today.key;
    if (isToday) out.push(rect({ x: x + 1, y: b.y, w: colW - 2, h: headH - 2 }, p.accent, 4));
    out.push(txt({ x, y: b.y, w: colW, h: headH - 2 }, heads[i]!, { size: headSize, bold: true, color: isToday ? onFill(p.accent) : p.color, font: p.font, align: 'center' }));
    if (i > 0) out.push(vline(x, b.y, b.h, p.color, 1));
    const evs = eventsOn(events, day);
    const inner = { x: x + pad, w: colW - 2 * pad };
    let y = b.y + headH + pad;
    const bottom = b.y + b.h;
    let shown = 0;
    // block height: all-day = 1 line, with a time = the time + up to 2 title lines
    const blocks = evs.map((e) => {
      if (isWhole(e, day)) return { e, lines: [] as string[], h: lineH + 2 };
      ctx.font = fontString({ font: p.font, bold: size < SMALL_BOLD, italic: false }, size);
      const lines = wrapText(ctx, e.title, inner.w - 5).slice(0, 2);
      return { e, lines, h: lineH * (1 + Math.max(1, lines.length)) + 3 };
    });
    for (let k = 0; k < blocks.length; k++) {
      const bl = blocks[k]!;
      const rest = blocks.length - k - 1;
      if (y + bl.h + (rest ? lineH : 0) > bottom) break;
      const e = bl.e;
      if (!bl.lines.length) {
        out.push(txt({ x: inner.x, y, w: inner.w, h: lineH }, e.title, { size: size * 0.92, bold: true, color: onFill(e.color), font: p.font, fill: e.color, radius: 3, padding: 2 }));
      } else {
        if (p.showCalendarBar) out.push(rect({ x: inner.x, y: y + 1, w: 3, h: bl.h - 4 }, e.color));
        const tx = inner.x + (p.showCalendarBar ? 5 : 0);
        out.push(txt({ x: tx, y, w: inner.w - (tx - inner.x), h: lineH }, timeLabel(e, day, tz), { size, bold: true, color: p.accent, font: p.font }));
        out.push(txt({ x: tx, y: y + lineH, w: inner.w - (tx - inner.x), h: lineH * Math.max(1, bl.lines.length) }, e.title, { size, color: p.color, font: p.font, wrap: true, valign: 'top', lineHeight: lineH / size }));
      }
      y += bl.h;
      shown++;
    }
    if (shown < evs.length) out.push(txt({ x: inner.x, y, w: inner.w, h: lineH }, moreText(evs.length - shown), { size: size * 0.9, bold: true, color: p.color, font: p.font }));
  }
  out.push(hline(b.x, b.y + headH, b.w, p.color, 1));
}

// ── day grid (Days side by side, 2 weeks, Month): cells fill the frame, the font adapts ──

interface CellBlock {
  e: Ev;
  whole: boolean;
  text: string;
  lines: number;
  h: number;
  /** some word is wider than the cell (it would break in the middle) */
  broken: boolean;
}

const cellLineH = (s: number) => Math.round(s * 1.22);

/** Cell events as blocks: all-day = a colored label, with a time = "9:30 title" (wrapped). */
function cellBlocks(c: Ctx, day: Day, evs: Ev[], s: number, w: number): CellBlock[] {
  const { ctx, p, tz } = c;
  const lh = cellLineH(s);
  const bar = p.showCalendarBar ? 6 : 0;
  ctx.font = fontString({ font: p.font, bold: s < SMALL_BOLD, italic: false }, s);
  return evs.map((e) => {
    const whole = isWhole(e, day);
    // "9:30 title", continuation of a multi-day event "until 20:00 title"
    const text = whole ? e.title : `${timeLabel(e, day, tz).replace(/^0(\d)/, '$1').replace(/until 0(\d)/, 'until $1')} ${e.title}`;
    const width = Math.max(10, whole ? w - 4 : w - bar);
    const lines = p.wrapTitles ? wrapText(ctx, text, width) : [text];
    const broken = p.wrapTitles && text.split(/\s+/).some((word) => ctx.measureText(word).width > width);
    const n = Math.max(1, lines.length);
    return { e, whole, text: lines.join('\n'), lines: n, h: n * lh + 2, broken };
  });
}

interface GridCell {
  day: Day;
  evs: Ev[];
  box: Box;
}

/**
 * The largest font (≤ maxS) at which at least 80 % of the days with events fit completely. One
 * overfull day thus does not shrink the font everywhere – it shows "+N more".
 */
function fitCellSize(c: Ctx, cells: GridCell[], maxS: number): number {
  const busy = cells.filter((x) => x.evs.length);
  const need = Math.ceil(busy.length * 0.8);
  for (let s = Math.round(maxS); s > 10; s--) {
    let ok = 0;
    let broken = false;
    for (const x of busy) {
      const bl = cellBlocks(c, x.day, x.evs, s, x.box.w);
      if (bl.some((q) => q.broken)) broken = true;
      if (bl.reduce((a, q) => a + q.h, 0) <= x.box.h) ok++;
    }
    if (ok >= need && !broken) return s;
  }
  return 10;
}

/** Events into a cell; what does not fit is replaced by "+N more". */
function drawCell(c: Ctx, cell: GridCell, s: number): void {
  const { p, out } = c;
  const { box } = cell;
  const lh = cellLineH(s);
  const blocks = cellBlocks(c, cell.day, cell.evs, s, box.w);
  const bottom = box.y + box.h;
  let y = box.y;
  let shown = 0;
  for (let k = 0; k < blocks.length; k++) {
    const bl = blocks[k]!;
    const rest = blocks.length - k - 1;
    let lines = bl.lines;
    if (y + bl.h + (rest ? lh : 0) > bottom) {
      // it does not fit whole: at least the start (the last visible line with "…"), the rest "+N"
      lines = Math.min(bl.lines - 1, Math.floor((bottom - y - 2 - (rest ? lh : 0)) / lh));
      if (lines < 1) break;
    }
    const th = lines * lh;
    if (bl.whole) {
      out.push(rect({ x: box.x, y, w: box.w, h: th }, bl.e.color, 2));
      out.push(txt({ x: box.x + 2, y, w: box.w - 4, h: th }, bl.text, { size: s, color: onFill(bl.e.color), font: p.font, wrap: true, valign: 'top', lineHeight: lh / s }));
    } else {
      let x = box.x;
      if (p.showCalendarBar) {
        out.push(rect({ x, y: y + 2, w: 3, h: Math.max(4, th - 4) }, bl.e.color));
        x += 6;
      }
      out.push(txt({ x, y, w: box.x + box.w - x, h: th }, bl.text, { size: s, color: p.color, font: p.font, wrap: true, valign: 'top', lineHeight: lh / s }));
    }
    y += th + 2;
    shown++;
    if (lines < bl.lines) break;
  }
  if (shown < blocks.length) {
    out.push(txt({ x: box.x, y, w: box.w, h: Math.min(lh, bottom - y) }, moreText(blocks.length - shown), { size: s * 0.9, bold: true, color: p.color, font: p.font }));
  }
}

/** Days side by side from today (1–7 columns), column heading by width. */
function viewDays(c: Ctx, b: Box, events: Ev[], n: number): void {
  const { ctx, p, out, tz } = c;
  const days = Array.from({ length: n }, (_, i) => addDays(c.today, i, tz));
  const colW = b.w / n;
  const pad = Math.max(3, Math.round(Math.min(colW, b.h) * 0.025));
  const headSize = clamp(Math.round(Math.min(colW / 9, b.h / 12)), 12, 24);
  // the longest heading format that fits all columns
  const formats: ((d: Day) => string)[] = [
    (d) => dayTitle(c, d, false),
    (d) => cap(formatPattern(new Date(d.start + DAY_MS / 2), 'EEEE d MMM', tz)),
    (d) => `${WEEK_SHORT[d.wd]} ${d.d}`,
  ];
  const fmt = formats.find((f) => days.every((d) => textW(ctx, f(d), p.font, true, headSize) <= colW - 2 * pad - 4)) ?? formats[formats.length - 1]!;
  const heads = days.map(fmt);
  const hs = Math.min(...heads.map((t) => fitSize(ctx, t, p.font, true, headSize, colW - 2 * pad - 4)));
  const headH = Math.round(hs * 1.6);
  const cells: GridCell[] = days.map((day, i) => ({
    day,
    evs: eventsOn(events, day),
    box: { x: b.x + i * colW + pad, y: b.y + headH + pad, w: colW - 2 * pad, h: b.h - headH - 2 * pad },
  }));
  days.forEach((day, i) => {
    const x = b.x + i * colW;
    const isToday = day.key === c.today.key;
    if (isToday) out.push(rect({ x: x + 1, y: b.y, w: colW - 2, h: headH - 2 }, p.accent, 4));
    out.push(txt({ x: x + pad, y: b.y, w: colW - 2 * pad, h: headH - 2 }, heads[i]!, { size: hs, bold: true, color: isToday ? onFill(p.accent) : p.color, font: p.font, align: n === 1 ? 'left' : 'center' }));
    if (i > 0) out.push(vline(x, b.y, b.h, p.color, 1));
  });
  out.push(hline(b.x, b.y + headH, b.w, p.color, 1));
  if (n === 1 && !cells[0]!.evs.length) {
    out.push(txt({ ...cells[0]!.box, h: Math.min(cells[0]!.box.h, headH * 1.5) }, p.emptyText, { size: hs, color: p.color, font: p.font }));
    return;
  }
  const s = fitCellSize(c, cells, clamp(Math.round(Math.min(colW / 8, b.h / 8)), 11, 26));
  for (const cell of cells) drawCell(c, cell, s);
}

/**
 * Grid of weeks (Monday–Sunday): Month (with a title, days outside the month smaller)
 * or 2 weeks from Monday of this week. Rows and columns fill the whole frame.
 */
function viewWeeksGrid(c: Ctx, b: Box, events: Ev[], mode: 'month' | 'two_weeks'): void {
  const { ctx, p, out, tz } = c;
  const t = c.today;
  let start: Day;
  let weeks: number;
  let titleH = 0;
  if (mode === 'month') {
    const first = dayAt(t.y, t.M, 1, tz);
    start = addDays(first, -first.wd, tz);
    const daysInMonth = new Date(Date.UTC(t.y, t.M, 0)).getUTCDate();
    weeks = Math.ceil((first.wd + daysInMonth) / 7);
    titleH = Math.round(clamp(b.h * 0.075, 16, 36));
    const title = `${cap(MONTHS[t.M - 1]!)} ${t.y}`;
    out.push(txt({ x: b.x, y: b.y, w: b.w, h: titleH }, title, { size: fitSize(ctx, title, p.font, true, titleH * 0.75, b.w), bold: true, color: p.accent, font: p.font, align: 'center' }));
  } else {
    start = addDays(t, -t.wd, tz);
    weeks = 2;
  }
  const wdH = Math.round(clamp(b.h * 0.055, 12, 26));
  const colW = b.w / 7;
  const gridY = b.y + titleH + wdH;
  const cellH = (b.y + b.h - gridY) / weeks;
  const wdSize = Math.min(...WEEK_SHORT.map((w) => fitSize(ctx, w, p.font, true, wdH * 0.72, colW * 0.9)));
  WEEK_SHORT.forEach((w, i) => out.push(txt({ x: b.x + i * colW, y: b.y + titleH, w: colW, h: wdH }, w, { size: wdSize, bold: true, color: p.color, font: p.font, align: 'center' })));
  for (let r = 0; r <= weeks; r++) out.push(hline(b.x, gridY + r * cellH, b.w, p.color, 1));
  for (let i = 1; i < 7; i++) out.push(vline(b.x + i * colW, gridY, cellH * weeks, p.color, 1));

  const numSize = Math.round(clamp(cellH * 0.22, 12, 22));
  const numH = Math.round(numSize * 1.35);
  const pad = 4;
  // small cell: colored dots instead of text
  const textMode = colW >= 60 && cellH - numH - 4 >= 14;
  const cells: GridCell[] = [];
  for (let k = 0; k < weeks * 7; k++) {
    const day = addDays(start, k, tz);
    const x = b.x + (k % 7) * colW;
    const y = gridY + Math.floor(k / 7) * cellH;
    const dim = mode === 'month' && day.M !== t.M;
    const isToday = day.key === t.key;
    // with 2 weeks at the turn of the month "1 Dec", so it is clear where the new month starts
    const label = mode === 'two_weeks' && (k === 0 || day.d === 1) ? `${day.d} ${MONTHS[day.M - 1]!.slice(0, 3)}` : String(day.d);
    const nw = Math.ceil(textW(ctx, label, p.font, true, numSize) + numSize * 0.6);
    if (isToday) {
      out.push(frame({ x: x + 1.5, y: y + 1.5, w: colW - 3, h: cellH - 3 }, p.accent, 3));
      out.push(txt({ x: x + 3, y: y + 3, w: nw, h: numH - 2 }, label, { size: numSize, bold: true, color: onFill(p.accent), font: p.font, align: 'center', fill: p.accent, radius: 3 }));
    } else {
      out.push(txt({ x: x + 3, y: y + 3, w: nw, h: numH - 2 }, label, { size: dim ? numSize * 0.8 : numSize, bold: !dim, color: p.color, font: p.font, align: 'center' }));
    }
    const evs = eventsOn(events, day);
    if (!evs.length) continue;
    if (textMode) {
      cells.push({ day, evs, box: { x: x + pad, y: y + numH + 1, w: colW - 2 * pad, h: cellH - numH - 1 - pad } });
      continue;
    }
    // dots below the day number, in a low cell next to it
    const r = clamp(colW / 16, 2.5, 6);
    const below = cellH >= numH + 4 * r + 4;
    const x0 = below ? x + pad : x + 3 + nw + 3;
    const cy = below ? y + cellH - r - pad : y + 3 + (numH - 2) / 2;
    const max = Math.max(1, Math.floor((x + colW - pad - x0) / (r * 2.6)) - 1);
    evs.slice(0, max).forEach((e, i) => out.push(dot(x0 + r + i * r * 2.6, cy, r, e.color)));
    if (evs.length > max) out.push(txt({ x: x0 + max * r * 2.6, y: cy - 7, w: 12, h: 14 }, '+', { size: 12, bold: true, color: p.color, font: p.font }));
  }
  if (cells.length) {
    const s = fitCellSize(c, cells, clamp(Math.round(Math.min(colW / 7, cellH / 3)), 11, 22));
    for (const cell of cells) drawCell(c, cell, s);
  }
}

/** "today 18:00–19:30", "tomorrow, all day", "Friday 13 November – Sunday 15 November" */
function whenText(c: Ctx, e: Ev): string {
  const { tz } = c;
  const word = (ms: number) => {
    const k = formatPattern(new Date(ms), 'yyyy-MM-dd', tz);
    if (k === c.today.key) return 'today';
    if (k === addDays(c.today, 1, tz).key) return 'tomorrow';
    return formatPattern(new Date(ms), 'EEEE d MMMM', tz);
  };
  const hm = (ms: number) => formatPattern(new Date(ms), 'H:mm', tz);
  if (e.allDay) {
    const lastDay = e.end - 1;
    if (formatPattern(new Date(e.start), 'yyyy-MM-dd', tz) === formatPattern(new Date(lastDay), 'yyyy-MM-dd', tz)) return `${word(e.start)}, all day`;
    return `${word(e.start)} – ${word(lastDay)}`;
  }
  const sameDay = formatPattern(new Date(e.start), 'yyyy-MM-dd', tz) === formatPattern(new Date(e.end - 1), 'yyyy-MM-dd', tz);
  if (e.end <= e.start) return `${word(e.start)} ${hm(e.start)}`;
  return sameDay ? `${word(e.start)} ${hm(e.start)}–${hm(e.end)}` : `${word(e.start)} ${hm(e.start)} – ${word(e.end)} ${hm(e.end)}`;
}

/** ongoing and upcoming events and the "next" one among them (an event with a time takes priority) */
function pickNext(events: Ev[], nowMs: number): { upcoming: Ev[]; next: Ev | undefined } {
  const upcoming = events.filter((e) => e.end > nowMs || (e.end === e.start && e.start >= nowMs));
  return { upcoming, next: upcoming.find((e) => !e.allDay) ?? upcoming[0] };
}

function viewNext(c: Ctx, b: Box, events: Ev[]): void {
  const { ctx, p, out } = c;
  const nowMs = c.now.getTime();
  const { upcoming, next } = pickNext(events, nowMs);
  if (!next) {
    out.push(txt(b, p.emptyText, { size: clamp(b.h / 6, 12, 36), color: p.color, font: p.font, align: 'center' }));
    return;
  }
  let x = b.x;
  if (p.showCalendarBar) {
    const bw = Math.max(6, Math.round(b.w * 0.012));
    out.push(rect({ x, y: b.y, w: bw, h: b.h }, next.color));
    x += bw + Math.round(b.w * 0.025);
  }
  const w = b.x + b.w - x;
  const later = upcoming.filter((e) => e !== next && e.start >= next.start).slice(0, b.h >= 260 ? 3 : 0);
  const laterSize = clamp(Math.round(b.h / 16), 11, 22);
  const laterH = later.length ? Math.round(laterSize * 1.5) * (later.length + 1) : 0;
  const main: Box = { x, y: b.y, w, h: b.h - laterH };
  const ongoing = next.start <= nowMs;
  const label = ongoing ? 'Happening now' : 'Next event';
  const lh = Math.round(clamp(main.h * 0.13, 12, 34));
  out.push(txt({ x, y: main.y, w, h: lh }, label, { size: lh * 0.78, bold: true, color: p.accent, font: p.font }));
  const titleH = Math.round(main.h * 0.46);
  out.push({
    id: nid('t'),
    type: 'text',
    x,
    y: main.y + lh,
    w,
    h: titleH,
    props: { text: next.title, font: p.font, size: Math.round(clamp(titleH * 0.6, 14, 96)), minSize: 12, autoscale: true, bold: true, color: p.color, valign: 'middle', wrap: true, ellipsis: true, lineHeight: 1.1 },
  });
  const when = whenText(c, next);
  const wh = Math.round(main.h * 0.17);
  out.push(txt({ x, y: main.y + lh + titleH, w, h: wh }, when, { size: fitSize(ctx, when, p.font, true, wh * 0.7, w), bold: true, color: p.accent, font: p.font }));
  const meta = [next.location, next.calendarName].filter(Boolean).join(' · ');
  const mh = main.h - lh - titleH - wh;
  if (meta && mh >= 12) out.push(txt({ x, y: main.y + lh + titleH + wh, w, h: mh }, meta, { size: clamp(mh * 0.6, 10, wh * 0.55), color: p.color, font: p.font, valign: 'top' }));
  if (later.length) {
    const rowH = Math.round(laterSize * 1.5);
    const ly = b.y + b.h - laterH;
    out.push(hline(x, ly + 2, w, p.color, 1));
    out.push(txt({ x, y: ly + 4, w, h: rowH - 4 }, 'Later', { size: laterSize * 0.85, bold: true, color: p.color, font: p.font }));
    const timeW = Math.ceil(Math.max(...later.map((e) => textW(ctx, laterWhen(c, e), p.font, true, laterSize))) + laterSize * 0.8);
    later.forEach((e, i) => eventRow(c, { x, y: ly + rowH * (i + 1), w, h: rowH }, e, laterWhen(c, e), laterSize, Math.min(timeW, w * 0.45)));
  }
}

/** short "when" for the Later list: "18:00" today, otherwise "Mon 18:00" / "Mon all day" */
function laterWhen(c: Ctx, e: Ev): string {
  const k = formatPattern(new Date(e.start), 'yyyy-MM-dd', c.tz);
  const time = e.allDay ? 'all day' : formatPattern(new Date(e.start), 'HH:mm', c.tz);
  if (k === c.today.key) return time;
  if (k === addDays(c.today, 1, c.tz).key) return `tomorrow ${time}`;
  return `${formatPattern(new Date(e.start), 'EEE d MMM', c.tz)} ${time}`;
}

// ── entry point ──────────────────────────────────────────────────────────────

/**
 * Part of the frame cache key for the page's calendar elements: changes with the day (the "Today"
 * headings, the highlighted day) and with the Next event view also when the shown event
 * or its state (ongoing/starts) changes. The server handles changes of the data itself with its own key.
 */
export function calendarTimeKey(elements: readonly Element[], now: Date, cal: CalendarData | null | undefined, timeZone: string): string {
  let k = '';
  for (const el of elements) {
    if (el.hidden || el.type !== 'calendar') continue;
    k += `|${formatPattern(now, 'yyyy-MM-dd', timeZone)}`;
    if (el.props.view === 'next' && cal) {
      const { next } = pickNext(prepare(cal, el.props), now.getTime());
      k += `:${next?.src.id ?? '-'}:${next && next.start <= now.getTime() ? 1 : 0}`;
    }
  }
  return k;
}


export function expandCalendar(ctx: Ctx2D, el: CalendarEl, data: RenderData): ElementInput[] {
  const p = el.props;
  const b: Box = { x: el.x, y: el.y, w: el.w, h: el.h };
  const out: ElementInput[] = [];
  if (el.style.fill || el.style.pattern || (el.style.stroke && el.style.strokeWidth > 0)) out.push({ id: nid('bg'), type: 'rect', ...b, style: el.style });
  const pad = Math.max(4, Math.round(Math.min(b.w, b.h) * 0.03));
  let inner: Box = { x: b.x + pad, y: b.y + pad, w: b.w - 2 * pad, h: b.h - 2 * pad };
  const cal = data.calendar;
  if (!cal) {
    out.push(txt(inner, 'Calendar: loading…', { size: clamp(inner.h / 6, 10, 28), color: p.color, font: p.font, align: 'center', wrap: true }));
    return out;
  }
  if (!cal.calendars.length) {
    // a connected account without an enabled calendar ≠ no calendar connected
    const msg = cal.sources ? 'No calendar enabled – turn one on in Settings → Calendars' : 'No calendar connected';
    out.push(txt(inner, msg, { size: clamp(inner.h / 6, 10, 28), color: p.color, font: p.font, align: 'center', wrap: true }));
    return out;
  }
  // stale data mark (Google revoked the token, the source does not respond)
  if (cal.stale) {
    const fh = Math.round(clamp(inner.h * 0.05, 14, 20));
    const when = cal.syncedAt ? formatPattern(new Date(cal.syncedAt), 'd MMM H:mm', data.timeZone) : 'never';
    out.push(txt({ x: inner.x, y: inner.y + inner.h - fh, w: inner.w, h: fh }, `stale data · ${when}`, { size: fh * 0.85, bold: true, color: p.color === 'white' ? 'white' : 'red', font: p.font, align: 'right' }));
    inner = { ...inner, h: inner.h - fh - 2 };
  }
  const c: Ctx = { ctx, p, tz: data.timeZone, now: data.now, today: today(data.now, data.timeZone), out };
  const events = prepare(cal, p);
  switch (p.view) {
    case 'agenda':
      viewAgenda(c, inner, events);
      break;
    case 'days':
      viewDays(c, inner, events, clamp(p.dayCount ?? 3, 1, 7));
      break;
    case 'week':
      viewWeek(c, inner, events);
      break;
    case 'two_weeks':
    case 'month':
      viewWeeksGrid(c, inner, events, p.view);
      break;
    case 'next':
      viewNext(c, inner, events);
      break;
    case 'today_tomorrow':
    default:
      viewTodayTomorrow(c, inner, events);
  }
  return out;
}
