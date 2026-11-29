import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { DEVICE_API_PREFIX, FirmwareVersion, type OtaEvent, type SyncResponse } from '@inkhub/protocol';
import { schema, type Db } from '../db/index.js';
import type { Device } from './display.js';
import { KvStore } from './kv.js';

/**
 * Firmware for OTA and the web flasher (F5). Files in `DATA_DIR/firmware/<version>.bin` (the app
 * for OTA) and `<version>.merged.bin` (merged image from address 0 for the web flasher). Only
 * metadata in the DB. Target version: global (kv `ota:target`) or per device (`ota_target`).
 */

export type FirmwareRow = typeof schema.firmware.$inferSelect;

const TARGET_KEY = 'ota:target';
/** After a failure offer the same version again after an hour at the earliest, after 3 failures no more. */
const FAIL_BACKOFF_MS = 60 * 60_000;
export const MAX_OTA_FAILS = 3;
/** Largest app: the app0/app1 slot is 4 MB (firmware/partitions_32mb.csv). */
export const APP_SLOT_BYTES = 0x400000;
/** The merged image reaches at most to the end of app0 (0x10000 + 4 MB). */
export const MERGED_MAX_BYTES = 0x410000;
/** ESP image header: magic 0xE9 (esp_image_format.h). */
const ESP_IMAGE_MAGIC = 0xe9;

export class FirmwareError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Compares versions "1.2.3" (a -rc… suffix is lower than none); <0, 0, >0. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [core = '', pre = ''] = v.split(/[-+]/, 2);
    return { nums: core.split('.').map((x) => Number.parseInt(x, 10) || 0), pre };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d) return d;
  }
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre < y.pre ? -1 : 1;
}

/** Version from the binary: the firmware contains the string `eink-fw/<version>` (User-Agent, version.h). */
export function detectVersion(bin: Buffer): string | null {
  const m = /eink-fw\/(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(bin.toString('latin1'));
  return m?.[1] ?? null;
}

export class FirmwareService {
  private readonly kv: KvStore;
  private readonly dir: string;

  constructor(
    private readonly db: Db,
    dataDir: string,
    private readonly now: () => Date,
  ) {
    this.kv = new KvStore(db, now);
    this.dir = join(dataDir, 'firmware');
  }

  list(): FirmwareRow[] {
    return this.db
      .select()
      .from(schema.firmware)
      .all()
      .sort((a, b) => compareVersions(b.version, a.version));
  }

  get(version: string): FirmwareRow | null {
    return this.db.select().from(schema.firmware).where(eq(schema.firmware.version, version)).get() ?? null;
  }

  path(version: string, merged = false): string {
    if (!FirmwareVersion.safeParse(version).success) throw new FirmwareError(400, 'Invalid version');
    return join(this.dir, `${version}${merged ? '.merged' : ''}.bin`);
  }

  read(version: string, merged = false): Buffer | null {
    const p = this.path(version, merged);
    return existsSync(p) ? readFileSync(p) : null;
  }

  /**
   * Upload: `app` = firmware.bin (OTA), `merged` = merged image from 0x0 (web flasher).
   * The version is checked against the string `eink-fw/<version>` in the binary.
   */
  upload(input: { version?: string; kind: 'app' | 'merged'; data: Buffer; note?: string | null; by: string }): FirmwareRow {
    const { data, kind } = input;
    if (data.length < 1024 || data[0] !== ESP_IMAGE_MAGIC) throw new FirmwareError(400, 'The file is not an ESP32 image (missing 0xE9 at the start)');
    if (kind === 'app' && data.length > APP_SLOT_BYTES) throw new FirmwareError(400, 'The firmware is larger than the OTA slot (4 MB)');
    if (kind === 'merged' && data.length > MERGED_MAX_BYTES) throw new FirmwareError(400, 'The merged image is larger than expected (bootloader + partitions + app0)');
    const detected = detectVersion(data);
    const version = input.version?.trim() || detected;
    if (!version || !FirmwareVersion.safeParse(version).success) throw new FirmwareError(400, 'Enter the version (e.g. 0.2.0); it was not found in the file');
    if (detected && detected !== version) throw new FirmwareError(400, `The file is version ${detected}, not ${version}`);
    const sha256 = createHash('sha256').update(data).digest('hex');
    const existing = this.get(version);
    if (kind === 'merged' && !existing) throw new FirmwareError(400, 'Upload firmware.bin of this version first, then the merged image');
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(this.path(version, kind === 'merged'), data);
    const at = this.now().toISOString();
    if (kind === 'merged') {
      this.db.update(schema.firmware).set({ mergedSize: data.length, mergedSha256: sha256 }).where(eq(schema.firmware.version, version)).run();
    } else if (existing) {
      this.db
        .update(schema.firmware)
        .set({ size: data.length, sha256, note: input.note ?? existing.note, createdAt: at, createdBy: input.by })
        .where(eq(schema.firmware.version, version))
        .run();
    } else {
      this.db.insert(schema.firmware).values({ version, size: data.length, sha256, note: input.note ?? null, createdAt: at, createdBy: input.by }).run();
    }
    return this.get(version)!;
  }

  remove(version: string): boolean {
    if (!this.get(version)) return false;
    rmSync(this.path(version), { force: true });
    rmSync(this.path(version, true), { force: true });
    this.db.delete(schema.firmware).where(eq(schema.firmware.version, version)).run();
    if (this.globalTarget() === version) this.setGlobalTarget(null);
    return true;
  }

  globalTarget(): string | null {
    return this.kv.get(TARGET_KEY)?.value || null;
  }

  setGlobalTarget(version: string | null): void {
    if (version && !this.get(version)) throw new FirmwareError(404, 'This version is not uploaded');
    if (version) this.kv.set(TARGET_KEY, version);
    else this.kv.delete(TARGET_KEY);
  }

  /** Target version of a device: its own, 'none' = never, otherwise the global one. */
  targetFor(d: Device): string | null {
    if (d.otaTarget === 'none') return null;
    return d.otaTarget || this.globalTarget();
  }

  /** Why a device does (not) get OTA – for the UI. */
  status(d: Device): { target: string | null; state: 'none' | 'current' | 'offer' | 'waiting_battery' | 'failed' | 'backoff' | 'missing'; text: string } {
    const target = this.targetFor(d);
    if (!target) return { target, state: 'none', text: 'no update' };
    if (!this.get(target)) return { target, state: 'missing', text: `version ${target} is not uploaded` };
    if (d.fw === target) return { target, state: 'current', text: `up to date (${target})` };
    if (d.otaFailVersion === target && d.otaFailCount >= MAX_OTA_FAILS) {
      return { target, state: 'failed', text: `${target} failed ${d.otaFailCount}×, next attempt only after a new version is selected` };
    }
    if (d.otaFailVersion === target && d.otaFailAt && this.now().getTime() - Date.parse(d.otaFailAt) < FAIL_BACKOFF_MS) {
      return { target, state: 'backoff', text: `${target} failed (${d.otaFailCount}×), will retry in an hour` };
    }
    const pct = this.batteryOf(d);
    if (!d.lastUsb && pct !== null && pct < d.otaMinBattery) {
      return { target, state: 'waiting_battery', text: `waiting for battery above ${d.otaMinBattery} % (now ${pct} %)` };
    }
    return { target, state: 'offer', text: `offering ${target} on the next contact` };
  }

  /** `ota` for the sync response. */
  offer(d: Device): SyncResponse['ota'] {
    const s = this.status(d);
    if (s.state !== 'offer' || !s.target) return null;
    const fw = this.get(s.target)!;
    return { version: fw.version, url: `${DEVICE_API_PREFIX}/fw/${fw.version}.bin`, size: fw.size, sha256: fw.sha256 };
  }

  /** OTA result reported by the device (`event` of type `ota`). */
  recordResult(d: Device, ev: OtaEvent): Partial<Device> {
    const at = this.now().toISOString();
    this.db.insert(schema.deviceEvents).values({ deviceId: d.id, at, kind: 'ota', detail: JSON.stringify({ status: ev.status, version: ev.version, error: ev.error }) }).run();
    if (ev.status === 'ok') return { otaFailVersion: null, otaFailCount: 0, otaFailAt: null };
    const count = d.otaFailVersion === ev.version ? d.otaFailCount + 1 : 1;
    return { otaFailVersion: ev.version, otaFailCount: count, otaFailAt: at };
  }

  /** A new target selection clears the failure counter (the admin wants to try again). */
  resetFailures(deviceIds?: string[]): void {
    const rows = this.db.select().from(schema.devices).all();
    for (const r of rows) {
      if (deviceIds && !deviceIds.includes(r.id)) continue;
      this.db.update(schema.devices).set({ otaFailVersion: null, otaFailCount: 0, otaFailAt: null }).where(eq(schema.devices.id, r.id)).run();
    }
  }

  private batteryOf(d: Device): number | null {
    try {
      const t = d.lastTelemetry ? (JSON.parse(d.lastTelemetry) as { battery_pct?: number | null }) : {};
      return t.battery_pct ?? null;
    } catch {
      return null;
    }
  }

  /** Manifest for ESP Web Tools: merged image from address 0. */
  manifest(version: string, partUrl: string) {
    return {
      name: 'inkhub – reTerminal E1002',
      version,
      new_install_prompt_erase: true,
      builds: [{ chipFamily: 'ESP32-S3', parts: [{ path: partUrl, offset: 0 }] }],
    };
  }
}
