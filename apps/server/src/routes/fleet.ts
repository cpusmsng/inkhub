import { and, asc, eq, gte } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { FirmwareVersion, SoundChoice } from '@inkhub/protocol';
import { z } from 'zod';
import { schema, type Db } from '../db/index.js';
import type { Device, DisplayService } from '../services/display.js';
import { FirmwareError, type FirmwareService } from '../services/firmware.js';
import type { Hub } from '../services/hub.js';

/**
 * F5 for the web (logged in): telemetry history (battery chart), sound test, firmware management (OTA)
 * and the web flasher manifest. Firmware for the device (`/api/device/v1/fw/…`) is in device.ts.
 */

type Guard = (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

const DAY_MS = 86400_000;
/** target number of chart points (30 days → 3 h per point) */
const CHART_POINTS = 240;

interface TelemetryJson {
  battery_pct?: number | null;
  battery_mv?: number | null;
  usb?: boolean | null;
  prev_awake_ms?: number | null;
  wake_reason?: string | null;
}

export interface TelemetryPoint {
  /** start of the interval (ISO) */
  t: string;
  pct: number | null;
  mv: number | null;
  /** the device was on USB at least once in the interval */
  usb: boolean;
  n: number;
}

/** Downsampling: average over equal intervals, empty intervals skipped. */
export function downsample(rows: { at: string; json: string }[], since: Date, bucketMs: number): TelemetryPoint[] {
  const buckets = new Map<number, { pct: number[]; mv: number[]; usb: boolean; n: number }>();
  for (const r of rows) {
    let t: TelemetryJson;
    try {
      t = JSON.parse(r.json) as TelemetryJson;
    } catch {
      continue;
    }
    const k = Math.floor((Date.parse(r.at) - since.getTime()) / bucketMs);
    const b = buckets.get(k) ?? { pct: [], mv: [], usb: false, n: 0 };
    if (typeof t.battery_pct === 'number') b.pct.push(t.battery_pct);
    if (typeof t.battery_mv === 'number' && t.battery_mv > 0) b.mv.push(t.battery_mv);
    if (t.usb) b.usb = true;
    b.n++;
    buckets.set(k, b);
  }
  const avg = (xs: number[]) => (xs.length ? Math.round(xs.reduce((s, x) => s + x, 0) / xs.length) : null);
  return [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([k, b]) => ({ t: new Date(since.getTime() + k * bucketMs).toISOString(), pct: avg(b.pct), mv: avg(b.mv), usb: b.usb, n: b.n }));
}

/** Average awake time on battery (wake-up by timer or button). */
export function avgAwakeMs(rows: { json: string }[]): number | null {
  const xs: number[] = [];
  for (const r of rows) {
    try {
      const t = JSON.parse(r.json) as TelemetryJson;
      if (!t.usb && typeof t.prev_awake_ms === 'number' && t.prev_awake_ms > 0 && t.prev_awake_ms < 600_000) xs.push(t.prev_awake_ms);
    } catch {
      /* corrupted row */
    }
  }
  return xs.length ? Math.round(xs.reduce((s, x) => s + x, 0) / xs.length) : null;
}

export function fleetRoutes(app: FastifyInstance, db: Db, display: DisplayService, hub: Hub, firmware: FirmwareService, auth: Guard, admin: Guard, now: () => Date) {
  const actorOf = (req: FastifyRequest) => ({ name: req.user?.name || req.user?.email || 'web', audit: req.user?.email ?? '?', source: 'web' as const });
  const deviceOr404 = (id: string, reply: FastifyReply): Device | null => {
    const d = display.getDevice(id);
    if (!d || d.revokedAt) {
      void reply.code(404).send({ error: 'Device not found' });
      return null;
    }
    return d;
  };

  // ── telemetry (battery chart for 30 days) ─────────────────────
  app.get('/api/devices/:id/telemetry', { preHandler: auth }, async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const q = z.object({ days: z.coerce.number().int().min(1).max(90).default(30) }).parse(req.query);
    const d = deviceOr404(id, reply);
    if (!d) return;
    const at = now();
    const since = new Date(at.getTime() - q.days * DAY_MS);
    const rows = db
      .select({ at: schema.telemetry.at, json: schema.telemetry.json })
      .from(schema.telemetry)
      .where(and(eq(schema.telemetry.deviceId, id), gte(schema.telemetry.at, since.toISOString())))
      .orderBy(asc(schema.telemetry.at))
      .all();
    const bucketMs = Math.max(15 * 60_000, Math.ceil((q.days * DAY_MS) / CHART_POINTS / 60_000) * 60_000);
    const week = new Date(at.getTime() - 7 * DAY_MS).toISOString();
    return {
      since: since.toISOString(),
      until: at.toISOString(),
      bucket_s: bucketMs / 1000,
      points: downsample(rows, since, bucketMs),
      samples: rows.length,
      avg_awake_ms: avgAwakeMs(rows.filter((r) => r.at >= week)),
      saver: display.saver(d).level,
    };
  });

  // ── sound test ──────────────────────────────────────────────────────────────
  app.post('/api/devices/:id/test-sound', { preHandler: auth }, async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const body = z.object({ jingle: SoundChoice.optional() }).parse(req.body ?? {});
    const d = deviceOr404(id, reply);
    if (!d) return;
    const fallback = d.soundNew && d.soundNew !== 'none' ? (d.soundNew as SoundChoice) : 'notify';
    const jingle = body.jingle && body.jingle !== 'none' ? body.jingle : fallback;
    return hub.requestSoundTest(d, jingle, actorOf(req));
  });

  // ── firmware (OTA) ──────────────────────────────────────────────────────────
  const fwView = (f: ReturnType<FirmwareService['list']>[number]) => ({
    version: f.version,
    size: f.size,
    sha256: f.sha256,
    merged: f.mergedSize ? { size: f.mergedSize, sha256: f.mergedSha256 } : null,
    note: f.note,
    createdAt: f.createdAt,
    createdBy: f.createdBy,
  });

  app.get('/api/firmware', { preHandler: admin }, async () => ({
    target: firmware.globalTarget(),
    versions: firmware.list().map(fwView),
    devices: hub.devices().map((d) => ({ id: d.id, name: d.name, fw: d.fw, otaTarget: d.otaTarget, otaMinBattery: d.otaMinBattery, ota: firmware.status(d) })),
  }));

  /** Upload: `?kind=app|merged&version=0.2.0` and the file as multipart (field file). */
  app.post('/api/firmware', { preHandler: admin, bodyLimit: 12 * 1024 * 1024 }, async (req, reply) => {
    const q = z.object({ kind: z.enum(['app', 'merged']).default('app'), version: FirmwareVersion.optional(), note: z.string().max(200).optional() }).parse(req.query);
    if (!req.isMultipart()) return reply.code(415).send({ error: 'Send the firmware as multipart/form-data (field file)' });
    try {
      const part = await req.file({ limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
      if (!part) return reply.code(400).send({ error: 'Missing file' });
      const data = await part.toBuffer();
      const row = firmware.upload({ version: q.version, kind: q.kind, data, note: q.note ?? null, by: req.user?.email ?? '?' });
      hub.audit(actorOf(req), 'firmware.upload', { version: row.version, kind: q.kind, size: data.length });
      return reply.code(201).send(fwView(row));
    } catch (err) {
      if (err instanceof FirmwareError) return reply.code(err.status).send({ error: err.message });
      if ((err as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') return reply.code(413).send({ error: 'The file is larger than 10 MB' });
      throw err;
    }
  });

  app.delete('/api/firmware/:version', { preHandler: admin }, async (req, reply) => {
    const { version } = z.object({ version: FirmwareVersion }).parse(req.params);
    if (!firmware.remove(version)) return reply.code(404).send({ error: 'Version not found' });
    hub.audit(actorOf(req), 'firmware.delete', { version });
    return { ok: true };
  });

  /** OTA target for all devices (null = no update). Clears the failure counters. */
  app.put('/api/firmware/target', { preHandler: admin }, async (req, reply) => {
    const { version } = z.object({ version: FirmwareVersion.nullable() }).parse(req.body);
    try {
      firmware.setGlobalTarget(version);
    } catch (err) {
      if (err instanceof FirmwareError) return reply.code(err.status).send({ error: err.message });
      throw err;
    }
    firmware.resetFailures();
    hub.audit(actorOf(req), 'firmware.target', { version });
    display.invalidate();
    return { target: firmware.globalTarget() };
  });

  // ── web flasher (ESP Web Tools) ─────────────────────────────────────────────
  const latestMerged = () => firmware.list().find((f) => f.mergedSize);

  app.get('/api/flasher/manifest.json', { preHandler: admin }, async (req, reply) => {
    const q = z.object({ version: FirmwareVersion.optional() }).parse(req.query);
    const fw = q.version ? firmware.get(q.version) : latestMerged();
    if (!fw?.mergedSize) return reply.code(404).send({ error: 'No merged image (upload eink-merged.bin)' });
    return reply.header('Cache-Control', 'no-store').send(firmware.manifest(fw.version, `/api/flasher/${fw.version}.merged.bin`));
  });

  app.get('/api/flasher/:file', { preHandler: admin }, async (req, reply) => {
    const { file } = z.object({ file: z.string().max(60) }).parse(req.params);
    const m = /^(.+)\.merged\.bin$/.exec(file);
    const v = FirmwareVersion.safeParse(m?.[1]);
    if (!v.success) return reply.code(404).send({ error: 'Unknown file' });
    const data = firmware.read(v.data, true);
    if (!data) return reply.code(404).send({ error: 'Merged image not found' });
    return reply.header('Content-Type', 'application/octet-stream').header('Cache-Control', 'no-store').send(data);
  });
}
