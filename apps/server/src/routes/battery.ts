import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Telemetry } from '@inkhub/protocol';
import { z } from 'zod';
import { BATTERY_THRESHOLDS, classifyReset, loadMinOf, phaseLabel, resetLabel, type BatteryService, type ResetDetail } from '../services/battery.js';
import type { DisplayService } from '../services/display.js';

/**
 * Battery and restarts for the web (SSO, anyone signed in, like the battery chart): voltage at rest
 * and under load, restart log, verdict and CSV export of telemetry.
 */

type Guard = (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

const DAY_MS = 86400_000;
const CHART_POINTS = 240;
const RESET_LOG = 50;

export interface VoltagePoint {
  t: string;
  /** average resting voltage in the interval */
  rest_mv: number | null;
  /** lowest voltage under load in the interval (on battery only) */
  load_mv: number | null;
  usb: boolean;
}

export function voltagePoints(rows: { at: number; t: Partial<Telemetry> }[], since: Date, bucketMs: number): VoltagePoint[] {
  const buckets = new Map<number, { rest: number[]; load: number | null; usb: boolean }>();
  for (const r of rows) {
    const k = Math.floor((r.at - since.getTime()) / bucketMs);
    const b = buckets.get(k) ?? { rest: [], load: null, usb: false };
    if (typeof r.t.battery_mv === 'number' && r.t.battery_mv > 0) b.rest.push(r.t.battery_mv);
    if (r.t.usb) b.usb = true;
    else if (r.t.usb === false) {
      const load = loadMinOf(r.t);
      if (load !== null && (b.load === null || load < b.load)) b.load = load;
    }
    buckets.set(k, b);
  }
  return [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([k, b]) => ({
      t: new Date(since.getTime() + k * bucketMs).toISOString(),
      rest_mv: b.rest.length ? Math.round(b.rest.reduce((s, x) => s + x, 0) / b.rest.length) : null,
      load_mv: b.load,
      usb: b.usb,
    }));
}

const CSV_COLUMNS = [
  'battery_mv',
  'battery_min_mv',
  'prev_min_mv',
  'prev_last_mv',
  'battery_pct',
  'usb',
  'wake_reason',
  'reset_reason',
  'boot_count',
  'brownouts',
  'prev_awake_ms',
  'temp_c',
  'humidity',
  'rssi',
  'fw',
  'failed_attempts',
  'errors',
] as const;

const csvCell = (v: unknown): string => {
  if (v === null || v === undefined) return '';
  let s = Array.isArray(v) ? v.join(' | ') : String(v);
  // text from the device (fw, errors) must not become an Excel formula (=, +, -, @ at the start); keep numbers
  if (typeof v !== 'number' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function telemetryCsv(rows: { at: number; t: Partial<Telemetry> }[]): string {
  const lines = [['at', ...CSV_COLUMNS].join(',')];
  for (const r of rows) {
    const t = r.t as Record<string, unknown>;
    lines.push([new Date(r.at).toISOString(), ...CSV_COLUMNS.map((c) => csvCell(t[c]))].join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

export function batteryRoutes(app: FastifyInstance, battery: BatteryService, display: DisplayService, auth: Guard, now: () => Date) {
  const deviceOr404 = (id: string, reply: FastifyReply) => {
    const d = display.getDevice(id);
    if (!d || d.revokedAt) {
      void reply.code(404).send({ error: 'Zariadenie neexistuje' });
      return null;
    }
    return d;
  };

  app.get('/api/devices/:id/battery', { preHandler: auth }, async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const q = z.object({ days: z.coerce.number().int().min(1).max(90).default(30) }).parse(req.query);
    const d = deviceOr404(id, reply);
    if (!d) return;
    const at = now();
    const since = new Date(at.getTime() - q.days * DAY_MS);
    const rows = battery.telemetryRows(id, since.toISOString());
    const bucketMs = Math.max(15 * 60_000, Math.ceil((q.days * DAY_MS) / CHART_POINTS / 60_000) * 60_000);
    const resets = battery.resets(id, null, RESET_LOG).map((r) => resetView(r.at, r.detail));
    return {
      since: since.toISOString(),
      until: at.toISOString(),
      bucket_s: bucketMs / 1000,
      points: voltagePoints(rows, since, bucketMs),
      resets,
      health: battery.analyze(id, at),
      thresholds: BATTERY_THRESHOLDS,
      fw: d.fw,
    };
  });

  app.get('/api/devices/:id/telemetry.csv', { preHandler: auth }, async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const q = z.object({ days: z.coerce.number().int().min(1).max(90).default(90) }).parse(req.query);
    const d = deviceOr404(id, reply);
    if (!d) return;
    const at = now();
    const rows = battery.telemetryRows(id, new Date(at.getTime() - q.days * DAY_MS).toISOString());
    const name = `inkhub-telemetry-${d.name.replace(/[^\w.-]+/g, '_') || d.id}-${at.toISOString().slice(0, 10)}.csv`;
    return reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="${name}"`)
      .header('Cache-Control', 'no-store')
      .send('﻿' + telemetryCsv(rows));
  });
}

export function resetView(at: string, d: ResetDetail) {
  return {
    at,
    reason: d.reason,
    legacy: !!d.legacy,
    label: resetLabel(d),
    class: classifyReset(d),
    usb: d.usb ?? null,
    rest_mv: d.rest_mv ?? null,
    prev_state: d.prev_state ?? null,
    prev_phase: phaseLabel(d.prev_phase),
    prev_min_mv: d.prev_min_mv ?? null,
    prev_last_mv: d.prev_last_mv ?? null,
    prev_uptime_ms: d.prev_uptime_ms ?? null,
    prev_at: d.prev_at ?? null,
    boot_count: d.boot_count ?? null,
    fw: d.fw ?? null,
  };
}
