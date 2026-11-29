import { createHmac, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { isLinkLocalOrMeta, readLimited } from './net-guard.js';
import { and, asc, eq, isNull, lte, or } from 'drizzle-orm';
import type { WebhookEvent } from '@inkhub/protocol';
import { schema, type Db } from '../db/index.js';
import type { FetchFn } from '../fetch-fn.js';
import type { Clock } from './display.js';
import { KvStore } from './kv.js';

/**
 * Outgoing webhooks. An event is first written to the outbox, then delivered in the
 * background with retries. A failure never delays the device or the user.
 *
 * Signatures: `X-Eink-Signature: sha256=<HMAC(body)>` from the spec and `X-Webhook-Signature-V2`
 * (HMAC of `<timestamp>.<body>` with `X-Webhook-Timestamp`), verified by the Hermes webhook adapter.
 */

export const WEBHOOK_URL_KEY = 'settings.webhook_url';
/** after the 1st, 2nd, 3rd, 4th failure; then it gives up */
export const RETRY_MINUTES = [1, 5, 15, 60];
const TIMEOUT_MS = 10_000;

/** Readable delivery error (instead of "This operation was aborted" and "fetch failed"). */
export function deliveryError(err: unknown, url: string): string {
  let host = url;
  try {
    host = new URL(url).host;
  } catch {
    /* keep the whole address */
  }
  const tailnet = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) ? ' – Tailscale: is it running on both sides and can the container see it?' : '';
  if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) return `${host} did not respond within ${TIMEOUT_MS / 1000} s${tailnet}`;
  const code = (err as { cause?: { code?: string } })?.cause?.code;
  if (code) return `${host}: connection failed (${code})${tailnet}`;
  return err instanceof Error ? err.message : String(err);
}

export interface DeliveryResult {
  ok: boolean;
  status: number | null;
  error: string | null;
}

export class WebhookService {
  private readonly kv: KvStore;
  private running = false;

  constructor(
    private readonly db: Db,
    private readonly now: Clock,
    private readonly secret: string | null,
    private readonly defaultUrl: string | null,
    private readonly fetchFn: FetchFn = fetch,
    private readonly timeZone = 'Europe/Berlin',
  ) {
    this.kv = new KvStore(db, now);
  }

  url(): string | null {
    return this.kv.get(WEBHOOK_URL_KEY)?.value || this.defaultUrl || null;
  }

  setUrl(url: string | null): void {
    if (url) this.kv.set(WEBHOOK_URL_KEY, url);
    else this.kv.delete(WEBHOOK_URL_KEY);
  }

  /** ISO time with the zone offset (`2026-09-08T22:40:00+02:00`). */
  localIso(d: Date): string {
    const parts: Record<string, string> = {};
    for (const p of new Intl.DateTimeFormat('en-CA', {
      timeZone: this.timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
      timeZoneName: 'longOffset',
    }).formatToParts(d))
      parts[p.type] = p.value;
    const off = (parts.timeZoneName ?? 'GMT').replace('GMT', '') || '+00:00';
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${off}`;
  }

  /** Queues an event for delivery. Returns the delivery id. */
  emit(event: WebhookEvent, body: Record<string, unknown>): string {
    const id = randomUUID();
    const at = this.now();
    const payload = { event, event_type: event, at: this.localIso(at), ...body };
    this.db
      .insert(schema.webhookOutbox)
      .values({ id, event, payload: JSON.stringify(payload), createdAt: at.toISOString(), nextAt: at.toISOString() })
      .run();
    // deliver outside the current request
    setTimeout(() => void this.processDue(), 0);
    return id;
  }

  sign(body: string, timestamp: number): Record<string, string> {
    if (!this.secret) return {};
    const h = (data: string) => createHmac('sha256', this.secret!).update(data).digest('hex');
    return {
      'X-Eink-Signature': `sha256=${h(body)}`,
      'X-Webhook-Timestamp': String(timestamp),
      'X-Webhook-Signature-V2': h(`${timestamp}.${body}`),
    };
  }

  async deliver(url: string, id: string, event: string, body: string): Promise<DeliveryResult> {
    const ts = Math.floor(this.now().getTime() / 1000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      // no metadata/link-local, not even as an IP literal; redirects are not followed (POST to another address)
      const host = new URL(url).hostname;
      if (isIP(host.replace(/^\[|\]$/g, '')) && isLinkLocalOrMeta(host)) return { ok: false, status: null, error: 'The address points to a link-local or metadata server – not allowed' };
      const res = await this.fetchFn(url, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'inkhub-server',
          'X-Eink-Event': event,
          'X-Eink-Delivery': id,
          ...this.sign(body, ts),
        },
        body,
        signal: controller.signal,
      });
      if (res.ok) {
        await res.body?.cancel().catch(() => {});
        return { ok: true, status: res.status, error: null };
      }
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => {});
        return { ok: false, status: res.status, error: `HTTP ${res.status} – redirect (${res.headers.get('location') ?? '?'}); enter the final address` };
      }
      return { ok: false, status: res.status, error: `HTTP ${res.status}${await failureHint(res)}` };
    } catch (err) {
      return { ok: false, status: null, error: deliveryError(err, url) };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Delivers everything that is due. Called after emit() and periodically from the scheduler. */
  async processDue(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let sent = 0;
    try {
      const nowIso = this.now().toISOString();
      const due = this.db
        .select()
        .from(schema.webhookOutbox)
        .where(and(isNull(schema.webhookOutbox.deliveredAt), isNull(schema.webhookOutbox.failedAt), or(isNull(schema.webhookOutbox.nextAt), lte(schema.webhookOutbox.nextAt, nowIso))))
        .orderBy(asc(schema.webhookOutbox.createdAt))
        .limit(20)
        .all();
      const url = this.url();
      for (const row of due) {
        if (!url) {
          this.db.update(schema.webhookOutbox).set({ failedAt: nowIso, lastError: 'Webhook URL is not set' }).where(eq(schema.webhookOutbox.id, row.id)).run();
          continue;
        }
        const r = await this.deliver(url, row.id, row.event, row.payload);
        const attempts = row.attempts + 1;
        const at = this.now();
        if (r.ok) {
          sent++;
          this.db.update(schema.webhookOutbox).set({ attempts, deliveredAt: at.toISOString(), lastError: null }).where(eq(schema.webhookOutbox.id, row.id)).run();
        } else {
          const wait = RETRY_MINUTES[attempts - 1];
          this.db
            .update(schema.webhookOutbox)
            .set({
              attempts,
              lastError: r.error,
              nextAt: wait ? new Date(at.getTime() + wait * 60_000).toISOString() : null,
              failedAt: wait ? null : at.toISOString(),
            })
            .where(eq(schema.webhookOutbox.id, row.id))
            .run();
        }
      }
    } finally {
      this.running = false;
    }
    return sent;
  }

  recent(limit = 20) {
    return this.db
      .select()
      .from(schema.webhookOutbox)
      .orderBy(schema.webhookOutbox.createdAt)
      .all()
      .slice(-limit)
      .reverse()
      .map((r) => ({
        id: r.id,
        event: r.event,
        createdAt: r.createdAt,
        attempts: r.attempts,
        deliveredAt: r.deliveredAt,
        failedAt: r.failedAt,
        lastError: r.lastError,
        nextAt: r.deliveredAt || r.failedAt ? null : r.nextAt,
      }));
  }
}

/**
 * Who answered with an error: Cloudflare (the tunnel did not reach Hermes, WAF) or Hermes itself
 * (start of the response). Shown in the web app as the reason for a failed delivery.
 */
async function failureHint(res: Response): Promise<string> {
  const text = (await readLimited(res, 16 * 1024).then((b) => b.toString('utf8')).catch(() => '')).replace(/\s+/g, ' ').trim();
  const cloudflare = res.headers.get('server')?.toLowerCase() === 'cloudflare' || res.headers.has('cf-ray');
  const html = /<html|<!doctype/i.test(text);
  // a response from Hermes itself (JSON) wins: 502 from the adapter = it could not deliver further
  // (e.g. --deliver-only to WhatsApp), not a tunnel error
  if (text && !html) return ` – ${text.slice(0, 120)}${res.status === 502 ? ' (Hermes did not deliver the message further – check that the subscription\'s target platform is connected in Hermes)' : ''}`;
  if (cloudflare && [502, 503, 504, 520, 521, 522, 523, 524, 530].includes(res.status)) return ' – Cloudflare: Hermes behind the tunnel is not responding (port 8644 / webhook adapter)';
  if (cloudflare && res.status === 403) return ' – Cloudflare WAF blocked the request';
  return '';
}
