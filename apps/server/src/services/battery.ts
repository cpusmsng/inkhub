import { and, asc, desc, eq, gte } from 'drizzle-orm';
import type { Telemetry } from '@inkhub/protocol';
import { schema, type Db } from '../db/index.js';
import type { Device } from './display.js';
import type { WebhookService } from './webhooks.js';

/**
 * Battery and restarts (firmware 0.3.1): `reset` events
 * from telemetry, battery health analysis over 7 days and the `device.battery_warning` webhook
 * (at most once per 24 h). Thresholds and reasons in BATTERY_THRESHOLDS.
 */

const DAY_MS = 86400_000;

export const BATTERY_THRESHOLDS = {
  /** the analysis covers the last 7 days */
  windowDays: 7,
  /** sag under load (rest − minimum during Wi-Fi/refresh), median of measurements on battery */
  sagWatchMv: 250,
  sagBadMv: 400,
  /** minimum under load with a charged battery (rest at least chargedRestMv) */
  chargedRestMv: 3700,
  loadWatchMv: 3450,
  loadBadMv: 3300,
  /** drop of the resting voltage within 24 h on battery (the first 2 h after unplugging USB do not count) */
  dropWatchMv: 200,
  dropBadMv: 350,
  /** jump of the % estimate between neighbouring measurements on battery (at most 3 h apart) */
  pctJump: 15,
  pctJumpCount: 2,
  /** below this voltage before power-off the battery is empty, not necessarily worn out */
  emptyMv: 3450,
  /** unexplained power-ons (after sleep, voltage fine) within 7 days */
  powerOnWatch: 3,
  /** minimum measurements on battery for the "looks fine" verdict */
  minSamples: 3,
} as const;

export type Severity = 'info' | 'watch' | 'bad';
export type HealthLevel = 'unknown' | 'ok' | 'watch' | 'bad';

export interface HealthReason {
  code: string;
  severity: Severity;
  text: string;
}

export interface BatteryHealth {
  level: HealthLevel;
  verdict: string;
  reasons: HealthReason[];
  stats: {
    samples: number;
    rest_mv: number | null;
    sag_median_mv: number | null;
    sag_max_mv: number | null;
    load_min_mv: number | null;
    drop_24h_mv: number | null;
    pct_jumps: number;
    brownouts: number;
    died_awake: number;
    power_ons: number;
    crashes: number;
  };
  updated_at: string;
}

/** `reset` event in device_events (detail JSON). */
export interface ResetDetail {
  reason: string;
  legacy?: boolean;
  boot_count?: number | null;
  source?: string | null;
  usb?: boolean | null;
  rest_mv?: number | null;
  prev_state?: string | null;
  prev_phase?: string | null;
  prev_rest_mv?: number | null;
  prev_min_mv?: number | null;
  prev_last_mv?: number | null;
  prev_uptime_ms?: number | null;
  prev_at?: string | null;
  prev_refresh_at?: string | null;
  fw?: string | null;
  brownouts?: number | null;
}

export type ResetClass = 'power' | 'empty' | 'crash' | 'normal' | 'legacy';

const REASON_LABELS: Record<string, string> = {
  power_on: 'Power on (power loss or switch)',
  brownout: 'Undervoltage (brownout)',
  power_glitch: 'Power glitch',
  software: 'Restart by firmware (OTA, settings, new pairing)',
  panic: 'Firmware crash (panic)',
  int_wdt: 'Watchdog (firmware stuck)',
  task_wdt: 'Watchdog (firmware stuck)',
  wdt: 'Watchdog (firmware stuck)',
  cpu_lockup: 'CPU lockup',
  external: 'Reset by button or pin',
  usb: 'Reset via USB (firmware upload)',
  jtag: 'Reset via JTAG',
  sdio: 'Reset via SDIO',
  efuse: 'eFuse error',
  deep_sleep: 'Wake-up',
  unknown: 'Unknown cause',
};

const PHASE_LABELS: Record<string, string> = {
  boot: 'at boot',
  wifi: 'while connecting to Wi-Fi',
  net: 'while talking to the server',
  refresh: 'while refreshing the display',
  voice: 'while recording voice',
  idle: 'after a refresh',
  sleep: 'in sleep',
};

const CRASHES = new Set(['panic', 'int_wdt', 'task_wdt', 'wdt', 'cpu_lockup']);

/** "3.95 V" */
export const volts = (mv: number, digits = 2) => `${(mv / 1000).toFixed(digits)} V`;

export function resetLabel(d: ResetDetail): string {
  if (d.legacy) return 'Start without wake-up (firmware < 0.3.1 does not tell the cause)';
  return REASON_LABELS[d.reason] ?? `Other cause (${d.reason})`;
}

export function phaseLabel(phase: string | null | undefined): string | null {
  return phase ? (PHASE_LABELS[phase] ?? phase) : null;
}

/** Last known voltage before the reset. */
const lastMvBefore = (d: ResetDetail) => d.prev_last_mv ?? d.prev_min_mv ?? null;

/**
 * Reset class for the analysis: `power` = undervoltage or power-off while awake with a
 * non-empty battery (sign of a worn battery), `empty` = the same with an empty one, `crash` =
 * firmware crash, `normal` = power-on after sleep, restart by firmware, `legacy` = old firmware.
 */
export function classifyReset(d: ResetDetail): ResetClass {
  if (d.legacy) return 'legacy';
  if (CRASHES.has(d.reason)) return 'crash';
  const last = lastMvBefore(d);
  const empty = last !== null && last < BATTERY_THRESHOLDS.emptyMv;
  if (d.reason === 'brownout' || d.reason === 'power_glitch') return empty ? 'empty' : 'power';
  if (d.reason === 'power_on') {
    if (d.prev_state === 'awake') return empty ? 'empty' : 'power';
    if (empty) return 'empty';
  }
  return 'normal';
}

interface TeleRow {
  at: number;
  t: Partial<Telemetry>;
}

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : Math.round((s[m - 1]! + s[m]!) / 2);
};

/** Minimum under load in one measurement (the previous session only with an unbroken chain of sleeps). */
export function loadMinOf(t: Partial<Telemetry>): number | null {
  const xs: number[] = [];
  if (typeof t.battery_min_mv === 'number' && t.battery_min_mv > 0) xs.push(t.battery_min_mv);
  if (t.reset_reason === 'deep_sleep' && typeof t.prev_min_mv === 'number' && t.prev_min_mv > 0) xs.push(t.prev_min_mv);
  return xs.length ? Math.min(...xs) : null;
}

/**
 * Battery health analysis from telemetry and resets within the window (pure function, tests in battery.test.ts).
 * `rows` ascending by time, `resets` in any order.
 */
export function analyzeBattery(rows: TeleRow[], resets: ResetDetail[], at: Date): BatteryHealth {
  const T = BATTERY_THRESHOLDS;
  const reasons: HealthReason[] = [];

  // ── voltage on battery ─────────────────────────────────────────────────────
  // segments without USB; the first 2 h after unplugging USB (surface charge) do not count for the drop
  const segments: TeleRow[][] = [];
  let seg: TeleRow[] = [];
  let usbUntil = -Infinity;
  for (const r of rows) {
    if (r.t.usb !== false) {
      if (seg.length) segments.push(seg);
      seg = [];
      if (r.t.usb) usbUntil = r.at;
      continue;
    }
    if (typeof r.t.battery_mv !== 'number' || r.t.battery_mv <= 0) continue;
    if (r.at - usbUntil < 2 * 3600_000) continue;
    seg.push(r);
  }
  if (seg.length) segments.push(seg);
  const battery = segments.flat();

  const sags: number[] = [];
  let loadMin: { load: number; rest: number } | null = null;
  // lowest minimum with a charged battery (rest at least chargedRestMv)
  let chargedMin: { load: number; rest: number } | null = null;
  let chargedLowBad = 0;
  let chargedLowWatch = 0;
  for (const r of battery) {
    const rest = r.t.battery_mv!;
    const load = loadMinOf(r.t);
    if (load === null) continue;
    sags.push(Math.max(0, rest - load));
    if (!loadMin || load < loadMin.load) loadMin = { load, rest };
    if (rest >= T.chargedRestMv) {
      if (!chargedMin || load < chargedMin.load) chargedMin = { load, rest };
      if (load < T.loadBadMv) chargedLowBad++;
      else if (load < T.loadWatchMv) chargedLowWatch++;
    }
  }
  const sagMedian = median(sags);
  const sagMax = sags.length ? Math.max(...sags) : null;

  let drop: { mv: number; from: number; to: number } | null = null;
  let jumps = 0;
  for (const s of segments) {
    for (let i = 0; i < s.length; i++) {
      for (let j = i + 1; j < s.length && s[j]!.at - s[i]!.at <= DAY_MS; j++) {
        const d = s[i]!.t.battery_mv! - s[j]!.t.battery_mv!;
        if (!drop || d > drop.mv) drop = { mv: d, from: s[i]!.t.battery_mv!, to: s[j]!.t.battery_mv! };
      }
      const prev = s[i - 1];
      const cur = s[i]!;
      if (prev && cur.at - prev.at <= 3 * 3600_000 && typeof prev.t.battery_pct === 'number' && typeof cur.t.battery_pct === 'number') {
        if (Math.abs(cur.t.battery_pct - prev.t.battery_pct) >= T.pctJump) jumps++;
      }
    }
  }

  if (sagMedian !== null && sags.length >= T.minSamples && sagMedian >= T.sagWatchMv) {
    const rest = median(battery.filter((r) => loadMinOf(r.t) !== null).map((r) => r.t.battery_mv!))!;
    const bad = sagMedian >= T.sagBadMv;
    reasons.push({
      code: 'sag',
      severity: bad ? 'bad' : 'watch',
      text: `Voltage under load (Wi-Fi, refresh) usually drops by ${volts(sagMedian)} (from ${volts(rest)} to ${volts(rest - sagMedian)})${bad ? ' – the battery has a high internal resistance, it is probably worn out' : ' – more than a healthy cell, keep an eye on it'}.`,
    });
  }
  if (chargedMin && (chargedLowBad || chargedLowWatch)) {
    const bad = chargedLowBad >= 2;
    reasons.push({
      code: 'load_min',
      severity: bad ? 'bad' : 'watch',
      text: `Voltage under load drops to ${volts(chargedMin.load, 1)} even with a charged battery (${volts(chargedMin.rest)} at rest)${bad ? ' – the battery is probably worn out' : ' – close to the limit at which the device shuts down'}.`,
    });
  }
  if (drop && drop.mv >= T.dropWatchMv) {
    const bad = drop.mv >= T.dropBadMv;
    reasons.push({
      code: 'fast_drop',
      severity: bad ? 'bad' : 'watch',
      text: `The resting voltage dropped by ${volts(drop.mv)} in less than 24 h (from ${volts(drop.from)} to ${volts(drop.to)}) – the battery drains faster than it should.`,
    });
  }
  if (jumps >= T.pctJumpCount) {
    reasons.push({
      code: 'pct_jump',
      severity: 'watch',
      text: `The charge estimate jumped ${jumps}× by ${T.pctJump} or more percent between neighbouring measurements – typical for a worn cell or a loose contact.`,
    });
  }

  // ── restarts ───────────────────────────────────────────────────────────────
  const count = (cls: ResetClass, pred: (d: ResetDetail) => boolean = () => true) => resets.filter((d) => classifyReset(d) === cls && pred(d));
  const brownouts = count('power', (d) => d.reason !== 'power_on');
  const diedAwake = count('power', (d) => d.reason === 'power_on');
  const empty = count('empty');
  const crashes = count('crash');
  const powerOns = resets.filter((d) => !d.legacy && d.reason === 'power_on' && classifyReset(d) === 'normal');
  const legacy = count('legacy');

  if (brownouts.length) {
    const lv = brownouts.map(lastMvBefore).filter((x): x is number => x !== null);
    reasons.push({
      code: 'brownout',
      severity: 'bad',
      text: `${brownouts.length}× restart due to undervoltage (brownout) in ${T.windowDays} days${lv.length ? `, battery before it ${volts(Math.min(...lv))}` : ''} – the battery cannot cover the draw during Wi-Fi or refresh, it is probably worn out.`,
    });
  }
  if (diedAwake.length) {
    const phases = [...new Set(diedAwake.map((d) => phaseLabel(d.prev_phase)).filter(Boolean))];
    reasons.push({
      code: 'died_awake',
      severity: 'bad',
      text: `${diedAwake.length}× the device shut down while working${phases.length ? ` (${phases.join(', ')})` : ''}, although the battery was not empty – a typical sign of a worn battery.`,
    });
  }
  if (empty.length) {
    reasons.push({
      code: 'empty',
      severity: 'watch',
      text: `${empty.length}× the device shut down with an empty battery (below ${volts(T.emptyMv, 2)}) – charge it sooner.`,
    });
  }
  if (powerOns.length >= T.powerOnWatch) {
    reasons.push({
      code: 'power_on',
      severity: 'watch',
      text: `${powerOns.length}× power-on after sleep without an obvious cause in ${T.windowDays} days – if you did not switch it off, the power is cutting out.`,
    });
  }
  if (legacy.length >= T.powerOnWatch) {
    reasons.push({
      code: 'legacy_resets',
      severity: 'watch',
      text: `${legacy.length}× start without wake-up in ${T.windowDays} days (firmware < 0.3.1 cannot tell undervoltage from power-on) – after updating to 0.3.1 it will be clear whether it is the battery.`,
    });
  }
  if (crashes.length) {
    reasons.push({
      code: 'crash',
      severity: 'info',
      text: `${crashes.length}× firmware crash (panic or watchdog) – not related to the battery, but worth a look in the log.`,
    });
  }

  const rank = { info: 0, watch: 1, bad: 2 } as const;
  reasons.sort((a, b) => rank[b.severity] - rank[a.severity]);
  const worst = reasons.find((r) => r.severity !== 'info');
  const samples = sags.length;
  let level: HealthLevel;
  let verdict: string;
  if (worst) {
    level = worst.severity === 'bad' ? 'bad' : 'watch';
    verdict = worst.text;
  } else if (samples >= T.minSamples) {
    level = 'ok';
    verdict = `The battery looks fine${sagMedian !== null ? ` (drops by ${volts(sagMedian)} under load, minimum ${volts(loadMin!.load)})` : ''}.`;
  } else {
    level = 'unknown';
    verdict = 'Not enough data yet: voltage under load is measured by firmware 0.3.1 and it needs a few wake-ups on battery (without USB).';
  }
  const lastRest = battery.length ? battery[battery.length - 1]!.t.battery_mv! : null;
  return {
    level,
    verdict,
    reasons,
    stats: {
      samples,
      rest_mv: lastRest,
      sag_median_mv: sagMedian,
      sag_max_mv: sagMax,
      load_min_mv: loadMin?.load ?? null,
      drop_24h_mv: drop && drop.mv > 0 ? drop.mv : null,
      pct_jumps: jumps,
      brownouts: brownouts.length,
      died_awake: diedAwake.length,
      power_ons: powerOns.length,
      crashes: crashes.length,
    },
    updated_at: at.toISOString(),
  };
}

/** Short summary for the ext API `/status` (Hermes) from the stored device state. */
export function batteryHealthSummary(d: Pick<Device, 'batteryHealth'>): { level: HealthLevel; verdict: string; updated_at: string } | null {
  if (!d.batteryHealth) return null;
  try {
    const h = JSON.parse(d.batteryHealth) as BatteryHealth;
    return { level: h.level, verdict: h.verdict, updated_at: h.updated_at };
  } catch {
    return null;
  }
}

const iso = (epoch: number | null | undefined) => (epoch && epoch > 1_000_000_000 ? new Date(epoch * 1000).toISOString() : null);

export class BatteryService {
  constructor(
    private readonly db: Db,
    private readonly now: () => Date,
    private readonly webhooks: WebhookService,
  ) {}

  /** After each telemetry from the device (sync, event): reset into events, analysis, webhook. */
  onTelemetry(device: Device, t: Telemetry): BatteryHealth | null {
    const at = this.now();
    const patch: Partial<Device> = {};
    if (t.reset && t.reset.boot_count !== device.lastResetBoot) {
      const r = t.reset;
      const detail: ResetDetail = {
        reason: r.reason,
        boot_count: r.boot_count,
        source: r.source,
        usb: r.usb,
        rest_mv: r.rest_mv,
        prev_state: r.prev_state,
        prev_phase: r.prev_phase,
        prev_rest_mv: r.prev_rest_mv,
        prev_min_mv: r.prev_min_mv,
        prev_last_mv: r.prev_last_mv,
        prev_uptime_ms: r.prev_uptime_ms,
        prev_at: iso(r.prev_at),
        prev_refresh_at: iso(r.prev_refresh_at),
        fw: t.fw,
        brownouts: t.brownouts,
      };
      this.db.insert(schema.deviceEvents).values({ deviceId: device.id, at: at.toISOString(), kind: 'reset', detail: JSON.stringify(detail) }).run();
      patch.lastResetBoot = r.boot_count;
    } else if (!t.reset_reason && t.wake_reason === 'power_on') {
      // firmware < 0.3.1: every reset is "power_on", it does not know the cause
      const detail: ResetDetail = { reason: 'power_on', legacy: true, usb: t.usb, rest_mv: t.battery_mv, fw: t.fw };
      this.db.insert(schema.deviceEvents).values({ deviceId: device.id, at: at.toISOString(), kind: 'reset', detail: JSON.stringify(detail) }).run();
    }

    const health = this.analyze(device.id, at);
    patch.batteryHealth = JSON.stringify(health);
    const warnedAt = device.batteryWarnedAt ? Date.parse(device.batteryWarnedAt) : 0;
    if (health.level === 'bad' && at.getTime() - warnedAt >= DAY_MS) {
      this.webhooks.emit('device.battery_warning', {
        device: { id: device.id, name: device.name },
        level: health.level,
        reason: health.verdict,
        reasons: health.reasons.filter((r) => r.severity !== 'info').map((r) => r.text),
        battery_mv: t.battery_mv,
        battery_min_mv: t.battery_min_mv,
        battery_pct: t.battery_pct,
        brownouts: health.stats.brownouts,
      });
      patch.batteryWarnedAt = at.toISOString();
    }
    this.db.update(schema.devices).set(patch).where(eq(schema.devices.id, device.id)).run();
    return health;
  }

  /** Analysis of the last 7 days from the database. */
  analyze(deviceId: string, at = this.now()): BatteryHealth {
    const since = new Date(at.getTime() - BATTERY_THRESHOLDS.windowDays * DAY_MS).toISOString();
    return analyzeBattery(this.telemetryRows(deviceId, since), this.resets(deviceId, since, 1000).map((r) => r.detail), at);
  }

  telemetryRows(deviceId: string, since: string): TeleRow[] {
    const rows = this.db
      .select({ at: schema.telemetry.at, json: schema.telemetry.json })
      .from(schema.telemetry)
      .where(and(eq(schema.telemetry.deviceId, deviceId), gte(schema.telemetry.at, since)))
      .orderBy(asc(schema.telemetry.at))
      .all();
    const out: TeleRow[] = [];
    for (const r of rows) {
      try {
        out.push({ at: Date.parse(r.at), t: JSON.parse(r.json) as Partial<Telemetry> });
      } catch {
        /* corrupt row */
      }
    }
    return out;
  }

  /** `reset` events, newest first. */
  resets(deviceId: string, since: string | null, limit: number): { at: string; detail: ResetDetail }[] {
    const where = since
      ? and(eq(schema.deviceEvents.deviceId, deviceId), eq(schema.deviceEvents.kind, 'reset'), gte(schema.deviceEvents.at, since))
      : and(eq(schema.deviceEvents.deviceId, deviceId), eq(schema.deviceEvents.kind, 'reset'));
    const rows = this.db.select().from(schema.deviceEvents).where(where).orderBy(desc(schema.deviceEvents.at), desc(schema.deviceEvents.id)).limit(limit).all();
    const out: { at: string; detail: ResetDetail }[] = [];
    for (const r of rows) {
      try {
        out.push({ at: r.at, detail: JSON.parse(r.detail) as ResetDetail });
      } catch {
        /* corrupt row */
      }
    }
    return out;
  }
}
