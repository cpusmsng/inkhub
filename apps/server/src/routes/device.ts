import { createHash, randomBytes } from 'node:crypto';
import { and, eq, gt, isNull } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { EventRequest, Etag, FirmwareVersion, PairRequest, SyncRequest, VOICE_MAX_BYTES, WAIT_MAX_S, type PairOk, type PairPending, type VoiceUploadResponse } from '@inkhub/protocol';
import { z } from 'zod';
import { schema, type Db } from '../db/index.js';
import type { Device, DisplayService } from '../services/display.js';
import type { FirmwareService } from '../services/firmware.js';
import type { Hub } from '../services/hub.js';
import type { BatteryService } from '../services/battery.js';
import type { DeviceMonitor } from '../services/monitor.js';
import { VoiceError, type VoiceService, type VoiceStatus } from '../services/voice.js';

export const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');

const PAIR_TTL_MS = 15 * 60 * 1000;
const PAIR_RETRY_S = 3;
/** The server waits for the voice note transcript so the next sync already shows it on the board. */
export const VOICE_WAIT_MS = 20_000;

declare module 'fastify' {
  interface FastifyRequest {
    device?: Device;
  }
}

/** Simple limit of pairing attempts per IP (the device asks every 3 s). */
function rateLimiter(max: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  return (key: string): boolean => {
    const now = Date.now();
    const list = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
    if (list.length >= max) {
      hits.set(key, list);
      return false;
    }
    list.push(now);
    hits.set(key, list);
    if (hits.size > 5000) hits.clear();
    return true;
  };
}

export function deviceRoutes(
  app: FastifyInstance,
  db: Db,
  display: DisplayService,
  hub: Hub,
  monitor: DeviceMonitor,
  now: () => Date,
  firmware?: FirmwareService,
  voice?: VoiceService,
  battery?: BatteryService,
) {
  const pairLimit = rateLimiter(40, 60_000);
  const voiceLimit = rateLimiter(20, 10 * 60_000);

  const deviceAuth = async (req: FastifyRequest, reply: FastifyReply) => {
    const h = req.headers.authorization ?? '';
    const m = /^Bearer\s+(\S+)$/i.exec(h);
    if (!m) return reply.code(401).send({ error: 'missing token' });
    const device = db
      .select()
      .from(schema.devices)
      .where(and(eq(schema.devices.tokenHash, hashToken(m[1]!)), isNull(schema.devices.revokedAt)))
      .get();
    if (!device) return reply.code(401).send({ error: 'invalid token' });
    req.device = device;
  };

  app.post('/api/device/v1/pair', async (req, reply) => {
    if (!pairLimit(req.ip)) return reply.code(429).send({ error: 'too many requests' });
    const body = PairRequest.parse(req.body);
    const at = now();
    const iso = at.toISOString();

    const row = db
      .select()
      .from(schema.pairings)
      .where(and(eq(schema.pairings.mac, body.mac), eq(schema.pairings.code, body.code), gt(schema.pairings.expiresAt, iso)))
      .get();

    if (!row) {
      // new attempt: drop older requests from this MAC
      db.delete(schema.pairings).where(eq(schema.pairings.mac, body.mac)).run();
      db.insert(schema.pairings)
        .values({ mac: body.mac, code: body.code, fw: body.fw, createdAt: iso, expiresAt: new Date(at.getTime() + PAIR_TTL_MS).toISOString() })
        .run();
      const pending: PairPending = { status: 'pending', retry_s: PAIR_RETRY_S };
      return reply.code(202).send(pending);
    }

    if (!row.approvedAt) {
      const pending: PairPending = { status: 'pending', retry_s: PAIR_RETRY_S };
      return reply.code(202).send(pending);
    }

    // confirmed in the UI: issue a token (only its hash in the DB). Pairing the same
    // MAC again keeps the device and its settings, only the token changes.
    const token = randomBytes(32).toString('base64url');
    const existing = db.select().from(schema.devices).where(eq(schema.devices.mac, body.mac)).get();
    let deviceId: string;
    if (existing) {
      deviceId = existing.id;
      db.update(schema.devices)
        .set({ tokenHash: hashToken(token), revokedAt: null, fw: body.fw, name: row.deviceName || existing.name, configRev: existing.configRev + 1 })
        .where(eq(schema.devices.id, existing.id))
        .run();
    } else {
      deviceId = display.newDeviceId();
      db.insert(schema.devices)
        .values({ id: deviceId, name: row.deviceName || 'reTerminal', mac: body.mac, model: body.model, fw: body.fw, tokenHash: hashToken(token), createdAt: iso, boardFirst: false })
        .run();
    }
    db.delete(schema.pairings).where(eq(schema.pairings.mac, body.mac)).run();
    db.insert(schema.auditLog)
      .values({ at: iso, actor: row.approvedBy ?? '?', action: 'device.paired', detail: JSON.stringify({ deviceId, mac: body.mac }) })
      .run();
    const ok: PairOk = { status: 'paired', device_id: deviceId, token };
    return reply.code(200).send(ok);
  });

  app.post('/api/device/v1/sync', { preHandler: deviceAuth }, async (req) => {
    const body = SyncRequest.parse(req.body ?? {});
    const device = display.recordContact(req.device!, body.frame_etag, body.telemetry);
    monitor.afterContact(device);
    battery?.onTelemetry(device, body.telemetry);
    // "refresh" from the web or the ext API: redraw (and clear) even the same frame;
    // sound test from the web: redraw and play the jingle
    return display.syncResponse(device, body.frame_etag, {
      force: hub.consumeRefresh(device.id),
      testSound: hub.consumeSoundTest(device.id),
      wake: body.telemetry.wake_reason,
    });
  });

  app.post('/api/device/v1/event', { preHandler: deviceAuth }, async (req) => {
    const body = EventRequest.parse(req.body);
    let device = display.recordContact(req.device!, body.frame_etag, body.telemetry);
    monitor.afterContact(device);
    battery?.onTelemetry(device, body.telemetry);
    if (body.type === 'ota') {
      // OTA result (firmware 0.2.0+): failures are counted so a bad version is not offered over and over
      const patch = firmware?.recordResult(device, body) ?? {};
      if (Object.keys(patch).length) {
        db.update(schema.devices).set(patch).where(eq(schema.devices.id, device.id)).run();
        device = { ...device, ...patch };
      }
      hub.webhooks.emit('device.ota', { device: { id: device.id, name: device.name }, status: body.status, version: body.version, error: body.error, fw: device.fw });
      return display.syncResponse(device, body.frame_etag, { force: hub.consumeRefresh(device.id) });
    }
    const r = display.handleButton(device, body.key, body.press);
    device = r.device;
    display.invalidate();
    const force = r.action === 'refresh' || hub.consumeRefresh(device.id);
    return display.syncResponse(device, body.frame_etag, { feedback: { beep: r.action === 'ack' ? 'double' : 'short', led: true }, force, human: true });
  });

  /**
   * Voice note (firmware 0.3.0+): body = Ogg Opus. The token is checked before the body
   * is read (onRequest). The server waits for the transcript at most VOICE_WAIT_MS, so the sync right after
   * already shows the note on the board; otherwise the note appears on the next contact.
   */
  app.addContentTypeParser(['audio/ogg', 'application/ogg'], { parseAs: 'buffer', bodyLimit: VOICE_MAX_BYTES }, (_req, body, done) => done(null, body));
  app.post('/api/device/v1/voice', { onRequest: deviceAuth, bodyLimit: VOICE_MAX_BYTES }, async (req, reply) => {
    if (!voice) return reply.code(503).send({ error: 'Voice notes are not available' });
    if (!Buffer.isBuffer(req.body)) return reply.code(415).send({ error: 'The body must be audio/ogg' });
    const device = req.device!;
    if (!voiceLimit(device.id)) return reply.code(429).send({ error: 'Too many recordings, try again later' });
    let id: number;
    try {
      id = voice.store(device, req.body).id;
    } catch (e) {
      if (e instanceof VoiceError) return reply.code(e.status).send({ error: e.message });
      throw e;
    }
    void voice.transcribe(id);
    const row = (await voice.waitFor(id, VOICE_WAIT_MS))!;
    const res: VoiceUploadResponse = { id, status: row.status as VoiceStatus, duration_ms: row.durationMs, text: row.text };
    return reply.code(201).send(res);
  });

  /** Firmware for OTA (`GET /fw/{version}.bin`), device token only. */
  app.get('/api/device/v1/fw/:file', { preHandler: deviceAuth }, async (req, reply) => {
    const { file } = z.object({ file: z.string().max(48) }).parse(req.params);
    const v = FirmwareVersion.safeParse(/^(.+)\.bin$/.exec(file)?.[1]);
    const data = v.success && firmware?.get(v.data) ? firmware.read(v.data) : null;
    if (!data) return reply.code(404).send({ error: 'firmware not found' });
    db.insert(schema.deviceEvents)
      .values({ deviceId: req.device!.id, at: now().toISOString(), kind: 'ota', detail: JSON.stringify({ status: 'download', version: v.data }) })
      .run();
    return reply.header('Content-Type', 'application/octet-stream').header('Cache-Control', 'no-store').send(data);
  });

  app.get('/api/device/v1/frame/:etag', { preHandler: deviceAuth }, async (req, reply) => {
    const { etag } = z.object({ etag: Etag }).parse(req.params);
    const quoted = `"${etag}"`;
    if (req.headers['if-none-match'] === quoted) return reply.code(304).header('ETag', quoted).send();
    const eif = display.getFrame(etag);
    if (!eif) return reply.code(404).send({ error: 'frame not found' });
    return reply
      .header('Content-Type', 'application/octet-stream')
      .header('ETag', quoted)
      .header('Cache-Control', 'no-store')
      .send(eif);
  });

  app.get('/api/device/v1/wait', { preHandler: deviceAuth }, async (req) => {
    const q = z.object({ etag: Etag, max_s: z.coerce.number().int().min(1).max(WAIT_MAX_S).optional() }).parse(req.query);
    // etag in /wait = what is on the display right now
    const device = display.recordContact(req.device!, q.etag, null);
    monitor.afterContact(device);
    const r = await display.waitForChange(device.id, q.etag, q.max_s ?? WAIT_MAX_S);
    const res = display.syncResponse(r.device, q.etag, { force: hub.consumeRefresh(device.id), testSound: hub.consumeSoundTest(device.id) });
    // there is a change, but min_refresh_s has not passed yet: the device keeps its frame
    // and asks again (panel protection)
    if (!r.ready && res.frame.changed) {
      res.frame = { etag: q.etag, changed: false, url: `/api/device/v1/frame/${q.etag}` };
    }
    return res;
  });
}
