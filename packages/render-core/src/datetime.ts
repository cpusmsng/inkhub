import type { Element } from '@inkhub/protocol';

/**
 * Date/time and day countdown in English, in any IANA zone.
 * The same code runs on the server (render, cache key) and in the browser (editor).
 */

type DateTimeEl = Extract<Element, { type: 'datetime' }>;
type CountdownEl = Extract<Element, { type: 'countdown' }>;

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const WEEKDAYS_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
/** "8 November" */
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export const DATETIME_PRESETS: Record<'time' | 'date' | 'weekday_date' | 'long', string> = {
  time: 'H:mm',
  date: 'd MMM yyyy',
  weekday_date: 'EEEE d MMMM',
  long: 'EEEE d MMMM yyyy',
};

interface Parts {
  y: number;
  M: number;
  d: number;
  H: number;
  m: number;
  wd: number;
}

function partsIn(d: Date, timeZone: string): Parts {
  const p: Record<string, string> = {};
  let tz = timeZone;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    tz = 'Europe/Berlin';
  }
  for (const x of new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    weekday: 'short',
    hourCycle: 'h23',
  }).formatToParts(d))
    p[x.type] = x.value;
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday ?? 'Sun');
  return { y: +p.year!, M: +p.month!, d: +p.day!, H: +p.hour!, m: +p.minute!, wd };
}

const TOKEN = /EEEE|EEE|MMMM|MMM|yyyy|MM|M|dd|d|HH|H|mm|'[^']*'/g;

/** Formats per the pattern; text in apostrophes is kept as is ('at' → at). */
export function formatPattern(d: Date, pattern: string, timeZone: string): string {
  const p = partsIn(d, timeZone);
  const pad = (n: number) => String(n).padStart(2, '0');
  return pattern.replace(TOKEN, (t) => {
    switch (t) {
      case 'EEEE':
        return WEEKDAYS[p.wd]!;
      case 'EEE':
        return WEEKDAYS_SHORT[p.wd]!;
      case 'MMMM':
        return MONTHS[p.M - 1]!;
      case 'MMM':
        return MONTHS_SHORT[p.M - 1]!;
      case 'yyyy':
        return String(p.y);
      case 'MM':
        return pad(p.M);
      case 'M':
        return String(p.M);
      case 'dd':
        return pad(p.d);
      case 'd':
        return String(p.d);
      case 'HH':
        return pad(p.H);
      case 'H':
        return String(p.H);
      case 'mm':
        return pad(p.m);
      default:
        return t.slice(1, -1);
    }
  });
}

export function patternOf(props: DateTimeEl['props']): string {
  return props.format === 'custom' ? props.pattern : DATETIME_PRESETS[props.format];
}

export function formatDateTimeEl(now: Date, props: DateTimeEl['props']): string {
  return formatPattern(now, patternOf(props), props.timeZone);
}

/** true when the text changes every minute (the editor warns: refresh on every wake-up). */
export function changesEveryMinute(props: DateTimeEl['props']): boolean {
  return /m{2}|H/.test(patternOf(props).replace(/'[^']*'/g, ''));
}

/** Number of days from today (in the zone) to `date`; negative = the date has passed. */
export function daysUntil(now: Date, date: string, timeZone: string): number {
  const p = partsIn(now, timeZone);
  const today = Date.UTC(p.y, p.M - 1, p.d);
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return Math.round((Date.UTC(y, m - 1, d) - today) / 86_400_000);
}

export function countdownText(now: Date, props: CountdownEl['props']): string {
  const n = daysUntil(now, props.date, props.timeZone);
  if (n === 0) return props.doneText;
  return props.template.replaceAll('{n}', String(Math.abs(n)));
}

/**
 * Part of the cache key per what the page's time elements show right now: the frame changes only
 * when the displayed text changes (the date once a day, a time with minutes every minute).
 */
export function timeKey(elements: readonly Element[], now: Date, timeZone = 'Europe/Berlin'): string {
  let k = '';
  for (const el of elements) {
    if (el.hidden) continue;
    if (el.type === 'datetime') k += `|${formatDateTimeEl(now, el.props)}`;
    else if (el.type === 'countdown') k += `|${countdownText(now, el.props)}`;
    else if (el.type === 'clock') k += `|${clockTime(now, el.props).key}`;
    else if (el.type === 'album') k += `|${albumImageId(el.props, now, timeZone) ?? '-'}`;
  }
  return k;
}

/** Types of elements whose image depends on time (the page cache key contains `timeKey`). */
export const TIME_ELEMENT_TYPES: ReadonlySet<Element['type']> = new Set(['datetime', 'countdown', 'clock', 'album']);

type ClockEl = Extract<Element, { type: 'clock' }>;

/**
 * Time for the analog clock in a zone: hours, minutes, seconds and a cache key. Without the second
 * hand the image changes once a minute (the minute hand jumps by whole minutes).
 */
export function clockTime(now: Date, props: Pick<ClockEl['props'], 'timeZone' | 'showSeconds'>): { h: number; m: number; s: number; key: string } {
  const p = partsIn(now, props.timeZone);
  const s = props.showSeconds ? now.getUTCSeconds() : 0;
  const pad = (n: number) => String(n).padStart(2, '0');
  return { h: p.H, m: p.m, s, key: `${pad(p.H)}:${pad(p.m)}${props.showSeconds ? `:${pad(s)}` : ''}` };
}

type AlbumEl = Extract<Element, { type: 'album' }>;

/** Deterministic "random" order (mulberry32), so the server and the editor pick the same. */
function shuffled(n: number, seed: number): number[] {
  let a = seed >>> 0;
  const rnd = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/**
 * Album image for a given time: windows of `intervalMin` minutes of local time (the daily window
 * starts at midnight in the zone). With `shuffle` the order changes in every round.
 */
export function albumImageId(props: Pick<AlbumEl['props'], 'images' | 'intervalMin' | 'order'>, now: Date, timeZone = 'Europe/Berlin'): string | null {
  const n = props.images.length;
  if (!n) return null;
  const p = partsIn(now, timeZone);
  const localMin = Date.UTC(p.y, p.M - 1, p.d, p.H, p.m) / 60_000;
  const slot = Math.floor(localMin / Math.max(1, props.intervalMin));
  const i = slot % n;
  const idx = props.order === 'shuffle' ? shuffled(n, Math.floor(slot / n))[i]! : i;
  return props.images[idx] ?? null;
}
