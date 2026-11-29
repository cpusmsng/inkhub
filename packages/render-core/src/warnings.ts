import type { Element, ElementInput, FontFamily, PaletteColor, Style } from '@inkhub/protocol';
import type { Ctx2D } from './canvas.js';
import type { RenderData, WarningItem, WarningLevel } from './data.js';
import { daysUntil, formatPattern } from './datetime.js';
import { fontString } from './text.js';

/**
 * Weather warnings via MeteoAlarm: expansion of the widget into basic elements.
 *
 * Level = badge color + number + text. The panel has no orange, therefore:
 * level 1 (yellow) = solid yellow, level 2 (orange) = red/yellow checkerboard (from a distance
 * it looks orange and cannot be confused with yellow or red), level 3 (red) = solid
 * red. The level number is in a white square so it is readable on any background.
 */

type Box = { x: number; y: number; w: number; h: number };
type WarningsEl = Extract<Element, { type: 'warnings' }>;

export const WARNING_LEVEL_RANK: Record<WarningLevel, number> = { yellow: 1, orange: 2, red: 3 };
export const WARNING_LEVEL_TEXT: Record<WarningLevel, string> = { yellow: 'Level 1 · yellow', orange: 'Level 2 · orange', red: 'Level 3 · red' };

/** Fill of the level badge (orange as a pattern of two palette colors). */
export function warningLevelStyle(level: WarningLevel): Partial<Style> {
  if (level === 'orange') return { pattern: { kind: 'checker50', fg: 'red', bg: 'yellow' } };
  return { fill: level === 'red' ? 'red' : 'yellow' };
}

/** Meteocons icon by the event name (from assets/weather); null = no icon. */
export function warningIcon(event: string): string | null {
  const e = event.toLowerCase();
  if (e.includes('hail')) return 'thunderstorms-hail';
  if (e.includes('thunder')) return 'thunderstorms-day-rain';
  if (e.includes('wind')) return 'wind';
  if (e.includes('avalanche')) return 'extreme-snow';
  if (e.includes('icing') || e.includes('ice') || e.includes('rime')) return 'sleet';
  if (e.includes('snow')) return 'snow';
  if (e.includes('fog')) return 'fog-day';
  if (e.includes('temperat') || e.includes('frost') || e.includes('cold') || e.includes('heat')) return 'thermometer';
  if (e.includes('flood')) return 'extreme-rain';
  if (e.includes('rain')) return 'rain';
  return null;
}

/** Warnings for a region (empty code = the whole country) from `minLevel`, valid at `now`, sorted. */
export function filterWarnings(items: readonly WarningItem[], region: { code: string; name: string }, minLevel: WarningLevel, now: Date): WarningItem[] {
  const nowMs = now.getTime();
  const name = region.name.trim().toLowerCase();
  return items
    .filter((i) => WARNING_LEVEL_RANK[i.level] >= WARNING_LEVEL_RANK[minLevel])
    .filter((i) => !i.expires || Date.parse(i.expires) > nowMs)
    // code, or the district name (the static code list may not match the feed)
    .filter((i) => !region.code || i.regions.some((r) => r.code === region.code || (!!name && r.name.toLowerCase() === name)))
    .sort((a, b) => WARNING_LEVEL_RANK[b.level] - WARNING_LEVEL_RANK[a.level] || (a.onset ?? '').localeCompare(b.onset ?? ''));
}

/** "14:00" (today), "tomorrow 6:00", "Tuesday 8:00", "12 Nov 8:00" – relative to today in the zone. */
function whenText(iso: string, now: Date, tz: string, sameDayAs?: string): string {
  const d = new Date(iso);
  const time = formatPattern(d, 'H:mm', tz);
  const key = formatPattern(d, 'yyyy-MM-dd', tz);
  if (sameDayAs && formatPattern(new Date(sameDayAs), 'yyyy-MM-dd', tz) === key) return time;
  const n = daysUntil(now, key, tz);
  if (n === 0) return time;
  if (n === 1) return `tomorrow ${time}`;
  if (n === -1) return `yesterday ${time}`;
  if (n > 1 && n < 7) return `${formatPattern(d, 'EEEE', tz)} ${time}`;
  return `${formatPattern(d, 'd MMM', tz)} ${time}`;
}

/** Validity time: "from tomorrow 2:00 until 8:00", "valid until 18:00". */
export function warningTimeText(w: Pick<WarningItem, 'onset' | 'expires'>, now: Date, tz: string): string {
  const started = !w.onset || Date.parse(w.onset) <= now.getTime();
  if (started) return w.expires ? `valid until ${whenText(w.expires, now, tz)}` : 'in effect';
  const from = whenText(w.onset!, now, tz);
  if (!w.expires) return `from ${from}`;
  return `from ${from} until ${whenText(w.expires, now, tz, w.onset!)}`;
}

/** "+1 more warning", "+3 more warnings" */
export function moreWarningsText(n: number): string {
  return n === 1 ? '+1 more warning' : `+${n} more warnings`;
}

// ── helper elements (as in weather.ts) ───────────────────────────────────────
let seq = 0;
const nid = (p: string) => `${p}~a${(seq = (seq + 1) % 1e6)}`;

function txt(
  b: Box,
  text: string,
  o: { size: number; bold?: boolean; color: PaletteColor; font: FontFamily; align?: 'left' | 'center' | 'right'; valign?: 'top' | 'middle' | 'bottom'; wrap?: boolean; lineHeight?: number },
): ElementInput {
  return {
    id: nid('t'),
    type: 'text',
    ...b,
    props: {
      text,
      font: o.font,
      size: Math.max(8, Math.round(o.size)),
      bold: o.bold ?? false,
      color: o.color,
      align: o.align ?? 'left',
      valign: o.valign ?? 'middle',
      wrap: o.wrap ?? false,
      ellipsis: true,
      lineHeight: o.lineHeight ?? 1.15,
    },
  };
}

function rect(b: Box, style: Partial<Style>): ElementInput {
  return { id: nid('r'), type: 'rect', ...b, style };
}

function line(x1: number, y1: number, x2: number, y2: number, color: PaletteColor, width: number): ElementInput {
  return { id: nid('l'), type: 'line', x: x1, y: y1, w: Math.abs(x2 - x1), h: Math.abs(y2 - y1), props: { x1: 0, y1: 0, x2: x2 - x1, y2: y2 - y1 }, style: { stroke: color, strokeWidth: width } };
}

function measure(ctx: Ctx2D, text: string, font: FontFamily, bold: boolean, size: number): number {
  ctx.font = fontString({ font, bold, italic: false }, Math.max(8, Math.round(size)));
  return ctx.measureText(text).width;
}

/** The text shrinks to fit the width (on a single line). */
function fitSize(ctx: Ctx2D, text: string, font: FontFamily, bold: boolean, size: number, maxW: number, min = 8): number {
  let s = Math.round(size);
  while (s > min && measure(ctx, text, font, bold, s) > maxW) s -= 1;
  return s;
}

/** Green circle with a white check mark (empty state). */
function okMark(x: number, y: number, s: number): ElementInput[] {
  const w = Math.max(2, Math.round(s * 0.13));
  return [
    { id: nid('ok'), type: 'ellipse', x, y, w: s, h: s, style: { fill: 'green' } },
    line(x + s * 0.27, y + s * 0.52, x + s * 0.44, y + s * 0.69, 'white', w),
    line(x + s * 0.42, y + s * 0.69, x + s * 0.75, y + s * 0.33, 'white', w),
  ];
}

/** "Camden, Islington, Hackney +12 regions" – as many as fit the width. */
function regionsSummary(ctx: Ctx2D, regions: WarningItem['regions'], font: FontFamily, size: number, maxW: number): string {
  const names = regions.map((r) => r.name);
  if (!names.length) return '';
  const regionsText = (n: number) => (n === 1 ? 'region' : 'regions');
  for (let k = names.length; k >= 1; k--) {
    const rest = names.length - k;
    const s = names.slice(0, k).join(', ') + (rest ? ` +${rest} ${regionsText(rest)}` : '');
    if (measure(ctx, s, font, false, size) <= maxW) return s;
  }
  return `${names.length} ${regionsText(names.length)}`;
}

export function expandWarnings(ctx: Ctx2D, el: WarningsEl, data: RenderData): ElementInput[] {
  const p = el.props;
  const c = p.color;
  const font = p.font;
  const b: Box = { x: el.x, y: el.y, w: el.w, h: el.h };
  const out: ElementInput[] = [];
  if (el.style.fill || el.style.pattern || (el.style.stroke && el.style.strokeWidth > 0)) out.push({ id: nid('bg'), type: 'rect', ...b, style: el.style });
  const pad = Math.max(4, Math.round(Math.min(b.w, b.h) * 0.03));
  const inner: Box = { x: b.x + pad, y: b.y + pad, w: Math.max(1, b.w - 2 * pad), h: Math.max(1, b.h - 2 * pad) };
  const regionName = p.region.code ? p.region.name : p.region.name || 'All regions';

  const wd = data.warnings;
  if (!wd || wd.fetchedAt === null) {
    out.push(txt(inner, 'Loading weather warnings…', { size: Math.min(26, inner.h / 3, inner.w / 12), color: c, font, align: 'center', wrap: true }));
    return out;
  }

  // header: region on the left, source on the right (CC BY 4.0 requires crediting the source)
  let area = inner;
  if (inner.h >= 110 && inner.w >= 220) {
    const hh = Math.round(Math.max(20, Math.min(28, inner.h * 0.1)));
    const srcSize = Math.max(15, Math.round(hh * 0.62));
    const src = 'MeteoAlarm';
    const srcW = Math.min(inner.w * 0.45, measure(ctx, src, font, false, srcSize) + 4);
    const title = `Warnings · ${regionName}`;
    out.push(txt({ x: inner.x, y: inner.y, w: inner.w - srcW - 8, h: hh }, title, { size: fitSize(ctx, title, font, true, hh * 0.8, inner.w - srcW - 8), bold: true, color: c, font }));
    out.push(txt({ x: inner.x + inner.w - srcW, y: inner.y, w: srcW, h: hh }, src, { size: srcSize, color: c, font, align: 'right' }));
    const ly = inner.y + hh + Math.round(hh * 0.2);
    out.push(line(inner.x, ly, inner.x + inner.w, ly, c, Math.max(1, Math.round(hh / 12))));
    const top = ly + Math.round(hh * 0.4);
    area = { x: inner.x, y: top, w: inner.w, h: inner.y + inner.h - top };
  }

  const items = filterWarnings(wd.items, p.region, p.minLevel, data.now);

  if (!items.length) {
    // empty state: green check mark + text (+ region when there is no header)
    const withRegion = area === inner;
    const s = Math.round(Math.max(12, Math.min(area.h * (withRegion ? 0.6 : 0.5), 72, area.w * 0.25)));
    const gap = Math.round(s * 0.3);
    const textW = area.w - s - gap;
    const size = fitSize(ctx, p.emptyText, font, true, Math.min(s * 0.55, 34), textW, 10);
    const y0 = area.y + (area.h - s) / 2;
    const tw = Math.min(textW, measure(ctx, p.emptyText, font, true, size) + 2);
    const x0 = area.x + (area.w - (s + gap + tw)) / 2;
    out.push(...okMark(x0, y0, s));
    if (withRegion) {
      out.push(txt({ x: x0 + s + gap, y: y0, w: textW, h: s * 0.62 }, p.emptyText, { size, bold: true, color: c, font }));
      out.push(txt({ x: x0 + s + gap, y: y0 + s * 0.6, w: textW, h: s * 0.4 }, regionName, { size: Math.min(size * 0.7, s * 0.32), color: c, font }));
    } else {
      out.push(txt({ x: x0 + s + gap, y: y0, w: textW, h: s }, p.emptyText, { size, bold: true, color: c, font }));
    }
    return out;
  }

  // Font size T (event name); time and description min. 15 px (a smaller font gets "broken" by the crisp render).
  // First try to shrink T, then drop description lines (2 → 1 → 0), only then "+N more".
  const showDesc = p.showDescription;
  const allRegions = !p.region.code;
  const Tmax = Math.max(12, Math.min(28, area.w / 24));
  const Tmin = Math.min(Tmax, 18);
  const sizes = (T: number) => ({ time: Math.max(Math.min(15, T), Math.round(T * 0.82)), desc: Math.max(Math.min(15, T), Math.round(T * 0.8)) });
  const rowNeed = (T: number, dl: number) => {
    const z = sizes(T);
    return T * 1.3 + z.time * 1.3 + (dl ? dl * z.desc * 1.22 + T * 0.2 : 0);
  };
  const gapOf = (T: number) => Math.round(T * 0.55);
  const fits = (T: number, dl: number) => Math.floor((area.h + gapOf(T)) / (rowNeed(T, dl) + gapOf(T)));
  let T = Tmin;
  let dl = showDesc ? 1 : 0;
  let ok = false;
  for (const lines of showDesc ? [2, 1, 0] : [0]) {
    for (let t = Tmax; t >= Tmin && !ok; t -= 1) if (fits(t, lines) >= items.length) (T = t), (dl = lines), (ok = true);
    if (ok) break;
  }
  const gap = gapOf(T);
  let shown = items;
  let more = 0;
  if (!ok) {
    // the last row belongs to "+N more"
    const moreH = Math.round(T * 1.2);
    const rows = Math.max(1, Math.floor((area.h - moreH + gap) / (rowNeed(T, dl) + gap)));
    shown = items.slice(0, rows);
    more = items.length - rows;
  }
  // free room goes to the description (up to 4 lines); without a description the row stays compact
  const rowH = more || dl < 2 ? rowNeed(T, dl) : Math.max(rowNeed(T, dl), Math.min(rowNeed(T, 4), (area.h - gap * (shown.length - 1)) / shown.length));
  const z = sizes(T);

  const bw = Math.round(T * 2.3);
  const iconSet = c === 'white' ? 'inverse' : 'color';
  shown.forEach((w, i) => {
    const y = area.y + i * (rowH + gap);
    const titleH = T * 1.3;
    const timeH = z.time * 1.3;
    // level badge over the full row height, number in a white square
    out.push(rect({ x: area.x, y, w: bw, h: rowH }, { ...warningLevelStyle(w.level), stroke: c === 'white' ? 'white' : 'black', strokeWidth: Math.max(1, Math.round(T / 14)) }));
    const sq = Math.round(Math.min(bw * 0.66, titleH + timeH - T * 0.5));
    const sx = area.x + (bw - sq) / 2;
    const sy = y + Math.round((titleH + timeH - sq) / 2);
    out.push(rect({ x: sx, y: sy, w: sq, h: sq }, { fill: 'white', stroke: 'black', strokeWidth: Math.max(1, Math.round(T / 16)), radius: Math.round(sq * 0.15) }));
    out.push(txt({ x: sx, y: sy, w: sq, h: sq }, String(WARNING_LEVEL_RANK[w.level]), { size: sq * 0.78, bold: true, color: 'black', font, align: 'center' }));

    const tx = area.x + bw + Math.round(T * 0.6);
    const tw = area.x + area.w - tx;
    // row 1: [icon] event (bold) … level on the right (shorter in a narrow box / just the number in the badge)
    const lvl = tw >= 480 ? WARNING_LEVEL_TEXT[w.level] : tw >= 300 ? `Level ${WARNING_LEVEL_RANK[w.level]}` : '';
    const lvlW = lvl ? Math.min(tw * 0.45, measure(ctx, lvl, font, false, z.time) + 2) : 0;
    const icon = warningIcon(w.event);
    const hasIcon = !!icon && !!data.icons?.has(`${iconSet}/${icon}`);
    const iw = hasIcon ? Math.round(titleH * 1.15) : 0;
    if (hasIcon) out.push({ id: nid('i'), type: 'icon', x: tx - Math.round(titleH * 0.08), y: y + (titleH - iw) / 2, w: iw, h: iw, props: { name: icon!, set: iconSet } });
    const evX = tx + (hasIcon ? iw + Math.round(T * 0.1) : 0);
    const evW = tw - (evX - tx) - lvlW - (lvl ? Math.round(T * 0.5) : 0);
    out.push(txt({ x: evX, y, w: evW, h: titleH }, w.event, { size: fitSize(ctx, w.event, font, true, T, evW, 12), bold: true, color: c, font }));
    if (lvl) out.push(txt({ x: tx + tw - lvlW, y, w: lvlW, h: titleH }, lvl, { size: z.time, color: c, font, align: 'right' }));
    // row 2: validity time (· districts for the whole country)
    const when = warningTimeText(w, data.now, data.timeZone);
    let second = when;
    if (allRegions && w.regions.length) {
      const whenW = measure(ctx, `${when} · `, font, false, z.time);
      const regs = regionsSummary(ctx, w.regions, font, z.time, tw - whenW - 4);
      if (regs) second = `${when} · ${regs}`;
    }
    out.push(txt({ x: tx, y: y + titleH, w: tw, h: timeH }, second, { size: z.time, color: c, font }));
    // description: the first paragraph (the second is usually general advice), wrapped and truncated "…"
    if (dl) {
      const desc = (w.description.split('\n')[0] || w.headline).trim();
      const dy = y + titleH + timeH + T * 0.2;
      const dh = y + rowH - dy;
      if (desc && dh >= z.desc) out.push(txt({ x: tx, y: dy, w: tw, h: dh }, desc, { size: z.desc, color: c, font, valign: 'top', wrap: true, lineHeight: 1.22 }));
    }
    if (i < shown.length - 1 || more) {
      const ly = Math.round(y + rowH + gap / 2);
      out.push({ ...line(tx, ly, area.x + area.w, ly, c, 1), style: { stroke: c, strokeWidth: 1, dash: [4, 4] } });
    }
  });
  if (more) {
    const y = area.y + shown.length * (rowH + gap);
    out.push(txt({ x: area.x, y, w: area.w, h: Math.min(T * 1.2, area.y + area.h - y) }, moreWarningsText(more), { size: z.time, bold: true, color: c, font }));
  }
  return out;
}
