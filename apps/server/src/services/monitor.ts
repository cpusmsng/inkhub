import { eq, lt } from 'drizzle-orm';
import { schema, type Db } from '../db/index.js';
import type { Device, DisplayService } from './display.js';
import type { WebhookService } from './webhooks.js';

/**
 * Device state for webhooks: device.offline / device.online and
 * device.battery_low (below 20 %, again only after charging above 30 %).
 */

const LOW_PCT = 20;
const RECOVER_PCT = 30;
const TICK_MS = 30_000;
/** telemetry for the battery chart (30 days) is kept for 90 days */
const TELEMETRY_KEEP_MS = 90 * 86400_000;
const PRUNE_EVERY_MS = 6 * 3600_000;

export class DeviceMonitor {
  private timer: NodeJS.Timeout | null = null;
  private prunedAt = 0;

  constructor(
    private readonly db: Db,
    private readonly now: () => Date,
    private readonly display: DisplayService,
    private readonly webhooks: WebhookService,
  ) {}

  private ref(d: Device) {
    return { id: d.id, name: d.name };
  }

  /** After every device contact (sync, event, wait). */
  afterContact(d: Device): void {
    const patch: Partial<Device> = {};
    if (d.offlineSince) {
      this.webhooks.emit('device.online', { device: this.ref(d), offline_since: d.offlineSince });
      patch.offlineSince = null;
    }
    let pct: number | null = null;
    let mv: number | null = null;
    try {
      const t = d.lastTelemetry ? (JSON.parse(d.lastTelemetry) as { battery_pct?: number | null; battery_mv?: number | null; usb?: boolean | null }) : {};
      pct = t.battery_pct ?? null;
      mv = t.battery_mv ?? null;
      // on USB the battery is charging, do not report
      if (t.usb) pct = pct === null ? null : Math.max(pct, RECOVER_PCT + 1);
    } catch {
      pct = null;
    }
    if (pct !== null) {
      if (!d.batteryLow && pct < LOW_PCT) {
        this.webhooks.emit('device.battery_low', { device: this.ref(d), battery_pct: pct, battery_mv: mv });
        patch.batteryLow = true;
      } else if (d.batteryLow && pct > RECOVER_PCT) {
        patch.batteryLow = false;
      }
    }
    if (Object.keys(patch).length) this.db.update(schema.devices).set(patch).where(eq(schema.devices.id, d.id)).run();
  }

  /** Periodically: devices that did not check in on time, and webhook delivery. */
  check(): void {
    const at = this.now();
    for (const d of this.db.select().from(schema.devices).all()) {
      if (d.revokedAt || d.offlineSince || !d.lastSeenAt) continue;
      if (!this.display.isOnline(d, at)) {
        this.db.update(schema.devices).set({ offlineSince: at.toISOString() }).where(eq(schema.devices.id, d.id)).run();
        this.webhooks.emit('device.offline', { device: this.ref(d), last_seen_at: d.lastSeenAt });
      }
    }
    this.display.tick();
    void this.webhooks.processDue();
    if (at.getTime() - this.prunedAt > PRUNE_EVERY_MS) {
      this.prunedAt = at.getTime();
      this.db.delete(schema.telemetry).where(lt(schema.telemetry.at, new Date(at.getTime() - TELEMETRY_KEEP_MS).toISOString())).run();
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      try {
        this.check();
      } catch {
        // the monitor must not crash the server
      }
    }, TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
