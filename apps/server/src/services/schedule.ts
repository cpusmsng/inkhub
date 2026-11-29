import { PlaylistItem, ScheduleRule, inQuietHours } from '@inkhub/protocol';

/**
 * Pure scheduling logic: rules by day and time, quiet hours,
 * battery saver by battery level. Everything in local time `timeZone` (e.g. Europe/Berlin) including
 * daylight saving changes. No DB, tests in `schedule.test.ts`.
 */

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  /** ISO 1 = Monday … 7 = Sunday */
  weekday: number;
  /** "HH:MM" */
  hhmm: string;
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(timeZone: string): Intl.DateTimeFormat {
  let f = fmtCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    });
    fmtCache.set(timeZone, f);
  }
  return f;
}

const WD: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

export function localParts(at: Date, timeZone: string): LocalParts {
  const p = Object.fromEntries(fmt(timeZone).formatToParts(at).map((x) => [x.type, x.value]));
  return {
    year: Number(p.year),
    month: Number(p.month),
    day: Number(p.day),
    weekday: WD[p.weekday ?? 'Mon'] ?? 1,
    hhmm: `${p.hour}:${p.minute}`,
  };
}

/** Time zone offset in ms (local − UTC) at the given moment. */
function offsetMs(at: Date, timeZone: string): number {
  const p = Object.fromEntries(fmt(timeZone).formatToParts(at).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/**
 * Local date and time → moment. A nonexistent time (02:30 when DST starts) moves
 * an hour forward, an ambiguous one (02:30 when DST ends) takes the first occurrence.
 */
export function zonedTime(year: number, month: number, day: number, hhmm: string, timeZone: string): Date {
  const [h, m] = hhmm.split(':').map(Number) as [number, number];
  const guess = Date.UTC(year, month - 1, day, h, m);
  // offset before and after a possible time change; a valid candidate has the same offset at its moment
  const before = offsetMs(new Date(guess - 12 * 3600_000), timeZone);
  const after = offsetMs(new Date(guess + 12 * 3600_000), timeZone);
  const valid = [guess - before, guess - after].filter((t, i) => offsetMs(new Date(t), timeZone) === (i === 0 ? before : after));
  const t = valid.length ? Math.min(...valid) : guess - before;
  return new Date(t);
}

/** Local date moved by `delta` days (calendar days, ignoring DST). */
function addDays(p: Pick<LocalParts, 'year' | 'month' | 'day'>, delta: number) {
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day + delta));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), weekday: ((d.getUTCDay() + 6) % 7) + 1 };
}

// ── rules ───────────────────────────────────────────────────────────────────

/** Is the rule active right now? A window over midnight belongs to the day it starts. */
export function ruleActive(rule: ScheduleRule, at: Date, timeZone: string): boolean {
  if (!rule.enabled || !rule.days.length) return false;
  const p = localParts(at, timeZone);
  if (rule.from === rule.to) return rule.days.includes(p.weekday);
  if (rule.from < rule.to) return rule.days.includes(p.weekday) && p.hhmm >= rule.from && p.hhmm < rule.to;
  // over midnight: the evening part today, the morning part belongs to yesterday
  if (p.hhmm >= rule.from) return rule.days.includes(p.weekday);
  if (p.hhmm < rule.to) return rule.days.includes(addDays(p, -1).weekday);
  return false;
}

/** The first active rule (order in the list = priority) whose page exists. */
export function activeRule(rules: readonly ScheduleRule[], at: Date, timeZone: string, pageExists: (id: string) => boolean = () => true): ScheduleRule | null {
  return rules.find((r) => ruleActive(r, at, timeZone) && pageExists(r.pageId)) ?? null;
}

/** Start and end of the rule window that starts on local day `d`. */
function windowOf(rule: ScheduleRule, d: { year: number; month: number; day: number }, timeZone: string): [Date, Date] {
  const start = rule.from === rule.to ? zonedTime(d.year, d.month, d.day, '00:00', timeZone) : zonedTime(d.year, d.month, d.day, rule.from, timeZone);
  const endDay = rule.from >= rule.to ? addDays(d, 1) : d;
  const end = zonedTime(endDay.year, endDay.month, endDay.day, rule.from === rule.to ? '00:00' : rule.to, timeZone);
  return [start, end];
}

/** The next moment after `at` when some rule starts or ends (for the wake-up). */
export function nextRuleBoundary(rules: readonly ScheduleRule[], at: Date, timeZone: string): Date | null {
  const today = localParts(at, timeZone);
  let best: number | null = null;
  for (const r of rules) {
    if (!r.enabled || !r.days.length) continue;
    for (let i = -1; i <= 8; i++) {
      const d = addDays(today, i);
      if (!r.days.includes(d.weekday)) continue;
      for (const t of windowOf(r, d, timeZone)) {
        const ms = t.getTime();
        if (ms > at.getTime() && (best === null || ms < best)) best = ms;
      }
    }
  }
  return best === null ? null : new Date(best);
}

/** End of the active rule window (pausing a rule with a button lasts until its end). */
export function ruleWindowEnd(rule: ScheduleRule, at: Date, timeZone: string): Date | null {
  const today = localParts(at, timeZone);
  for (let i = -1; i <= 0; i++) {
    const d = addDays(today, i);
    if (!rule.days.includes(d.weekday)) continue;
    const [s, e] = windowOf(rule, d, timeZone);
    if (s.getTime() <= at.getTime() && at.getTime() < e.getTime()) return e;
  }
  return null;
}

// ── quiet hours ─────────────────────────────────────────────────────────────

/** If it is quiet hours now, when they end; otherwise null. */
export function quietEndsAt(at: Date, from: string, to: string, timeZone: string): Date | null {
  const p = localParts(at, timeZone);
  if (!inQuietHours(p.hhmm, from, to)) return null;
  // the end is today if we are before it (morning or a window within the day), otherwise tomorrow
  const d = p.hhmm < to ? p : addDays(p, 1);
  return zonedTime(d.year, d.month, d.day, to, timeZone);
}

/** When quiet hours start next (after `at`); null if disabled. */
export function quietStartsAt(at: Date, from: string, to: string, timeZone: string): Date | null {
  if (from === to) return null;
  const p = localParts(at, timeZone);
  for (let i = 0; i <= 1; i++) {
    const d = addDays(p, i);
    const t = zonedTime(d.year, d.month, d.day, from, timeZone);
    if (t.getTime() > at.getTime()) return t;
  }
  return null;
}

// ── battery ─────────────────────────────────────────────────────────────────

export const SAVER_LOW_PCT = 20;
export const SAVER_CRITICAL_PCT = 10;
export const SAVER_CRITICAL_S = 7200;

/**
 * Battery saver: below 20 % double interval, below 10 % once every 2 h.
 * On USB or without battery data no change. Also returns whether earlier
 * wake-ups (rules, end of a message) should be ignored – below 10 % yes.
 */
export function batterySaver(intervalS: number, pct: number | null, usb: boolean | null): { intervalS: number; level: 'off' | 'low' | 'critical' } {
  if (usb || pct === null) return { intervalS, level: 'off' };
  if (pct < SAVER_CRITICAL_PCT) return { intervalS: Math.max(intervalS, SAVER_CRITICAL_S), level: 'critical' };
  if (pct < SAVER_LOW_PCT) return { intervalS: intervalS * 2, level: 'low' };
  return { intervalS, level: 'off' };
}

// ── playlist ────────────────────────────────────────────────────────────────

/** Playlist from the DB: new shape `[{pageId, durationS}]`, the old `["id", …]` is converted. */
export function parsePlaylist(json: string): PlaylistItem[] {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const out: PlaylistItem[] = [];
  for (const x of raw) {
    const r = PlaylistItem.safeParse(typeof x === 'string' ? { pageId: x } : x);
    if (r.success) out.push(r.data);
  }
  return out;
}

export function parseRules(json: string): ScheduleRule[] {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  return raw.map((x) => ScheduleRule.safeParse(x)).flatMap((r) => (r.success ? [r.data] : []));
}

/**
 * Time rotation: how many items to advance since `startedAt` when each lasts `durations[i]`
 * seconds. Returns the new index, when it started showing and how many seconds remain.
 */
export function advanceByTime(index: number, startedAt: Date, at: Date, durations: readonly number[]): { index: number; startedAt: Date; remainingS: number } {
  const n = durations.length;
  if (!n) return { index: 0, startedAt: at, remainingS: Infinity };
  let i = ((index % n) + n) % n;
  let start = startedAt.getTime();
  const total = durations.reduce((s, d) => s + d, 0) * 1000;
  // long pause (device offline): skip whole rounds at once
  if (total > 0 && at.getTime() - start > total) start += Math.floor((at.getTime() - start) / total) * total;
  for (let guard = 0; guard < 2 * n + 2; guard++) {
    const end = start + durations[i]! * 1000;
    if (at.getTime() < end) return { index: i, startedAt: new Date(start), remainingS: Math.ceil((end - at.getTime()) / 1000) };
    start = end;
    i = (i + 1) % n;
  }
  return { index: i, startedAt: new Date(start), remainingS: durations[i]! };
}
