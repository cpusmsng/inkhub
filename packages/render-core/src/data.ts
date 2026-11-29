import { formatPattern } from './datetime.js';

/**
 * Data for dynamic elements (board, steps, images). The server supplies it at render time;
 * a page without these elements does not need it.
 */

export interface BoardItem {
  id: number;
  text: string;
  sender: string;
  /** ISO creation time */
  createdAt: string;
}

export interface StepsData {
  /** a person's `updatedAt`: when their last value arrived (missing for old entries) */
  people: { name: string; steps: number; goal: number; updatedAt?: string }[];
  /** ISO time of the last entry (null = nothing has arrived yet) */
  updatedAt: string | null;
}

/** Kids' savings (the server computes balances and gamification, the render only draws them). */
export interface SavingsKid {
  id: string;
  name: string;
  /** jar color */
  color: import('@inkhub/protocol').PaletteColor;
  balanceCents: number;
  goal: { name: string; targetCents: number } | null;
  level: { n: number; name: string; next: { name: string; atCents: number } | null };
  /** everything ever saved (deposits, interest, bonuses) – the level is based on it */
  lifetimeCents: number;
  /** consecutive weeks with a deposit */
  streakWeeks: number;
  badges: { key: string; name: string }[];
  goalsDone: number;
}

export interface SavingsData {
  kids: SavingsKid[];
}

/** Decoded image in sRGB, 4 bytes per pixel. */
export interface RasterImage {
  width: number;
  height: number;
  rgba: Uint8Array | Uint8ClampedArray;
}

/** Icon ready to draw (Skia Image on the server, HTMLImageElement in the browser). */
export type IconImage = unknown;

export interface RenderData {
  /** render time (the date in the board header) */
  now: Date;
  /** IANA zone for displayed times */
  timeZone: string;
  board?: BoardItem[];
  steps?: StepsData | null;
  savings?: SavingsData | null;
  images?: ReadonlyMap<string, RasterImage>;
  /** weather by `locationKey` */
  weather?: ReadonlyMap<string, import('./weather.js').WeatherData>;
  /** icons by `<set>/<name>` (e.g. `color/rain`) */
  icons?: ReadonlyMap<string, IconImage>;
  /** events of all enabled calendars (window today to +35 days), from the server cache */
  calendar?: CalendarData;
  /** active weather warnings (MeteoAlarm) for the whole country; the widget filters by region */
  warnings?: WarningsData;
  /** values of the page data sources for `{{ … }}` bindings and `visibleIf` */
  vars?: Record<string, unknown>;
  /** what a short press of the buttons shows (the "Buttons" element); null = the button shows nothing */
  buttons?: ButtonHints | null;
}

export interface ButtonHints {
  /** left white (KEY2) */
  left: string | null;
  /** right white (KEY1) */
  right: string | null;
  /** green (KEY0) */
  green: string | null;
}

export interface CalendarInfo {
  /** `<source>/<calendar>` */
  id: string;
  name: string;
  color: import('@inkhub/protocol').PaletteColor;
}

export interface CalendarEvent {
  id: string;
  calendarId: string;
  title: string;
  /** ISO; for an all-day event midnight of the local start day */
  start: string;
  /** ISO, exclusive end (all-day: midnight of the day after the last day) */
  end: string;
  allDay: boolean;
  location: string | null;
  private: boolean;
}

export interface CalendarData {
  calendars: CalendarInfo[];
  events: CalendarEvent[];
  /** last successful sync; the widget shows a mark when the data is stale */
  syncedAt: string | null;
  stale: boolean;
  /** number of connected sources (Google accounts, ICS); 0 = nothing connected, otherwise just nothing is enabled */
  sources?: number;
}

export type WarningLevel = 'yellow' | 'orange' | 'red';

export interface WarningItem {
  id: string;
  level: WarningLevel;
  /** type of phenomenon as text, e.g. "Wind", "Black ice" */
  event: string;
  headline: string;
  description: string;
  /** ISO */
  onset: string | null;
  expires: string | null;
  /** codes and names of the regions it concerns */
  regions: { code: string; name: string }[];
}

export interface WarningsData {
  items: WarningItem[];
  fetchedAt: string | null;
}

export const DEFAULT_TIME_ZONE = 'Europe/Berlin';

export function defaultRenderData(): RenderData {
  return { now: new Date(), timeZone: DEFAULT_TIME_ZONE };
}

function parts(d: Date, timeZone: string, opts: Intl.DateTimeFormatOptions): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of new Intl.DateTimeFormat('en-GB', { timeZone, ...opts }).formatToParts(d)) out[p.type] = p.value;
  return out;
}

/** "14:05" in the given zone. */
export function formatTime(d: Date, timeZone: string): string {
  const p = parts(d, timeZone, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return `${p.hour}:${p.minute}`;
}

/** "8 Nov" in the given zone. */
export function formatDayMonth(d: Date, timeZone: string): string {
  return formatPattern(d, 'd MMM', timeZone);
}

/** "Sunday 8 Nov" – changes once a day, not every minute. */
export function formatWeekdayDate(d: Date, timeZone: string): string {
  return formatPattern(d, 'EEEE d MMM', timeZone);
}

/** Calendar day in the zone (cache key for pages with a date). */
export function localDateKey(d: Date, timeZone: string): string {
  const p = parts(d, timeZone, { year: 'numeric', month: '2-digit', day: '2-digit' });
  return `${p.year}-${p.month}-${p.day}`;
}

/** 12,345 – comma as the thousands separator. */
export function thousands(n: number): string {
  return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** `€42`, `€42.50`, `€1,250.05` (cents only when they are not zero) */
export function formatEuro(cents: number): string {
  const neg = cents < 0;
  const c = Math.abs(Math.round(cents));
  const whole = thousands(Math.floor(c / 100));
  const rest = c % 100;
  return `${neg ? '−' : ''}€${whole}${rest ? `.${String(rest).padStart(2, '0')}` : ''}`;
}

/** 1 week, 2 weeks */
export function pluralWeek(n: number): string {
  return n === 1 ? 'week' : 'weeks';
}

/** 1 note, 0 and 2+ notes. */
export function pluralNote(n: number): string {
  return n === 1 ? 'note' : 'notes';
}
