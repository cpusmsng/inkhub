import type { ScheduleRule } from '@inkhub/protocol';

/** Logic of the weekly Schedule timeline (no React, tests in program-model.test.ts). */

export const DAY_SHORT = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
export const DAY_LONG = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
export const SNAP_MIN = 15;
export const DAY_MIN = 24 * 60;

export const toMin = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
};
export const toHhmm = (min: number) => {
  const m = ((Math.round(min) % DAY_MIN) + DAY_MIN) % DAY_MIN;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};
export const snap = (min: number, step = SNAP_MIN) => Math.max(0, Math.min(DAY_MIN, Math.round(min / step) * step));

export interface Segment {
  /** 1 = Monday … 7 = Sunday */
  day: number;
  from: number;
  to: number;
  /** continued from the previous day (rule across midnight) */
  cont: boolean;
}

/**
 * Segments of a rule in the week. `from === to` = all day; `from > to` = across midnight (the rest
 * continues the next day, from Sunday to Monday).
 */
export function ruleSegments(rule: Pick<ScheduleRule, 'days' | 'from' | 'to'>): Segment[] {
  const f = toMin(rule.from);
  const t = toMin(rule.to);
  const out: Segment[] = [];
  for (const day of rule.days) {
    if (f === t) out.push({ day, from: 0, to: DAY_MIN, cont: false });
    else if (f < t) out.push({ day, from: f, to: t, cont: false });
    else {
      out.push({ day, from: f, to: DAY_MIN, cont: false });
      if (t > 0) out.push({ day: (day % 7) + 1, from: 0, to: t, cont: true });
    }
  }
  return out;
}

/** Quiet hours every day (usually across midnight). */
export function quietSegments(from: string, to: string): Segment[] {
  if (from === to) return [];
  return ruleSegments({ days: [1, 2, 3, 4, 5, 6, 7], from, to });
}

/** Automatic name: "Mon–Fri 06:00–08:30", "Sat, Sun all day". */
export function ruleName(rule: Pick<ScheduleRule, 'days' | 'from' | 'to'>): string {
  const days = [...rule.days].sort((a, b) => a - b);
  let dayText = '';
  if (days.length === 7) dayText = 'Every day';
  else {
    // shorten consecutive runs to "Mon–Fri"
    const parts: string[] = [];
    for (let i = 0; i < days.length; ) {
      let j = i;
      while (j + 1 < days.length && days[j + 1] === days[j]! + 1) j++;
      parts.push(j - i >= 2 ? `${DAY_SHORT[days[i]! - 1]}–${DAY_SHORT[days[j]! - 1]}` : days.slice(i, j + 1).map((d) => DAY_SHORT[d - 1]).join(', '));
      i = j + 1;
    }
    dayText = parts.join(', ') || 'No days';
  }
  return rule.from === rule.to ? `${dayText} all day` : `${dayText} ${rule.from}–${rule.to}`;
}

/** Stable color per page (index 1–6 into --rule-N). */
export function ruleColor(pageId: string): number {
  let h = 0;
  for (const c of pageId) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return (h % 6) + 1;
}

/** Monday = 1 … Sunday = 7 in the given time zone (default: the browser's). */
export function weekdayNow(now = new Date(), timeZone?: string): number {
  const wd = new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'short' }).format(now);
  return ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(wd) + 1;
}

export function minutesNow(now = new Date(), timeZone?: string): number {
  const [h, m] = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now).split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

/**
 * Editing a rule by dragging: move the whole block or one edge (in minutes, with snapping).
 * Moving keeps the length; an edge cannot be dragged past the other one (min. 15 min).
 */
export function dragRule(rule: Pick<ScheduleRule, 'from' | 'to'>, mode: 'move' | 'from' | 'to', deltaMin: number): { from: string; to: string } {
  const f = toMin(rule.from);
  let t = toMin(rule.to);
  if (t <= f) t += DAY_MIN;
  const d = Math.round(deltaMin / SNAP_MIN) * SNAP_MIN;
  if (mode === 'move') {
    const len = t - f;
    const nf = Math.max(0, Math.min(DAY_MIN - SNAP_MIN, f + d));
    return { from: toHhmm(nf), to: toHhmm(nf + len) };
  }
  if (mode === 'from') return { from: toHhmm(Math.max(0, Math.min(t - SNAP_MIN, f + d))), to: rule.to };
  return { from: rule.from, to: toHhmm(Math.max(f + SNAP_MIN, Math.min(f + DAY_MIN - SNAP_MIN, t + d))) };
}
