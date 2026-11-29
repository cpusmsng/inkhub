import type { DataSource } from '@inkhub/protocol';
import type { GarminData } from './connectors/garmin.js';
import { formatEuro, formatPattern, weatherVars, type SavingsData, type CalendarData, type StepsData, type WarningsData, type WeatherData } from '@inkhub/render-core';

/**
 * Values of the page data sources for bindings `{{ name.field }}`. The editor shows them as a
 * clickable tree.
 */

export interface VarsDeps {
  now: Date;
  timeZone: string;
  weather: (loc: { lat: number; lon: number; name: string }) => WeatherData | null;
  device: () => Record<string, unknown> | null;
  board: () => { text: string; sender: string; createdAt: string }[];
  steps: () => StepsData;
  push: (key: string) => unknown;
  calendar?: () => CalendarData | null;
  warnings?: () => WarningsData | null;
  /** data of a custom source from the registry (`services/sources.ts`) */
  custom?: (id: string) => unknown;
  /** Garmin connector (null = not connected); `kidName` = kid name from the settings */
  garmin?: () => GarminData | null;
  garminKidName?: (k: { id: string; name: string }) => string;
  savings?: () => SavingsData | null;
}

/** Savings for bindings: `{{ savings.kids.0.balance_text }}`, `{{ savings.total_text }}` */
export function savingsVars(s: SavingsData | null): Record<string, unknown> {
  const kids = s?.kids ?? [];
  const total = kids.reduce((a, k) => a + k.balanceCents, 0);
  return {
    total: total / 100,
    total_text: formatEuro(total),
    kids: kids.map((k) => ({
      name: k.name,
      balance: k.balanceCents / 100,
      balance_text: formatEuro(k.balanceCents),
      goal: k.goal?.name ?? null,
      goal_amount: k.goal ? k.goal.targetCents / 100 : null,
      remaining: k.goal ? Math.max(0, k.goal.targetCents - k.balanceCents) / 100 : null,
      remaining_text: k.goal ? formatEuro(Math.max(0, k.goal.targetCents - k.balanceCents)) : null,
      percent: k.goal ? Math.min(100, Math.round((100 * k.balanceCents) / k.goal.targetCents)) : null,
      done: !!k.goal && k.balanceCents >= k.goal.targetCents,
      level: k.level.name,
      level_number: k.level.n + 1,
      next_level: k.level.next?.name ?? null,
      streak: k.streakWeeks,
      badges: k.badges.map((b) => b.name),
      badge_count: k.badges.length,
    })),
  };
}

/** Garmin activity types as text (others: the key with spaces). */
const ACTIVITY_TYPE: Record<string, string> = {
  running: 'running',
  trail_running: 'trail running',
  treadmill_running: 'treadmill',
  track_running: 'track running',
  cycling: 'cycling',
  road_biking: 'road cycling',
  mountain_biking: 'mountain biking',
  indoor_cycling: 'indoor cycling',
  gravel_cycling: 'gravel',
  e_bike_fitness: 'e-bike',
  walking: 'walking',
  hiking: 'hiking',
  lap_swimming: 'swimming',
  open_water_swimming: 'swimming',
  swimming: 'swimming',
  strength_training: 'strength training',
  cardio: 'cardio',
  yoga: 'yoga',
  pilates: 'pilates',
  resort_skiing_snowboarding_ws: 'skiing',
  backcountry_skiing: 'ski touring',
  cross_country_skiing_ws: 'cross-country skiing',
  elliptical: 'elliptical',
  rowing: 'rowing',
  indoor_rowing: 'rowing machine',
  tennis: 'tennis',
  other: 'other',
};

export function activityTypeText(key: string): string {
  return ACTIVITY_TYPE[key] ?? key.replace(/_/g, ' ');
}

/** `1:05` (h:mm) or `42 min` */
function durationText(s: number | null): string | null {
  if (s === null) return null;
  const m = Math.round(s / 60);
  return m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}` : `${m} min`;
}

export function garminVars(g: GarminData | null, now: Date, tz: string, kidName?: (k: { id: string; name: string }) => string): Record<string, unknown> {
  if (!g) return { connected: false, kids: [], steps: null, goal: null, done: false, activities: [], last: null, activity_count: 0, updated: null };
  const today = formatPattern(now, 'yyyy-MM-dd', tz) === g.date;
  const steps = today ? g.steps : null;
  const acts = g.activities.map((a) => {
    const start = a.start ? new Date(a.start) : null;
    return {
      name: a.name,
      type: activityTypeText(a.type),
      type_key: a.type,
      start: a.start,
      date: start ? formatPattern(start, 'd MMM', tz) : null,
      day: start ? formatPattern(start, 'EEEE', tz) : null,
      time: start ? formatPattern(start, 'H:mm', tz) : null,
      today: start ? formatPattern(start, 'yyyy-MM-dd', tz) === formatPattern(now, 'yyyy-MM-dd', tz) : false,
      distance_km: a.distanceM !== null ? Math.round(a.distanceM / 100) / 10 : null,
      duration: durationText(a.durationS),
      duration_min: a.durationS !== null ? Math.round(a.durationS / 60) : null,
      calories: a.calories !== null ? Math.round(a.calories) : null,
      heart_rate: a.avgHr !== null ? Math.round(a.avgHr) : null,
      steps: a.steps,
    };
  });
  const kids = today
    ? (g.kids ?? []).map((k) => ({ name: kidName?.(k) ?? k.name, steps: k.steps, goal: k.goal, done: k.steps !== null && k.goal !== null && k.steps >= k.goal }))
    : [];
  return {
    connected: true,
    kids,
    // steps only for today (nothing after midnight until the first sync)
    steps,
    goal: today ? g.goal : null,
    done: steps !== null && g.goal !== null && steps >= g.goal,
    activities: acts,
    last: acts[0] ?? null,
    activity_count: acts.length,
    updated: g.updatedAt,
  };
}

/** Values for all page sources + the built-in `time`. */
export function buildVars(sources: Record<string, DataSource>, d: VarsDeps): Record<string, unknown> {
  const out: Record<string, unknown> = {
    time: {
      now: d.now.toISOString(),
      clock: formatPattern(d.now, 'H:mm', d.timeZone),
      date: formatPattern(d.now, 'd MMM yyyy', d.timeZone),
      day: formatPattern(d.now, 'EEEE', d.timeZone),
      day_and_date: formatPattern(d.now, 'EEEE d MMMM', d.timeZone),
    },
  };
  for (const [id, src] of Object.entries(sources)) {
    switch (src.type) {
      case 'weather':
        out[id] = weatherVars(d.weather(src.location), src.location.name, d.now, d.timeZone);
        break;
      case 'device':
        out[id] = d.device() ?? {};
        break;
      case 'board': {
        const items = d.board();
        const last = items[items.length - 1];
        out[id] = { count: items.length, notes: items.map((x) => ({ text: x.text, author: x.sender, time: x.createdAt })), last: last ? { text: last.text, author: last.sender, time: last.createdAt } : null };
        break;
      }
      case 'steps': {
        const s = d.steps();
        out[id] = { total: s.people.reduce((a, p) => a + p.steps, 0), people: s.people.map((p) => ({ name: p.name, steps: p.steps, goal: p.goal, done: p.steps >= p.goal })), updated: s.updatedAt };
        break;
      }
      case 'push':
        out[id] = d.push(src.key) ?? null;
        break;
      case 'custom':
        out[id] = d.custom?.(src.source) ?? null;
        break;
      case 'garmin':
        out[id] = garminVars(d.garmin?.() ?? null, d.now, d.timeZone, d.garminKidName);
        break;
      case 'savings':
        out[id] = savingsVars(d.savings?.() ?? null);
        break;
      case 'calendar': {
        const c = d.calendar?.() ?? null;
        const ids = new Set(src.calendars);
        const events = (c?.events ?? []).filter((e) => !ids.size || ids.has(e.calendarId));
        const todayKey = formatPattern(d.now, 'yyyy-MM-dd', d.timeZone);
        const map = (e: (typeof events)[number]) => ({ title: e.title, start: e.start, end: e.end, all_day: e.allDay, location: e.location });
        const upcoming = events.filter((e) => Date.parse(e.end) > d.now.getTime());
        out[id] = {
          today: events.filter((e) => formatPattern(new Date(e.start), 'yyyy-MM-dd', d.timeZone) <= todayKey && Date.parse(e.end) > d.now.getTime()).map(map),
          next: upcoming[0] ? map(upcoming[0]) : null,
          events: upcoming.slice(0, 50).map(map),
        };
        break;
      }
      case 'warnings': {
        const w = d.warnings?.() ?? null;
        const items = (w?.items ?? []).filter((x) => !src.region || x.regions.some((r) => r.code === src.region));
        // level as a word (for text) and as a number 1–3 (for conditions: `warnings.highest_level >= 2`)
        const LEVEL = { yellow: { text: 'yellow', n: 1 }, orange: { text: 'orange', n: 2 }, red: { text: 'red', n: 3 } } as const;
        const top = items.reduce<number>((m, x) => Math.max(m, LEVEL[x.level].n), 0);
        out[id] = {
          count: items.length,
          highest: top ? Object.values(LEVEL).find((l) => l.n === top)!.text : null,
          highest_level: top,
          warnings: items.map((x) => ({ event: x.event, color: LEVEL[x.level].text, level: LEVEL[x.level].n, headline: x.headline, from: x.onset, to: x.expires })),
        };
        break;
      }
    }
  }
  return out;
}
