import { Element, type ElementInput, type FontFamily, type PaletteColor } from '@inkhub/protocol';
import type { Ctx2D } from './canvas.js';
import {
  formatDayMonth,
  formatEuro,
  formatTime,
  formatWeekdayDate,
  pluralWeek,
  thousands,
  type BoardItem,
  type RenderData,
  type SavingsKid,
  type StepsData,
} from './data.js';
import { countdownText, formatDateTimeEl } from './datetime.js';
import { fontString, wrapText } from './text.js';
import { evalCondition, hasBindings, resolveTemplate } from './bindings.js';
import { expandWeather } from './weather.js';
import { expandWarnings } from './warnings.js';
import { expandCalendar } from './calendar.js';
import { expandAlbum, expandBarcode, expandChart, expandClock, expandGauge, expandList, expandQr, expandTable } from './components.js';

/**
 * Dynamic widgets (board, steps) are expanded into basic elements before rendering
 * (text, rectangle, line). That way they go through the same crisp render as everything else.
 * The layout is ported from the original Python prototype; the px sizes are the same.
 */

const FONT: FontFamily = 'DejaVu Sans';
const MARGIN = 24;
const HEADER_H = 56;
const FOOTER_H = 40;
/** board: a narrower title strip, so more room is left for the notes */
const BOARD_HEADER_H = 40;
const BOARD_FOOTER_H = 36;
const LIST_SIZES = [40, 36, 32, 28, 24, 22, 20, 18];

type Box = { x: number; y: number; w: number; h: number };

let seq = 0;
function id(prefix: string): string {
  seq = (seq + 1) % 1_000_000;
  return `${prefix}~${seq}`;
}

function text(
  box: Box,
  value: string,
  o: { size: number; bold?: boolean; color?: PaletteColor; align?: 'left' | 'center' | 'right'; valign?: 'top' | 'middle' | 'bottom'; lineHeight?: number; wrap?: boolean; autoscale?: boolean; minSize?: number },
): ElementInput {
  return {
    id: id('t'),
    type: 'text',
    ...box,
    props: {
      text: value,
      font: FONT,
      size: o.size,
      bold: o.bold ?? false,
      color: o.color ?? 'black',
      align: o.align ?? 'left',
      valign: o.valign ?? 'top',
      lineHeight: o.lineHeight ?? 1.3,
      wrap: o.wrap ?? false,
      autoscale: o.autoscale ?? false,
      minSize: o.minSize ?? 12,
      ellipsis: true,
    },
  };
}

function rect(box: Box, style: { fill?: PaletteColor; stroke?: PaletteColor; strokeWidth?: number }): ElementInput {
  return { id: id('r'), type: 'rect', ...box, style: { fill: style.fill ?? null, stroke: style.stroke ?? null, strokeWidth: style.strokeWidth ?? 0 } };
}

function line(x1: number, y1: number, x2: number, y2: number, color: PaletteColor, width: number): ElementInput {
  return { id: id('l'), type: 'line', x: x1, y: y1, w: Math.abs(x2 - x1), h: Math.abs(y2 - y1), props: { x1: 0, y1: 0, x2: x2 - x1, y2: y2 - y1 }, style: { stroke: color, strokeWidth: width } };
}

function measure(ctx: Ctx2D, value: string, size: number, bold = false): number {
  ctx.font = fontString({ font: FONT, bold, italic: false }, size);
  return ctx.measureText(value).width;
}

function header(b: Box, accent: PaletteColor, left: string, right: string, h = HEADER_H): ElementInput[] {
  const fg: PaletteColor = accent === 'white' || accent === 'yellow' ? 'black' : 'white';
  // font by strip height: 56 px → 30/24 (steps), 40 px → 22/18 (board)
  const big = Math.round(h * 0.54);
  const small = Math.round(h * 0.43);
  return [
    rect({ x: b.x, y: b.y, w: b.w, h }, { fill: accent }),
    text({ x: b.x + MARGIN, y: b.y, w: b.w * 0.6, h }, left.toUpperCase(), { size: big, bold: true, color: fg, valign: 'middle' }),
    text({ x: b.x + b.w * 0.45, y: b.y, w: b.w * 0.55 - MARGIN, h }, right, { size: small, color: fg, align: 'right', valign: 'middle' }),
  ];
}

function footer(b: Box, left: string, right: string, h = FOOTER_H): ElementInput[] {
  if (!left && !right) return [];
  const top = b.y + b.h - h;
  return [
    line(b.x + MARGIN, top, b.x + b.w - MARGIN, top, 'black', 1),
    text({ x: b.x + MARGIN, y: top + 2, w: b.w / 2 - MARGIN, h: h - 4 }, left, { size: 20, valign: 'middle' }),
    text({ x: b.x + b.w / 2, y: top + 2, w: b.w / 2 - MARGIN, h: h - 4 }, right, { size: 20, align: 'right', valign: 'middle' }),
  ];
}

function centered(b: Box, big: string, small: string): ElementInput[] {
  const cy = b.y + b.h / 2;
  return [
    text({ x: b.x, y: cy - 18 - 40, w: b.w, h: 80 }, big, { size: 52, bold: true, align: 'center', valign: 'middle' }),
    text({ x: b.x, y: cy + 40 - 22, w: b.w, h: 44 }, small, { size: 26, align: 'center', valign: 'middle' }),
  ];
}

// ── board ────────────────────────────────────────────────────────────────────
/** Area for the notes between the header and the footer (each can be turned off). */
interface BoardArea {
  top: number;
  bottom: number;
  header: boolean;
  footer: boolean;
}

function boardArea(b: Box, header: boolean, footer: boolean): BoardArea {
  return { top: b.y + (header ? BOARD_HEADER_H : 0), bottom: b.y + b.h - (footer ? BOARD_FOOTER_H : 0), header, footer };
}

function boardSingle(b: Box, item: BoardItem, a: BoardArea): ElementInput[] {
  const boxY = a.top + (a.header ? 20 : 12);
  const boxH = a.bottom - boxY - (a.footer ? 14 : 12);
  return [
    text({ x: b.x + MARGIN, y: boxY, w: b.w - 2 * MARGIN, h: boxH }, item.text.trim() || '(empty note)', {
      size: 88,
      minSize: 18,
      autoscale: true,
      wrap: true,
      lineHeight: 1.32,
      valign: 'middle',
    }),
  ];
}

function boardList(ctx: Ctx2D, b: Box, items: BoardItem[], timeZone: string, a: BoardArea): ElementInput[] {
  const boxY = a.top + (a.header ? 14 : 10);
  const boxBottom = a.bottom - (a.footer ? 12 : 8);
  const boxH = boxBottom - boxY;

  let chosen!: { size: number; whoSize: number; whenSize: number; lineH: number; gap: number; textX: number; textW: number; wrapped: string[][] };
  for (const size of LIST_SIZES) {
    const whoSize = Math.max(20, size - 6);
    const whenSize = Math.max(16, size - 12);
    const lineH = Math.floor(size * 1.28);
    const gap = Math.max(10, Math.floor(size / 2));
    // the column with the initial and the time must fit at THIS font size
    const whoW = measure(ctx, 'W', whoSize, true);
    const whenW = measure(ctx, '88:88', whenSize);
    const textX = Math.floor(b.x + MARGIN + whoW + 12 + whenW + 18);
    const textW = b.x + b.w - textX - MARGIN;
    ctx.font = fontString({ font: FONT, bold: false, italic: false }, size);
    const wrapped = items.map((it) => {
      const w = wrapText(ctx, it.text.trim(), textW);
      return w.length ? w : [''];
    });
    chosen = { size, whoSize, whenSize, lineH, gap, textX, textW, wrapped };
    const total = wrapped.reduce((s, w) => s + w.length * lineH, 0) + gap * (items.length - 1);
    if (total <= boxH) break;
  }

  const { size, whoSize, whenSize, lineH, gap, textX, textW, wrapped } = chosen;
  const out: ElementInput[] = [];
  let y = boxY;
  for (const [i, it] of items.entries()) {
    if (y + lineH > boxBottom) break;
    const lines = wrapped[i]!;
    const room = Math.floor((boxBottom - y) / lineH);
    const shown = lines.slice(0, Math.max(1, room));
    const whenW = measure(ctx, '88:88', whenSize);
    out.push(
      text({ x: b.x + MARGIN, y, w: textX - b.x - MARGIN, h: lineH }, (it.sender || '?').trim().slice(0, 1).toUpperCase(), {
        size: whoSize,
        bold: true,
        color: 'blue',
        valign: 'middle',
      }),
      text({ x: textX - 18 - whenW - 8, y, w: whenW + 8, h: lineH }, formatTime(new Date(it.createdAt), timeZone), {
        size: whenSize,
        align: 'right',
        valign: 'middle',
      }),
      // the same wrapping as when choosing the size; on overflow truncates with "…"
      text({ x: textX, y, w: textW, h: shown.length * lineH }, it.text.trim(), { size, wrap: true, lineHeight: lineH / size }),
    );
    y += shown.length * lineH + gap;
  }
  return out;
}

/**
 * Board footer: below the line "◀ previous" on the left, "next ▶" on the right – what a short
 * press of the left and right white buttons shows (the same names as the "Buttons" element).
 * In the editor without a device, sample names.
 */
function boardFooter(b: Box, data: RenderData): ElementInput[] {
  const hints = data.buttons === undefined ? { left: 'Previous', right: 'Next' } : data.buttons;
  const left = hints?.left ? `◀ ${hints.left}` : '';
  const right = hints?.right ? `${hints.right} ▶` : '';
  return footer(b, left, right, BOARD_FOOTER_H);
}

export function expandBoard(ctx: Ctx2D, el: Extract<Element, { type: 'board' }>, data: RenderData): ElementInput[] {
  const b: Box = { x: el.x, y: el.y, w: el.w, h: el.h };
  const items = data.board ?? [];
  const p = el.props;
  const today = formatWeekdayDate(data.now, data.timeZone);
  const showHeader = p.showHeader !== false;
  const showFooter = p.showFooter !== false;
  const a = boardArea(b, showHeader, showFooter);
  const head = (right: string) => (showHeader ? header(b, p.accent, p.title, right, BOARD_HEADER_H) : []);
  const foot = showFooter ? boardFooter(b, data) : [];
  if (!items.length) {
    return [...head(today), ...centered({ x: b.x, y: a.top, w: b.w, h: a.bottom - a.top }, 'No notes', 'the board is all done'), ...foot];
  }
  if (items.length === 1) {
    const it = items[0]!;
    const at = new Date(it.createdAt);
    return [...head(`from ${it.sender}  ·  ${formatDayMonth(at, data.timeZone)}  ${formatTime(at, data.timeZone)}`), ...boardSingle(b, it, a), ...foot];
  }
  return [...head(today), ...boardList(ctx, b, items, data.timeZone, a), ...foot];
}

// ── steps ────────────────────────────────────────────────────────────────────
export function expandSteps(ctx: Ctx2D, el: Extract<Element, { type: 'steps' }>, data: RenderData): ElementInput[] {
  const b: Box = { x: el.x, y: el.y, w: el.w, h: el.h };
  const p = el.props;
  const steps: StepsData = data.steps ?? { people: [], updatedAt: null };
  const showHeader = p.showHeader !== false;
  const out: ElementInput[] = showHeader ? [...header(b, p.accent, p.title, formatWeekdayDate(data.now, data.timeZone))] : [];
  const people = steps.people;
  if (!people.length) return [...out, ...centered(b, 'No data', 'waiting for the first entry from Garmin')];

  // update time: "20:00", "7 Nov 20:00"; a stale entry in red
  const updated = steps.updatedAt ? new Date(steps.updatedAt) : null;
  const sameDay = (d: Date) => formatDayMonth(d, data.timeZone) === formatDayMonth(data.now, data.timeZone);
  const whenText = (d: Date) => (sameDay(d) ? formatTime(d, data.timeZone) : `${formatDayMonth(d, data.timeZone)} ${formatTime(d, data.timeZone)}`);
  const stale = !updated || data.now.getTime() - updated.getTime() > (p.staleAfterMin ?? 120) * 60_000;
  const stamp = updated ? whenText(updated) : '–';

  const UPDATED_H = 44;
  const footerOn = showHeader || p.showTotal !== false;
  // without a header: the update time is either a prominent row at the top or small right in the rows
  const inlineUpdated = !showHeader && p.updatedPos !== 'top';
  const top0 = showHeader ? b.y + HEADER_H : inlineUpdated ? b.y : b.y + UPDATED_H;
  const bottom0 = b.y + b.h - (footerOn ? FOOTER_H : 0);
  // in a tight widget smaller margins, so more room is left for the rows
  const tight = (bottom0 - top0 - 40) / people.length < 48;
  const top = top0 + (inlineUpdated ? 4 : tight ? 8 : showHeader ? 26 : 16);
  const bottom = bottom0 - (inlineUpdated ? 4 : tight ? 6 : 14);
  if (!showHeader && !inlineUpdated) {
    out.push(
      text({ x: b.x + MARGIN, y: b.y + 6, w: b.w - 2 * MARGIN, h: UPDATED_H }, `updated ${stamp}`, {
        size: 28,
        bold: true,
        color: stale ? 'red' : 'black',
        align: 'right',
        valign: 'middle',
      }),
    );
  }
  // A person's row: name, track and count on top; below it (if there is room) "as of HH:MM" and "of goal".
  // Everything is derived from the row height so the rows in a small widget do not overlap.
  const rowH = Math.max(12, Math.min(84, Math.floor((bottom - top) / people.length)));
  const twoLine = rowH >= 48;
  const mainH = twoLine ? Math.round(rowH * 0.62) : rowH;
  const subH = rowH - mainH;
  // in a narrow widget the font shrinks until the track has at least 40 px (otherwise it would have a negative width)
  let subSize = 0, nameSize = 0, nameW = 0, valSize = 0, valW = 0, barX = 0, barW = 0;
  for (let k = 1; ; k -= 0.1) {
    subSize = Math.max(9, Math.round(Math.max(11, Math.min(17, subH - 6)) * k));
    nameSize = Math.max(9, Math.round(Math.max(10, Math.min(30, Math.floor(mainH * 0.7))) * k));
    nameW = Math.min(190, Math.max(...people.map((q) => measure(ctx, q.name, nameSize, true))));
    valSize = Math.max(9, Math.round(Math.max(10, Math.min(34, Math.floor(mainH * 0.75))) * k));
    valW = Math.max(measure(ctx, '88,888  ✓', valSize, true), twoLine ? measure(ctx, 'of 88,888', subSize) : 0) + 16;
    barX = Math.round(b.x + MARGIN + nameW + 20);
    barW = Math.round(b.x + b.w - barX - MARGIN - valW);
    // single-line rows: next to the first track at least the time "20:40"
    const need = inlineUpdated && !twoLine ? 30 + 12 + measure(ctx, '88:88', Math.max(9, Math.round(13 * k)), true) : 40;
    if (barW >= need || k <= 0.45) break;
  }
  barW = Math.max(8, barW);
  const barH = Math.max(6, Math.min(26, Math.floor(mainH * 0.45)));
  const tick = Math.min(6, Math.floor((mainH - barH) / 2));

  // update time within the rows: under the first track (two-line rows), otherwise next to it
  // (the tracks get shorter by its width) – the widget height does not change
  if (inlineUpdated) {
    const color = stale ? 'red' : 'black';
    if (twoLine) {
      // under the first track; if the first one reached the goal (has no "of 10,000"), also under the step count
      const first = people[0]!;
      const w = first.steps >= Math.max(1, first.goal) ? b.x + b.w - MARGIN - barX : barW;
      const label = [`updated ${stamp}`, `upd. ${stamp}`].find((t) => measure(ctx, t, subSize, true) <= w) ?? stamp;
      out.push(text({ x: barX, y: top + mainH, w, h: subH }, label, { size: subSize, bold: true, color, valign: 'top', autoscale: true, minSize: 9 }));
    } else {
      // next to the first track, before the actual step count of the first row; the track must keep
      // at least 30 px, otherwise a smaller font, then just the time
      const first = people[0]!;
      const firstVal = thousands(first.steps) + (first.steps >= Math.max(1, first.goal) ? '  ✓' : '');
      const valueStart = b.x + b.w - MARGIN - measure(ctx, firstVal, valSize, true);
      const full = Math.max(10, Math.min(17, Math.floor(mainH * 0.6)));
      const short = updated ? formatTime(updated, data.timeZone) : '–';
      const options = [`upd. ${stamp}`, stamp, short].flatMap((label) => [full, 13, 11, 9].filter((s) => s <= full).map((size) => ({ label, size })));
      const barFor = (o: { label: string; size: number }) => Math.min(barW, Math.floor(valueStart - 24 - Math.ceil(measure(ctx, o.label, o.size, true)) - barX));
      const fit = options.find((o) => barFor(o) >= Math.min(barW, 30)) ?? options[options.length - 1]!;
      const tw = Math.ceil(measure(ctx, fit.label, fit.size, true));
      barW = Math.max(8, barFor(fit));
      out.push(text({ x: barX + barW + 8, y: top, w: tw + 4, h: mainH }, fit.label, { size: fit.size, bold: true, color, valign: 'middle' }));
    }
  }

  let y = top;
  for (const q of people) {
    const goal = Math.max(1, q.goal);
    const frac = Math.min(1, q.steps / goal);
    const done = q.steps >= goal;
    const by = y + Math.floor((mainH - barH) / 2);
    // a person with older data (their entry did not arrive this time): the time of their value under the name,
    // in a tight row at least a red name
    const own = q.updatedAt ? new Date(q.updatedAt) : null;
    const behind = !!own && !!updated && updated.getTime() - own.getTime() > 5 * 60_000;
    out.push(text({ x: b.x + MARGIN, y, w: nameW + 8, h: mainH }, q.name, { size: nameSize, bold: true, color: behind && !twoLine ? 'red' : 'black', valign: 'middle' }));
    if (behind && twoLine) {
      out.push(text({ x: b.x + MARGIN, y: y + mainH, w: nameW + 40, h: subH }, `as of ${whenText(own!)}`, { size: subSize, color: 'red', valign: 'top' }));
    }
    // track: 2 px outline; fill with a 2 px gap from the outline
    out.push(rect({ x: barX + 1, y: by + 1, w: barW - 2, h: barH - 2 }, { stroke: 'black', strokeWidth: 2 }));
    const fillW = Math.floor((barW - 4) * frac);
    if (fillW > 0) out.push(rect({ x: barX + 2, y: by + 2, w: fillW, h: barH - 4 }, { fill: done ? p.doneColor : 'black' }));
    // goal mark, until it is reached
    if (!done) out.push(line(barX + barW - 2, by - tick, barX + barW - 2, by + barH + tick, 'red', 2));
    out.push(
      text({ x: b.x + b.w - MARGIN - valW - 40, y, w: valW + 40, h: mainH }, thousands(q.steps) + (done ? '  ✓' : ''), {
        size: valSize,
        bold: true,
        color: done ? p.doneColor : 'black',
        align: 'right',
        valign: 'middle',
      }),
    );
    if (!done && twoLine) {
      out.push(text({ x: b.x + b.w - MARGIN - valW, y: y + mainH, w: valW, h: subH }, `of ${thousands(goal)}`, { size: subSize, align: 'right', valign: 'top' }));
    }
    y += rowH;
  }

  const total = people.reduce((s, q) => s + q.steps, 0);
  const totalText = p.showTotal !== false ? `total ${thousands(total)}` : '';
  return [...out, ...footer(b, totalText, showHeader ? `updated ${stamp}` : '')];
}

// ── savings ──────────────────────────────────────────────────────────────────
function ellipse(box: Box, style: { fill?: PaletteColor; stroke?: PaletteColor; strokeWidth?: number }): ElementInput {
  return { id: id('e'), type: 'ellipse', ...box, style: { fill: style.fill ?? null, stroke: style.stroke ?? null, strokeWidth: style.strokeWidth ?? 0 } };
}

/** Jar fill 0–1: toward the goal, without a goal toward the next level (by what was ever saved). */
function savingsFill(k: SavingsKid): number {
  if (k.goal && k.goal.targetCents > 0) return Math.max(0, Math.min(1, k.balanceCents / k.goal.targetCents));
  if (k.level.next && k.level.next.atCents > 0) return Math.max(0, Math.min(1, k.lifetimeCents / k.level.next.atCents));
  return 1;
}

/** "Lego: €7.50 to go", "Lego: you made it!", without a goal "€12 to level Banker" */
function savingsGoalText(k: SavingsKid): { text: string; done: boolean } {
  if (k.goal) {
    const left = k.goal.targetCents - k.balanceCents;
    return left <= 0 ? { text: `${k.goal.name}: you made it!`, done: true } : { text: `${k.goal.name}: ${formatEuro(left)} to go`, done: false };
  }
  if (k.level.next) return { text: `${formatEuro(Math.max(0, k.level.next.atCents - k.lifetimeCents))} to level ${k.level.next.name}`, done: false };
  return { text: 'top level!', done: true };
}

/** Variants from the longest: level · streak · badges; the first one that fits wins. */
function savingsGameOptions(k: SavingsKid): string[] {
  const streak = k.streakWeeks >= 2 ? k.streakWeeks : 0;
  const star = k.badges.length ? `★ ${k.badges.length}` : '';
  const join = (...xs: string[]) => xs.filter(Boolean).join(' · ');
  return [
    join(k.level.name, streak ? `streak ${streak} ${pluralWeek(streak)}` : '', star),
    join(k.level.name, streak ? `streak ${streak}` : '', star),
    join(k.level.name, star),
    k.level.name,
  ];
}

function fitFirst(ctx: Ctx2D, options: string[], size: number, width: number, bold = false): string {
  return options.find((t) => measure(ctx, t, size, bold) <= width) ?? options[options.length - 1]!;
}

/** Jar with a lid; filled with the kid's color and "coins" (ellipses) from the bottom, marks at 25/50/75 %. */
function savingsJar(b: Box, k: SavingsKid): ElementInput[] {
  const out: ElementInput[] = [];
  const lidH = Math.max(8, Math.round(b.h * 0.07));
  const lidW = Math.round(b.w * 0.72);
  out.push(rect({ x: b.x + (b.w - lidW) / 2, y: b.y, w: lidW, h: lidH }, { fill: 'black' }));
  const body: Box = { x: b.x, y: b.y + lidH + 2, w: b.w, h: b.h - lidH - 2 };
  const radius = Math.min(18, Math.round(b.w * 0.14));
  const inner: Box = { x: body.x + 5, y: body.y + 5, w: body.w - 10, h: body.h - 10 };
  const frac = savingsFill(k);
  const fillH = Math.round(inner.h * frac);
  if (fillH > 0) {
    const fill: Box = { x: inner.x, y: inner.y + inner.h - fillH, w: inner.w, h: fillH };
    out.push({ ...rect(fill, { fill: k.color === 'white' ? 'yellow' : k.color }), style: { fill: k.color === 'white' ? 'yellow' : k.color, stroke: null, strokeWidth: 0, radius: Math.max(0, radius - 5) } } as ElementInput);
    // coins: rows of ellipses from the bottom, every other row shifted
    const coinW = Math.max(14, Math.min(34, Math.round(inner.w / 3.4)));
    const coinH = Math.max(6, Math.round(coinW * 0.36));
    const coinFill: PaletteColor = k.color === 'yellow' || k.color === 'white' ? 'white' : 'yellow';
    const step = coinH + 4;
    for (let row = 0, cy = fill.y + fill.h - coinH - 4; cy >= fill.y + 2; row++, cy -= step) {
      const offset = row % 2 ? coinW * 0.55 : 6;
      for (let cx = inner.x + offset; cx + coinW <= inner.x + inner.w - 4; cx += coinW + 8) {
        out.push(ellipse({ x: Math.round(cx), y: Math.round(cy), w: coinW, h: coinH }, { fill: coinFill, stroke: 'black', strokeWidth: 1.5 }));
      }
    }
  }
  out.push({ ...rect(body, { stroke: 'black', strokeWidth: 3 }), style: { fill: null, stroke: 'black', strokeWidth: 3, radius } } as ElementInput);
  // marks 25/50/75 % on the right edge
  for (const q of [0.25, 0.5, 0.75]) {
    const ty = Math.round(inner.y + inner.h * (1 - q));
    out.push(line(body.x + body.w - 1, ty, body.x + body.w + Math.max(6, Math.round(b.w * 0.08)), ty, 'black', 2));
  }
  return out;
}

/** Polygon from absolute points (the protocol wants points 0–1 in the element box, max. 64). */
function poly(points: [number, number][], style: { fill?: PaletteColor; stroke?: PaletteColor; strokeWidth?: number }): ElementInput {
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  const w = Math.max(1, Math.max(...xs) - x);
  const h = Math.max(1, Math.max(...ys) - y);
  const pts = points.slice(0, 64).map(([px, py]) => [Math.min(1, Math.max(0, (px - x) / w)), Math.min(1, Math.max(0, (py - y) / h))] as [number, number]);
  return { id: id('p'), type: 'polygon', x, y, w, h, props: { points: pts }, style: { fill: style.fill ?? null, stroke: style.stroke ?? null, strokeWidth: style.strokeWidth ?? 0 } };
}

const fillOf = (k: SavingsKid): PaletteColor => (k.color === 'white' ? 'yellow' : k.color);
const coinOn = (k: SavingsKid): PaletteColor => (k.color === 'yellow' || k.color === 'white' ? 'white' : 'yellow');

/** Box with the given aspect ratio (width/height) centered in `b`. */
function fitBox(b: Box, ratio: number): Box {
  const w = Math.min(b.w, b.h * ratio);
  const h = w / ratio;
  return { x: Math.round(b.x + (b.w - w) / 2), y: Math.round(b.y + (b.h - h) / 2), w: Math.round(w), h: Math.round(h) };
}

/** Segment of an ellipse below the level `frac` (0–1) as a polygon. */
function ellipseFill(cx: number, cy: number, rx: number, ry: number, frac: number): [number, number][] {
  if (frac >= 0.999) return Array.from({ length: 48 }, (_, i) => [cx + rx * Math.cos((i / 48) * 2 * Math.PI), cy + ry * Math.sin((i / 48) * 2 * Math.PI)] as [number, number]);
  const dy = ry * (1 - 2 * frac);
  const t0 = Math.asin(Math.max(-1, Math.min(1, dy / ry)));
  const n = 40;
  return Array.from({ length: n + 1 }, (_, i) => {
    const t = t0 + ((Math.PI - 2 * t0) * i) / n;
    return [cx + rx * Math.cos(t), cy + ry * Math.sin(t)] as [number, number];
  });
}

/** Coins (flat ellipses) in rows in a rectangle; `inside` = only those that fit into the shape. */
function coinRows(area: Box, k: SavingsKid, inside: (x: number, y: number) => boolean, coinW: number): ElementInput[] {
  const out: ElementInput[] = [];
  const coinH = Math.max(6, Math.round(coinW * 0.36));
  const step = coinH + 4;
  for (let row = 0, cy = area.y + area.h - coinH - 4; cy >= area.y + 2; row++, cy -= step) {
    const offset = row % 2 ? coinW * 0.55 : 6;
    for (let cx = area.x + offset; cx + coinW <= area.x + area.w - 4; cx += coinW + 8) {
      if (![[cx, cy], [cx + coinW, cy], [cx, cy + coinH], [cx + coinW, cy + coinH]].every(([px, py]) => inside(px!, py!))) continue;
      out.push(ellipse({ x: Math.round(cx), y: Math.round(cy), w: coinW, h: coinH }, { fill: coinOn(k), stroke: 'black', strokeWidth: 1.5 }));
    }
  }
  return out;
}

/** Piggy from the side (snout on the right): the belly fills with the kid's color and coins, a coin above the slot. */
function savingsPiggy(area: Box, k: SavingsKid): ElementInput[] {
  const b = fitBox(area, 1.3);
  const out: ElementInput[] = [];
  const S = 'black';
  const sw = Math.max(2, Math.round(b.w / 70));
  // body
  const rx = b.w * 0.38;
  const ry = b.h * 0.3;
  const cx = b.x + b.w * 0.46;
  const cy = b.y + b.h * 0.52;
  // legs (behind the body)
  const legW = b.w * 0.09;
  const legH = b.h * 0.16;
  for (const fx of [-0.55, -0.3, 0.3, 0.55]) out.push({ ...rect({ x: cx + rx * fx - legW / 2, y: cy + ry * 0.72, w: legW, h: legH }, { fill: 'white', stroke: S, strokeWidth: sw }), style: { fill: 'white', stroke: S, strokeWidth: sw, radius: Math.round(legW / 3) } } as ElementInput);
  // tail: a short "curl" on the left
  const tx = cx - rx;
  const ty = cy - ry * 0.25;
  const tail: [number, number][] = [
    [tx + 2, ty],
    [tx - b.w * 0.05, ty - b.h * 0.04],
    [tx - b.w * 0.03, ty - b.h * 0.1],
    [tx - b.w * 0.08, ty - b.h * 0.08],
  ];
  for (let i = 0; i < tail.length - 1; i++) out.push(line(tail[i]![0], tail[i]![1], tail[i + 1]![0], tail[i + 1]![1], S, sw));
  // ear behind the head
  out.push(poly([[cx + rx * 0.35, cy - ry * 0.82], [cx + rx * 0.62, cy - ry * 1.45], [cx + rx * 0.75, cy - ry * 0.7]], { fill: 'white', stroke: S, strokeWidth: sw }));
  out.push(ellipse({ x: cx - rx, y: cy - ry, w: rx * 2, h: ry * 2 }, { fill: 'white' }));
  // fill and coins in the belly
  const frac = savingsFill(k);
  if (frac > 0.01) {
    const irx = rx - sw - 2;
    const iry = ry - sw - 2;
    out.push(poly(ellipseFill(cx, cy, irx, iry, frac), { fill: fillOf(k) }));
    const level = cy + iry - 2 * iry * frac;
    // coins only below the coin slot (otherwise they would cover it when the piggy is full)
    const coinTop = Math.max(level, cy - iry * 0.72);
    const inEllipse = (px: number, py: number) => py >= coinTop + 2 && ((px - cx) / (irx - 3)) ** 2 + ((py - cy) / (iry - 3)) ** 2 <= 1;
    out.push(...coinRows({ x: cx - irx, y: coinTop, w: irx * 2, h: cy + iry - coinTop }, k, inEllipse, Math.max(12, Math.round(rx / 3.2))));
  }
  out.push(ellipse({ x: cx - rx, y: cy - ry, w: rx * 2, h: ry * 2 }, { stroke: S, strokeWidth: sw + 1 }));
  // snout, nostrils, eye
  const sx = cx + rx * 0.9;
  const snW = b.w * 0.12;
  const snH = b.h * 0.2;
  out.push(ellipse({ x: sx - snW * 0.25, y: cy - snH * 0.65, w: snW, h: snH }, { fill: 'white', stroke: S, strokeWidth: sw }));
  for (const f of [0.3, 0.62]) out.push(ellipse({ x: sx - snW * 0.25 + snW * f, y: cy - snH * 0.65 + snH * 0.38, w: snW * 0.16, h: snH * 0.26 }, { fill: S }));
  out.push(ellipse({ x: cx + rx * 0.52, y: cy - ry * 0.45, w: b.w * 0.035, h: b.w * 0.035 }, { fill: S }));
  // coin slot and a coin above it
  const slotW = rx * 0.42;
  out.push({ ...rect({ x: cx - slotW / 2, y: cy - ry + sw + 3, w: slotW, h: Math.max(4, b.h * 0.035) }, { fill: S }), style: { fill: S, stroke: null, strokeWidth: 0, radius: 3 } } as ElementInput);
  const coinH = b.h * 0.15;
  out.push(ellipse({ x: cx - coinH * 0.22, y: cy - ry - coinH - b.h * 0.02, w: coinH * 0.44, h: coinH }, { fill: 'yellow', stroke: S, strokeWidth: sw }));
  return out;
}

/** Coin tower: coins pile up toward the goal (a dashed line with a flag at the top). */
function savingsCoins(area: Box, k: SavingsKid): ElementInput[] {
  const b = fitBox(area, 0.85);
  const out: ElementInput[] = [];
  const N = 16;
  const coinW = b.w * 0.62;
  const coinH = Math.max(8, (b.h * 0.82) / (N + 1.2));
  const ell = coinH * 1.7;
  const base = b.y + b.h - 4;
  const x0 = b.x + (b.w - coinW) / 2;
  out.push(line(b.x + 4, base, b.x + b.w - 4, base, 'black', 3));
  const count = Math.round(N * savingsFill(k));
  for (let i = 0; i < count; i++) {
    const jitter = ((i * 7) % 5) - 2;
    const y = base - (i + 1) * coinH - (ell - coinH);
    // side of the coin (kid's color) and top (yellow)
    out.push(rect({ x: x0 + jitter, y: y + ell / 2, w: coinW, h: coinH }, { fill: fillOf(k), stroke: 'black', strokeWidth: 1.5 }));
    out.push(ellipse({ x: x0 + jitter, y, w: coinW, h: ell }, { fill: 'yellow', stroke: 'black', strokeWidth: 1.5 }));
  }
  // goal: dashed line and flag
  const goalY = Math.round(base - N * coinH - (ell - coinH) + ell / 2);
  out.push({ ...line(b.x + 2, goalY, b.x + b.w - 2, goalY, 'red', 2), style: { stroke: 'red', strokeWidth: 2, dash: [8, 6] } } as ElementInput);
  const fx = b.x + b.w - 8;
  out.push(line(fx, goalY, fx, goalY - b.h * 0.12, 'black', 2));
  out.push(poly([[fx, goalY - b.h * 0.12], [fx - b.w * 0.16, goalY - b.h * 0.09], [fx, goalY - b.h * 0.06]], { fill: 'red' }));
  return out;
}

/** Thermometer: bulb at the bottom, the column rises toward the goal, scale 25/50/75 %. */
function savingsThermo(area: Box, k: SavingsKid): ElementInput[] {
  const b = fitBox(area, 0.5);
  const out: ElementInput[] = [];
  const bulb = b.w * 0.62;
  const tubeW = b.w * 0.32;
  const tx = b.x + (b.w - tubeW) / 2 - b.w * 0.08;
  const top = b.y + 4;
  const bulbY = b.y + b.h - bulb;
  const tubeH = bulbY - top + bulb * 0.3;
  const bx = tx + tubeW / 2 - bulb / 2;
  out.push({ ...rect({ x: tx, y: top, w: tubeW, h: tubeH }, { fill: 'white' }), style: { fill: 'white', stroke: null, strokeWidth: 0, radius: Math.round(tubeW / 2) } } as ElementInput);
  out.push(ellipse({ x: bx, y: bulbY, w: bulb, h: bulb }, { fill: fillOf(k), stroke: 'black', strokeWidth: 3 }));
  const innerTop = top + 6;
  const innerBottom = bulbY + 6;
  const fillTop = innerBottom - (innerBottom - innerTop) * savingsFill(k);
  out.push(rect({ x: tx + 6, y: fillTop, w: tubeW - 12, h: innerBottom - fillTop + 4 }, { fill: fillOf(k) }));
  out.push({ ...rect({ x: tx, y: top, w: tubeW, h: tubeH }, { stroke: 'black', strokeWidth: 3 }), style: { fill: null, stroke: 'black', strokeWidth: 3, radius: Math.round(tubeW / 2) } } as ElementInput);
  // covers the joint of the tube and the bulb
  out.push(ellipse({ x: bx + 3, y: bulbY + 3, w: bulb - 6, h: bulb - 6 }, { fill: fillOf(k) }));
  for (const q of [0.25, 0.5, 0.75, 1]) {
    const y = Math.round(innerBottom - (innerBottom - innerTop) * q);
    const x = tx + tubeW + 3;
    out.push(line(x, y, x + b.w * (q === 1 ? 0.18 : 0.1), y, q === 1 ? 'red' : 'black', q === 1 ? 3 : 2));
  }
  return out;
}

/** Mountain climb: the kid (a circle) climbs the slope, the walked part of the path in color, a flag at the top. */
function savingsMountain(area: Box, k: SavingsKid): ElementInput[] {
  const b = fitBox(area, 1.15);
  const out: ElementInput[] = [];
  const baseY = b.y + b.h - 3;
  const peak: [number, number] = [b.x + b.w * 0.6, b.y + b.h * 0.16];
  const left: [number, number] = [b.x + 2, baseY];
  out.push(poly([left, [b.x + b.w * 0.3, b.y + b.h * 0.55], [b.x + b.w * 0.42, b.y + b.h * 0.48], peak, [b.x + b.w * 0.78, b.y + b.h * 0.45], [b.x + b.w - 2, baseY]], { fill: 'white', stroke: 'black', strokeWidth: 3 }));
  // zigzag path from the foot to the peak
  const path: [number, number][] = [
    [b.x + b.w * 0.12, baseY - 6],
    [b.x + b.w * 0.52, b.y + b.h * 0.8],
    [b.x + b.w * 0.3, b.y + b.h * 0.62],
    [b.x + b.w * 0.56, b.y + b.h * 0.42],
    [b.x + b.w * 0.5, b.y + b.h * 0.3],
    [peak[0], peak[1] + 4],
  ];
  const segLen = path.slice(1).map((p, i) => Math.hypot(p[0] - path[i]![0], p[1] - path[i]![1]));
  const total = segLen.reduce((s, x) => s + x, 0);
  let left_ = total * savingsFill(k);
  let pos = path[0]!;
  for (let i = 0; i < segLen.length; i++) {
    const a = path[i]!;
    const c = path[i + 1]!;
    out.push({ ...line(a[0], a[1], c[0], c[1], 'black', 2), style: { stroke: 'black', strokeWidth: 2, dash: [5, 5] } } as ElementInput);
    if (left_ > 0) {
      const t = Math.min(1, left_ / segLen[i]!);
      const e: [number, number] = [a[0] + (c[0] - a[0]) * t, a[1] + (c[1] - a[1]) * t];
      out.push(line(a[0], a[1], e[0], e[1], fillOf(k), 6));
      pos = e;
      left_ -= segLen[i]!;
    }
  }
  // flag on the peak
  out.push(line(peak[0], peak[1], peak[0], peak[1] - b.h * 0.14, 'black', 3));
  out.push(poly([[peak[0], peak[1] - b.h * 0.14], [peak[0] + b.w * 0.14, peak[1] - b.h * 0.11], [peak[0], peak[1] - b.h * 0.08]], { fill: 'red' }));
  // kid: a circle with an outline
  const r = Math.max(8, b.w * 0.07);
  out.push(ellipse({ x: pos[0] - r, y: pos[1] - r * 2, w: r * 2, h: r * 2 }, { fill: fillOf(k), stroke: 'black', strokeWidth: 3 }));
  return out;
}

const LOOK_RATIO: Record<string, number> = { piggy: 1.3, coins: 0.85, thermo: 0.5, mountain: 1.15, jar: 0.8 };

function savingsFigure(look: string, b: Box, k: SavingsKid): ElementInput[] {
  if (look === 'coins') return savingsCoins(b, k);
  if (look === 'thermo') return savingsThermo(b, k);
  if (look === 'mountain') return savingsMountain(b, k);
  if (look === 'jar') return savingsJar(fitBox(b, LOOK_RATIO.jar!), k);
  return savingsPiggy(b, k);
}

export function expandSavings(ctx: Ctx2D, el: Extract<Element, { type: 'savings' }>, data: RenderData): ElementInput[] {
  const b: Box = { x: el.x, y: el.y, w: el.w, h: el.h };
  const p = el.props;
  const showHeader = p.showHeader !== false;
  const all = data.savings?.kids ?? [];
  const ids = new Set(p.kids ?? []);
  const kids = (ids.size ? all.filter((k) => ids.has(k.id)) : all).slice(0, 6);
  const total = kids.reduce((s, k) => s + k.balanceCents, 0);
  const out: ElementInput[] = showHeader ? header(b, p.accent, p.title, kids.length > 1 ? `total ${formatEuro(total)}` : formatWeekdayDate(data.now, data.timeZone), BOARD_HEADER_H) : [];
  const top = b.y + (showHeader ? BOARD_HEADER_H : 0);
  const area: Box = { x: b.x, y: top, w: b.w, h: b.y + b.h - top };
  if (!kids.length) return [...out, ...centered(area, 'The piggy bank is waiting', 'add kids and goals on the web: Data sources → Savings')];
  const game = p.showGame !== false;
  // figures only when there is room for them (otherwise rows with a bar)
  const figures = p.look !== 'bars' && kids.length <= 4 && area.h >= 280 && area.w / kids.length >= 150;
  // a standalone widget for one kid with their name in the header: the name is not repeated above the figure
  const nameInHeader = showHeader && kids.length === 1 && p.title.trim().toLowerCase() === kids[0]!.name.trim().toLowerCase();
  return [...out, ...(figures ? savingsFigures(ctx, area, kids, game, p.look ?? 'piggy', nameInHeader) : savingsBars(ctx, area, kids, game))];
}

function savingsFigures(ctx: Ctx2D, a: Box, kids: SavingsKid[], game: boolean, look: string, hideName = false): ElementInput[] {
  const out: ElementInput[] = [];
  const pad = Math.min(MARGIN, Math.round(a.w * 0.03));
  const colW = (a.w - 2 * pad) / kids.length;
  const nameH = hideName ? 0 : Math.max(28, Math.min(44, Math.round(a.h * 0.1)));
  const amountH = Math.max(30, Math.min(52, Math.round(a.h * 0.12)));
  const lineH = Math.max(18, Math.min(26, Math.round(a.h * 0.06)));
  const textH = amountH + lineH + (game ? lineH : 0) + 8;
  for (const [i, k] of kids.entries()) {
    const x = a.x + pad + i * colW;
    const inner = colW - 16;
    if (nameH) out.push(text({ x: x + 8, y: a.y + 8, w: inner, h: nameH }, k.name, { size: Math.round(nameH * 0.72), bold: true, align: 'center', valign: 'middle', autoscale: true, minSize: 14 }));
    const jarTop = a.y + 8 + (nameH ? nameH + 6 : 6);
    const jarH = Math.max(40, a.y + a.h - textH - 10 - jarTop);
    // figure at most 320 px wide (with one or two kids), centered in the column
    const figW = Math.min(inner, 320);
    out.push(...savingsFigure(look, { x: Math.round(x + (colW - figW) / 2), y: jarTop, w: figW, h: jarH }, k));
    let y = jarTop + jarH + 8;
    out.push(text({ x: x + 4, y, w: colW - 8, h: amountH }, formatEuro(k.balanceCents), { size: Math.round(amountH * 0.78), bold: true, align: 'center', valign: 'middle', autoscale: true, minSize: 16 }));
    y += amountH;
    const g = savingsGoalText(k);
    const sz = Math.round(lineH * 0.78);
    out.push(text({ x: x + 4, y, w: colW - 8, h: lineH }, g.text, { size: sz, bold: g.done, color: g.done ? 'green' : 'black', align: 'center', valign: 'middle', autoscale: true, minSize: 11 }));
    y += lineH;
    if (game) out.push(text({ x: x + 4, y, w: colW - 8, h: lineH }, fitFirst(ctx, savingsGameOptions(k), sz, colW - 8), { size: sz, color: 'blue', align: 'center', valign: 'middle', autoscale: true, minSize: 11 }));
  }
  return out;
}

function savingsBars(ctx: Ctx2D, a: Box, kids: SavingsKid[], game: boolean): ElementInput[] {
  const out: ElementInput[] = [];
  const rowH = Math.max(24, Math.min(110, Math.floor((a.h - 12) / kids.length)));
  const twoLine = rowH >= 52;
  const mainH = twoLine ? Math.round(rowH * 0.58) : rowH;
  const subH = rowH - mainH;
  const nameSize = Math.max(11, Math.min(30, Math.round(mainH * 0.62)));
  const nameW = Math.min(170, Math.max(...kids.map((k) => measure(ctx, k.name, nameSize, true))) + 10);
  const valSize = nameSize;
  const valW = Math.max(...kids.map((k) => measure(ctx, formatEuro(k.balanceCents), valSize, true))) + 12;
  const barX = a.x + MARGIN + nameW + 12;
  const barW = Math.max(30, a.x + a.w - MARGIN - valW - 12 - barX);
  const barH = Math.max(8, Math.min(28, Math.round(mainH * 0.5)));
  let y = a.y + 6;
  for (const k of kids) {
    out.push(text({ x: a.x + MARGIN, y, w: nameW, h: mainH }, k.name, { size: nameSize, bold: true, valign: 'middle' }));
    const by = y + Math.round((mainH - barH) / 2);
    const fw = Math.round((barW - 4) * savingsFill(k));
    if (fw > 0) out.push(rect({ x: barX + 2, y: by + 2, w: fw, h: barH - 4 }, { fill: k.color === 'white' ? 'yellow' : k.color }));
    out.push(rect({ x: barX + 1, y: by + 1, w: barW - 2, h: barH - 2 }, { stroke: 'black', strokeWidth: 2 }));
    for (const q of [0.25, 0.5, 0.75]) out.push(line(barX + Math.round(barW * q), by - 3, barX + Math.round(barW * q), by + 3, 'black', 2));
    out.push(text({ x: a.x + a.w - MARGIN - valW, y, w: valW, h: mainH }, formatEuro(k.balanceCents), { size: valSize, bold: true, align: 'right', valign: 'middle' }));
    if (twoLine) {
      const g = savingsGoalText(k);
      const subSize = Math.max(11, Math.min(18, subH - 8));
      const subW = a.x + a.w - MARGIN - barX;
      const sub = game ? fitFirst(ctx, [...savingsGameOptions(k).map((t) => `${g.text}  ·  ${t}`), g.text], subSize, subW) : g.text;
      out.push(text({ x: barX, y: y + mainH, w: subW, h: subH }, sub, { size: subSize, color: g.done ? 'green' : 'black', valign: 'top' }));
    }
    y += rowH;
  }
  return out;
}

// ── button hints ─────────────────────────────────────────────────────────────
/**
 * "◀ Steps" on the left and "Calendar ▶" on the right (or a single button). The font shrinks until
 * the text fits; a button without an action is left out. In the editor without a device, sample names.
 */
export function expandButtons(ctx: Ctx2D, el: Extract<Element, { type: 'buttons' }>, data: RenderData): ElementInput[] {
  const p = el.props;
  const hints = data.buttons ?? { left: 'Previous', right: 'Next', green: 'Refresh' };
  const label = (key: 'left' | 'right' | 'green'): string | null => {
    const name = hints[key];
    if (!name) return null;
    if (!p.arrows) return name;
    return key === 'left' ? `◀ ${name}` : key === 'right' ? `${name} ▶` : `● ${name}`;
  };
  const parts: { text: string; box: Box; align: 'left' | 'right' | 'center' }[] = [];
  const outer: Box = { x: el.x, y: el.y, w: el.w, h: el.h };
  // the element's own background/outline (e.g. a black strip) – would otherwise be lost by expanding
  const bg: ElementInput[] = el.style.fill || el.style.pattern || (el.style.stroke && el.style.strokeWidth > 0) ? [{ id: id('bg'), type: 'rect', ...outer, style: el.style }] : [];
  const pad = Math.max(4, Math.round(Math.min(outer.h * 0.25, 12)));
  const b: Box = { x: outer.x + pad, y: outer.y, w: Math.max(10, outer.w - 2 * pad), h: outer.h };
  const gap = 12;
  if (p.keys === 'left_right') {
    const half = (b.w - gap) / 2;
    const l = label('left');
    const r = label('right');
    if (l) parts.push({ text: l, box: { ...b, w: half }, align: 'left' });
    if (r) parts.push({ text: r, box: { ...b, x: b.x + half + gap, w: half }, align: 'right' });
  } else {
    const key = p.keys;
    const t = label(key);
    if (t) parts.push({ text: t, box: b, align: key === 'left' ? 'left' : key === 'right' ? 'right' : 'center' });
  }
  return [...bg, ...parts.map(({ text: value, box, align }) => {
    let size = Math.max(10, Math.min(p.size, Math.floor(box.h * 0.8)));
    ctx.font = fontString({ font: p.font, bold: p.bold, italic: false }, size);
    while (size > 12 && ctx.measureText(value).width > box.w) {
      size -= 1;
      ctx.font = fontString({ font: p.font, bold: p.bold, italic: false }, size);
    }
    const t = text(box, value, { size, bold: p.bold, color: p.color, align, valign: 'middle' });
    return { ...t, props: { ...(t.props as object), font: p.font } } as ElementInput;
  })];
}

// ── date/time and countdown ──────────────────────────────────────────────────
/**
 * Date/time and countdown are drawn exactly like single-line text: the same box, style,
 * rotation and render, without wrapping and autoscale, "…" on overflow. The id stays so
 * the editor knows which element did not fit.
 */
function timeAsText(el: Extract<Element, { type: 'datetime' | 'countdown' }>, value: string): Element {
  const { font, size, bold, italic, color, align, valign, lineHeight, padding } = el.props;
  return {
    ...el,
    type: 'text',
    props: { text: value, font, size, bold, italic, color, align, valign, lineHeight, padding, wrap: false, autoscale: false, minSize: size, ellipsis: true },
  };
}

/** Expands dynamic widgets into basic elements; leaves other elements as they are. */
export function expandWidgets(ctx: Ctx2D, elements: readonly Element[], data: RenderData, origin?: Map<string, string>): Element[] {
  const out: Element[] = [];
  let start = 0;
  const vars = data.vars ?? {};
  for (const source of elements) {
    if (source.hidden) continue;
    // visibility condition
    if (source.visibleIf && !evalCondition(source.visibleIf, vars, data.timeZone)) continue;
    // bindings in text
    let el: Element = source.type === 'text' && hasBindings(source.props.text) ? { ...source, props: { ...source.props, text: resolveTemplate(source.props.text, vars, data.timeZone) } } : source;
    // icon with a binding, e.g. `{{ weather.days.1.code | weather_icon }}`; empty = not-available
    if (el.type === 'icon' && hasBindings(el.props.name)) el = { ...el, props: { ...el.props, name: resolveTemplate(el.props.name, vars, data.timeZone).trim() || 'not-available' } };
    if (el.type === 'board') out.push(...expandBoard(ctx, el, data).map((e) => Element.parse(e)));
    else if (el.type === 'steps') out.push(...expandSteps(ctx, el, data).map((e) => Element.parse(e)));
    else if (el.type === 'savings') out.push(...expandSavings(ctx, el, data).map((e) => Element.parse(e)));
    else if (el.type === 'datetime') out.push(timeAsText(el, formatDateTimeEl(data.now, el.props)));
    else if (el.type === 'countdown') out.push(timeAsText(el, countdownText(data.now, el.props)));
    else if (el.type === 'weather') out.push(...expandWeather(ctx, el, data).map((e) => Element.parse(e)));
    else if (el.type === 'warnings') out.push(...expandWarnings(ctx, el, data).map((e) => Element.parse(e)));
    else if (el.type === 'calendar') out.push(...expandCalendar(ctx, el, data).map((e) => Element.parse(e)));
    else if (el.type === 'clock') out.push(...expandClock(el, data).map((e) => Element.parse(e)));
    else if (el.type === 'qr') out.push(...expandQr(el, vars, data.timeZone).map((e) => Element.parse(e)));
    else if (el.type === 'barcode') out.push(...expandBarcode(ctx, el, vars, data.timeZone).map((e) => Element.parse(e)));
    else if (el.type === 'chart') out.push(...expandChart(ctx, el, vars, data.timeZone).map((e) => Element.parse(e)));
    else if (el.type === 'table') out.push(...expandTable(el, vars, data.timeZone).map((e) => Element.parse(e)));
    else if (el.type === 'list') out.push(...expandList(ctx, el, vars, data.timeZone).map((e) => Element.parse(e)));
    else if (el.type === 'gauge') out.push(...expandGauge(el, vars, data.timeZone).map((e) => Element.parse(e)));
    else if (el.type === 'album') out.push(...expandAlbum(el, data).map((e) => Element.parse(e)));
    else if (el.type === 'buttons') out.push(...expandButtons(ctx, el, data).map((e) => Element.parse(e)));
    else out.push(el);
    // elements made from a widget → the widget id (e.g. for the "text did not fit" report)
    if (origin) for (let i = start; i < out.length; i++) if (out[i]!.id !== source.id) origin.set(out[i]!.id, source.id);
    start = out.length;
  }
  return out;
}
