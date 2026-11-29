import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { asc, eq } from 'drizzle-orm';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { z } from 'zod';
import type { FetchFn } from '../fetch-fn.js';
import { schema, type Db } from '../db/index.js';
import { isBlockedAddress, type LookupFn } from './calendar.js';
import type { Sandbox, ScriptRun } from './sandbox.js';
import { SecretStore, SecretsError } from './secrets.js';

/**
 * Custom data sources – a registry managed by the admin:
 *
 * - `http`: the server fetches a URL at an interval (GET/POST, query, headers, body, auth Bearer/Basic/
 *   API key in a header or in the query), parses JSON/XML/text and optionally runs it through
 *   a transform script in QuickJS. The secret part of auth is in the vault, never returned to the browser.
 * - `webhook`: an external system sends JSON to `POST /api/hook/<id>` with a token (header
 *   `Authorization: Bearer` or `?token=`). The token is stored encrypted in the vault so the admin
 *   can show it again.
 *
 * The source data (transform result) is available in page bindings under the page source name
 * (`{ type: 'custom', source: '<id>' }`). Data change → `onUpdate` → new frame.
 */

export const MIN_INTERVAL_S = 60;
export const DEFAULT_INTERVAL_S = 15 * 60;
export const RESPONSE_MAX_BYTES = 5 * 1024 * 1024;
/** body of an incoming webhook */
export const HOOK_MAX_BYTES = 256 * 1024;
/** source data (after the transform) – goes into bindings and is hashed for every cache key */
export const DATA_MAX_BYTES = 512 * 1024;
/** the last raw response is stored for the field tree only up to this size */
const RAW_STORE_MAX = 256 * 1024;
/** raw response in "Test" */
const RAW_TEST_MAX = 1024 * 1024;
const MAX_REDIRECTS = 5;
const TICK_MS = 30_000;
const USER_AGENT = 'inkhub-server';

export type SourceKind = 'http' | 'webhook';
export type SourceStatus = 'pending' | 'ok' | 'error';

export const STATUS_TEXT: Record<SourceStatus, string> = {
  pending: 'Waiting for data',
  ok: 'OK',
  error: 'Error',
};

export class SourceError extends Error {
  constructor(
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
  }
}

// ── configuration ────────────────────────────────────────────────────────────

const HeaderName = z.string().trim().min(1).max(100).regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/, 'Invalid header name');
const NoNewline = z.string().max(4000).regex(/^[^\r\n]*$/, 'The value must not contain a line break');
const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'connection', 'transfer-encoding', 'keep-alive', 'upgrade', 'te', 'trailer', 'proxy-authorization', 'cookie']);

export const HttpAuth = z
  .object({
    type: z.enum(['none', 'bearer', 'basic', 'header', 'query']).default('none'),
    /** Basic: user name */
    username: z.string().max(200).default(''),
    /** header/query: name of the header or parameter (e.g. X-API-Key, apikey) */
    name: z.string().max(100).default(''),
  })
  .superRefine((a, ctx) => {
    if (a.type === 'header' && !HeaderName.safeParse(a.name).success) ctx.addIssue({ code: 'custom', message: 'Enter the name of the header with the API key (e.g. X-API-Key)', path: ['name'] });
    if (a.type === 'query' && !/^[\w.[\]-]{1,100}$/.test(a.name)) ctx.addIssue({ code: 'custom', message: 'Enter the name of the parameter with the API key (e.g. apikey)', path: ['name'] });
  });

export const HttpConfig = z.object({
  method: z.enum(['GET', 'POST']).default('GET'),
  url: z.string().trim().min(8).max(2000),
  query: z.array(z.object({ key: z.string().trim().min(1).max(200), value: z.string().max(2000) })).max(50).default([]),
  headers: z
    .array(z.object({ key: HeaderName, value: NoNewline }))
    .max(50)
    .default([])
    .refine((h) => h.every((x) => !FORBIDDEN_HEADERS.has(x.key.toLowerCase())), 'This header cannot be set'),
  body: z.string().max(64 * 1024).default(''),
  auth: HttpAuth.default({ type: 'none', username: '', name: '' }),
  format: z.enum(['json', 'xml', 'text']).default('json'),
  intervalS: z.number().int().min(MIN_INTERVAL_S).max(7 * 86400).default(DEFAULT_INTERVAL_S),
  timeoutS: z.number().int().min(1).max(60).default(15),
});
export type HttpConfig = z.infer<typeof HttpConfig>;

export const Transform = z.string().max(100_000).nullable();
const Name = z.string().trim().min(1).max(80);

export const CreateSource = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('http'), name: Name, http: HttpConfig, transform: Transform.default(null), secret: z.string().max(4000).nullable().optional() }),
  z.object({ kind: z.literal('webhook'), name: Name, transform: Transform.default(null) }),
]);
export type CreateSource = z.infer<typeof CreateSource>;

export const PatchSource = z.object({
  name: Name.optional(),
  http: HttpConfig.optional(),
  transform: Transform.optional(),
  /** undefined = keep, null or '' = delete, text = set */
  secret: z.string().max(4000).nullable().optional(),
});
export type PatchSource = z.infer<typeof PatchSource>;

/** "Test" an unsaved draft (form) or a saved source. */
export const TestSource = z.object({
  /** saved source: missing parts (secret, configuration) are taken from it */
  id: z.string().regex(/^src_[0-9a-f]{12}$/).optional(),
  kind: z.enum(['http', 'webhook']).optional(),
  http: HttpConfig.optional(),
  transform: Transform.optional(),
  secret: z.string().max(4000).nullable().optional(),
  /** webhook: a sample body instead of the last received one */
  sample: z.unknown().optional(),
});
export type TestSource = z.infer<typeof TestSource>;

// ── URL safety ────────────────────────────────────────────────

const BLOCKED_HOSTS = new Set(['metadata', 'metadata.google.internal', 'metadata.goog']);

/** http(s), no user name and password in the URL, not link-local/metadata (private ranges are allowed). */
export function checkSourceUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new SourceError('Invalid address (URL)');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new SourceError('The address must start with http:// or https://');
  if (u.username || u.password) throw new SourceError('Do not put the user name and password in the address – use Basic authentication');
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (BLOCKED_HOSTS.has(host) || isBlockedAddress(host)) throw new SourceError('The address points to a link-local or metadata server – not allowed');
  return u;
}

async function readLimited(res: Response, max: number): Promise<Buffer> {
  const tooBig = () => new SourceError(`The response is larger than ${Math.round(max / 1024 / 1024)} MB`, 502);
  const len = Number(res.headers.get('content-length') ?? '0');
  if (len > max) {
    await res.body?.cancel().catch(() => {});
    throw tooBig();
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw tooBig();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

const xml = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', parseAttributeValue: true, trimValues: true });

/** Parses the response body by the source format. */
export function parseBody(text: string, format: HttpConfig['format']): unknown {
  if (format === 'text') return text;
  if (format === 'json') {
    if (!text.trim()) return null;
    try {
      return JSON.parse(text) as unknown;
    } catch (err) {
      throw new SourceError(`The response is not valid JSON (${err instanceof Error ? err.message : String(err)}) – is it XML or text?`, 502);
    }
  }
  // XML: DOCTYPE with entities (billion laughs) is not accepted
  if (/<!ENTITY/i.test(text)) throw new SourceError('XML with entity definitions (<!ENTITY) is not allowed', 502);
  const valid = XMLValidator.validate(text);
  if (valid !== true) throw new SourceError(`The response is not valid XML (${valid.err.msg}, line ${valid.err.line})`, 502);
  return xml.parse(text) as unknown;
}

const jsonSize = (v: unknown): number => {
  try {
    return Buffer.byteLength(JSON.stringify(v) ?? 'null');
  } catch {
    return Infinity;
  }
};

/** Value for the browser: a large response is replaced by a note. */
function capped(v: unknown, max: number): { value: unknown; truncated: boolean } {
  return jsonSize(v) <= max ? { value: v, truncated: false } : { value: null, truncated: true };
}

const sha = (s: string) => createHash('sha256').update(s).digest();
function sameToken(a: string, b: string): boolean {
  return timingSafeEqual(sha(a), sha(b));
}

// ── API types ────────────────────────────────────────────────────────────────

export interface SourceView {
  id: string;
  kind: SourceKind;
  name: string;
  status: SourceStatus;
  statusText: string;
  lastSyncAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** HTTP configuration without the secret; null for a webhook */
  http: HttpConfig | null;
  /** whether the secret part of auth is set (the value is never returned) */
  secretSet: boolean;
  transform: string | null;
  /** webhook: the path to send to (the token separately via `GET …/token`) */
  hookPath: string | null;
  dataRev: number;
}

export interface SourceOption {
  id: string;
  name: string;
  kind: SourceKind;
  status: SourceStatus;
}

/** Result of one fetch/receive (also "Test"). */
export interface FetchOutcome {
  ok: boolean;
  /** the step that failed */
  stage: 'fetch' | 'parse' | 'transform' | 'data' | null;
  httpStatus: number | null;
  headers: Record<string, string>;
  raw: unknown;
  rawTruncated: boolean;
  data: unknown;
  logs: string[];
  error: string | null;
  ms: number;
}

export interface SourcesConfig {
  tz: string;
  secretsKey: string | null;
}

export interface SourcesOptions {
  lookup?: LookupFn;
  /** pauses between retries on a temporary error (network, 5xx, 429) in scheduled fetches */
  retryDelaysMs?: number[];
}

type Row = typeof schema.customSources.$inferSelect;

const newId = () => `src_${randomBytes(6).toString('hex')}`;
const newToken = () => randomBytes(24).toString('base64url');
const authSecret = (id: string) => `source:auth:${id}`;
const hookSecret = (id: string) => `source:hook:${id}`;
const defaultLookup: LookupFn = (host) => dnsLookup(host, { all: true });

/** temporary error (worth retrying) */
class TransientError extends SourceError {}
/** results that failed temporarily (network, timeout, 5xx, 429) – retried in a scheduled run */
const transientOutcomes = new WeakSet<FetchOutcome>();

export class CustomSourceService {
  readonly secrets: SecretStore;
  /** the data of a source changed (new frame and wake the long-poll) */
  onUpdate: () => void = () => {};

  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<void> | null = null;
  private inflight = new Map<string, Promise<FetchOutcome>>();
  private failures = new Map<string, number>();
  /** parsed data by (id, dataRev) – the renderer reads them for every cache key */
  private cache = new Map<string, { rev: number; data: unknown }>();
  private readonly lookup: LookupFn;
  private readonly retryDelaysMs: number[];

  constructor(
    private readonly db: Db,
    private readonly fetchFn: FetchFn,
    private readonly sandbox: Sandbox,
    private readonly config: SourcesConfig,
    private readonly now: () => Date = () => new Date(),
    opts: SourcesOptions = {},
  ) {
    this.secrets = new SecretStore(db, config.secretsKey, now);
    this.lookup = opts.lookup ?? defaultLookup;
    this.retryDelaysMs = opts.retryDelaysMs ?? [2000, 5000];
  }

  // ── timer ──────────────────────────────────────────────────────────────────
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.syncDue(), TICK_MS);
    this.timer.unref?.();
    void this.syncDue();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** When an HTTP source is due: the interval, longer after errors (2×, 4×…, at most max(interval, 1 h)). */
  private dueAt(s: Row, cfg: HttpConfig): number {
    if (!s.lastSyncAt) return 0;
    const fails = this.failures.get(s.id) ?? 0;
    const base = cfg.intervalS * 1000;
    const wait = fails ? Math.min(base * 2 ** (fails - 1), Math.max(base, 3600_000)) : base;
    return Date.parse(s.lastSyncAt) + wait;
  }

  /** Fetches the HTTP sources that are due (retrying on a temporary error). */
  syncDue(): Promise<void> {
    if (this.running) return this.running;
    this.running = (async () => {
      const nowMs = this.now().getTime();
      for (const s of this.rows()) {
        if (s.kind !== 'http') continue;
        const cfg = this.httpConfig(s);
        if (!cfg || this.dueAt(s, cfg) > nowMs) continue;
        await this.syncSource(s.id, true).catch(() => {});
      }
    })().finally(() => (this.running = null));
    return this.running;
  }

  /** Fetches a source now and stores the result (the "Test" button on a saved source). */
  syncSource(id: string, retry = false): Promise<FetchOutcome> {
    const running = this.inflight.get(id);
    if (running) return running;
    const job = this.doSync(id, retry).finally(() => this.inflight.delete(id));
    this.inflight.set(id, job);
    return job;
  }

  private async doSync(id: string, retry: boolean): Promise<FetchOutcome> {
    const s = this.row(id);
    if (!s) throw new SourceError('Source not found', 404);
    if (s.kind !== 'http') throw new SourceError('A webhook is not fetched – an external system sends the data');
    const cfg = this.httpConfig(s);
    if (!cfg) throw new SourceError('Corrupted source configuration');
    const secret = this.secretOf(id);
    let out = await this.fetchAndTransform(cfg, secret, s.transform, this.data(id), s);
    for (const delay of retry ? this.retryDelaysMs : []) {
      if (out.ok || !transientOutcomes.has(out)) break;
      await new Promise((r) => setTimeout(r, delay));
      out = await this.fetchAndTransform(cfg, secret, s.transform, this.data(id), s);
    }
    this.store(s, out);
    return out;
  }

  /** Writes the result to the source; when the data changes it bumps the revision and reports the change. */
  private store(s: Row, out: FetchOutcome): void {
    const at = this.now().toISOString();
    if (!out.ok) {
      this.db.update(schema.customSources).set({ status: 'error', lastSyncAt: at, lastError: out.error, lastErrorAt: at }).where(eq(schema.customSources.id, s.id)).run();
      this.failures.set(s.id, (this.failures.get(s.id) ?? 0) + 1);
      return;
    }
    this.failures.delete(s.id);
    const json = JSON.stringify(out.data ?? null);
    const rawJson = out.rawTruncated ? null : JSON.stringify(out.raw ?? null);
    const changed = json !== s.data;
    const rev = changed ? s.dataRev + 1 : s.dataRev;
    this.db
      .update(schema.customSources)
      .set({
        status: 'ok',
        lastSyncAt: at,
        lastSuccessAt: at,
        lastError: null,
        lastErrorAt: null,
        data: json,
        raw: rawJson && rawJson.length <= RAW_STORE_MAX ? rawJson : null,
        dataRev: rev,
      })
      .where(eq(schema.customSources.id, s.id))
      .run();
    if (changed) {
      this.cache.set(s.id, { rev, data: out.data ?? null });
      this.onUpdate();
    }
  }

  // ── HTTP ───────────────────────────────────────────────────────────────────
  private async assertSafeHost(url: URL): Promise<void> {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(host)) return;
    let addrs: { address: string }[];
    try {
      addrs = await this.lookup(host);
    } catch {
      throw new TransientError(`The address ${host} cannot be resolved (DNS)`, 502);
    }
    if (!addrs.length || addrs.some((a) => isBlockedAddress(a.address))) throw new SourceError('The address points to a link-local or metadata server – not allowed');
  }

  /** One fetch (without storing): the request, address check after DNS and redirects, 5 MB limit. */
  async fetchHttp(cfg: HttpConfig, secret: string | null): Promise<{ status: number; headers: Record<string, string>; body: unknown }> {
    let url = checkSourceUrl(cfg.url);
    for (const q of cfg.query) url.searchParams.append(q.key, q.value);
    if (cfg.auth.type === 'query' && secret) url.searchParams.set(cfg.auth.name, secret);
    const headers = new Headers({
      'User-Agent': USER_AGENT,
      Accept: cfg.format === 'json' ? 'application/json, */*;q=0.5' : cfg.format === 'xml' ? 'application/xml, text/xml, */*;q=0.5' : '*/*',
    });
    for (const h of cfg.headers) headers.set(h.key, h.value);
    const authHeaders: string[] = [];
    if (secret) {
      if (cfg.auth.type === 'bearer') headers.set('Authorization', `Bearer ${secret}`);
      if (cfg.auth.type === 'basic') headers.set('Authorization', `Basic ${Buffer.from(`${cfg.auth.username}:${secret}`).toString('base64')}`);
      if (cfg.auth.type === 'header') headers.set(cfg.auth.name, secret);
      if (cfg.auth.type !== 'none' && cfg.auth.type !== 'query') authHeaders.push(cfg.auth.type === 'header' ? cfg.auth.name : 'Authorization');
    }
    let method: string = cfg.method;
    let body: string | undefined = cfg.method === 'POST' ? cfg.body : undefined;
    if (body !== undefined && !headers.has('content-type')) headers.set('Content-Type', /^\s*[[{]/.test(body) ? 'application/json' : 'text/plain; charset=utf-8');
    const origin = url.origin;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      await this.assertSafeHost(url);
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), cfg.timeoutS * 1000);
      try {
        let res: Response;
        try {
          res = await this.fetchFn(url, { method, headers, body, signal: controller.signal, redirect: 'manual' });
        } catch {
          throw new TransientError(controller.signal.aborted ? `The source did not respond within ${cfg.timeoutS} s` : 'The source is unreachable (network)', 502);
        }
        const location = res.headers.get('location');
        if (res.status >= 300 && res.status < 400 && location) {
          await res.body?.cancel().catch(() => {});
          url = checkSourceUrl(new URL(location, url).toString());
          // a secret in a header is not sent to a foreign server
          if (url.origin !== origin) for (const h of authHeaders) headers.delete(h);
          if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
            method = 'GET';
            body = undefined;
            headers.delete('content-type');
          }
          continue;
        }
        if (res.status === 429 || res.status >= 500) {
          await res.body?.cancel().catch(() => {});
          throw new TransientError(`The source returned HTTP ${res.status}`, 502);
        }
        if (res.status >= 400) {
          await res.body?.cancel().catch(() => {});
          const hint = res.status === 401 || res.status === 403 ? ' – check the authentication (token, key)' : res.status === 404 ? ' – check the address' : '';
          throw new SourceError(`The source returned HTTP ${res.status}${hint}`, 502);
        }
        const buf = await readLimited(res, RESPONSE_MAX_BYTES);
        const out: Record<string, string> = {};
        let n = 0;
        res.headers.forEach((v, k) => {
          if (n++ < 50 && k !== 'set-cookie') out[k] = v;
        });
        return { status: res.status, headers: out, body: buf };
      } finally {
        clearTimeout(t);
      }
    }
    throw new SourceError('Too many redirects', 502);
  }

  private ctx(s: Pick<Row, 'id' | 'name'> | null, previous: unknown) {
    return { now: this.now().toISOString(), tz: this.config.tz, previous: previous ?? null, source: { id: s?.id ?? null, name: s?.name ?? null, previous: previous ?? null } };
  }

  /** transform script (if any) over the response; without a script the data is the parsed body itself */
  private transform(code: string | null, response: { status: number; headers: Record<string, string>; body: unknown }, ctx: unknown): ScriptRun {
    if (!code?.trim()) return { ok: true, result: response.body, logs: [], error: null, ms: 0 };
    return this.sandbox.call(code, 'transform', [response, ctx], { filename: 'transform.js' });
  }

  private async fetchAndTransform(cfg: HttpConfig, secret: string | null, code: string | null, previous: unknown, s: Pick<Row, 'id' | 'name'> | null): Promise<FetchOutcome> {
    const started = Date.now();
    const base: FetchOutcome = { ok: false, stage: 'fetch', httpStatus: null, headers: {}, raw: null, rawTruncated: false, data: null, logs: [], error: null, ms: 0 };
    const finish = (o: Partial<FetchOutcome>): FetchOutcome => ({ ...base, ...o, ms: Date.now() - started });
    let res: { status: number; headers: Record<string, string>; body: unknown };
    try {
      res = await this.fetchHttp(cfg, secret);
    } catch (err) {
      if (err instanceof SourceError) {
        const out = finish({ error: err.message });
        if (err instanceof TransientError) transientOutcomes.add(out);
        return out;
      }
      return finish({ error: `Fetch failed: ${err instanceof Error ? err.message : String(err)}` });
    }
    let body: unknown;
    try {
      body = parseBody((res.body as Buffer).toString('utf8'), cfg.format);
    } catch (err) {
      return finish({ stage: 'parse', httpStatus: res.status, headers: res.headers, error: err instanceof Error ? err.message : String(err) });
    }
    const raw = capped(body, RAW_TEST_MAX);
    const common = { httpStatus: res.status, headers: res.headers, raw: raw.value, rawTruncated: raw.truncated };
    const run = this.transform(code, { status: res.status, headers: res.headers, body }, this.ctx(s, previous));
    if (!run.ok) return finish({ ...common, stage: 'transform', logs: run.logs, error: `Transform: ${run.error}` });
    if (jsonSize(run.result) > DATA_MAX_BYTES)
      return finish({ ...common, stage: 'data', logs: run.logs, error: `The source data is larger than ${DATA_MAX_BYTES / 1024} kB – pick only the fields you need with a transform script` });
    return finish({ ...common, ok: true, stage: null, data: run.result ?? null, logs: run.logs });
  }

  // ── webhook ────────────────────────────────────────────────────────────────
  /** Checks the webhook token (constant-time comparison). */
  checkHookToken(id: string, token: string | null | undefined): 'ok' | 'not_found' | 'bad_token' {
    const s = this.row(id);
    if (!s || s.kind !== 'webhook') return 'not_found';
    if (!token) return 'bad_token';
    let stored: string | null;
    try {
      stored = this.secrets.get(hookSecret(id));
    } catch {
      return 'bad_token';
    }
    return stored && sameToken(stored, token) ? 'ok' : 'bad_token';
  }

  /** A received webhook body (token already checked): transform and store. */
  receive(id: string, body: unknown, contentType: string | null): FetchOutcome {
    const s = this.row(id);
    if (!s || s.kind !== 'webhook') throw new SourceError('Source not found', 404);
    const out = this.processPush(s, body, contentType);
    this.store(s, out);
    return out;
  }

  private processPush(s: Pick<Row, 'id' | 'name' | 'transform'>, body: unknown, contentType: string | null): FetchOutcome {
    const started = Date.now();
    const raw = capped(body, RAW_TEST_MAX);
    const headers: Record<string, string> = contentType ? { 'content-type': contentType } : {};
    const run = this.transform(s.transform, { status: 200, headers, body }, this.ctx(s, this.data(s.id)));
    const base = { httpStatus: 200, headers, raw: raw.value, rawTruncated: raw.truncated, logs: run.logs, ms: Date.now() - started };
    if (!run.ok) return { ...base, ok: false, stage: 'transform', data: null, error: `Transform: ${run.error}` };
    if (jsonSize(run.result) > DATA_MAX_BYTES) return { ...base, ok: false, stage: 'data', data: null, error: `The source data is larger than ${DATA_MAX_BYTES / 1024} kB` };
    return { ...base, ok: true, stage: null, data: run.result ?? null, error: null };
  }

  /** The webhook token (the admin wants to copy it again). */
  hookToken(id: string): string {
    const s = this.row(id);
    if (!s || s.kind !== 'webhook') throw new SourceError('Source not found', 404);
    const t = this.secrets.get(hookSecret(id));
    if (!t) throw new SourceError('The token is missing – generate a new one', 404);
    return t;
  }

  /** A new webhook token; the old one stops working right away. */
  regenerateToken(id: string): string {
    const s = this.row(id);
    if (!s || s.kind !== 'webhook') throw new SourceError('Source not found', 404);
    const t = newToken();
    this.secrets.set(hookSecret(id), t);
    this.touchRow(id);
    return t;
  }

  // ── "Test" ─────────────────────────────────────────────────────────────────
  /**
   * HTTP: fetches using the draft from the form (missing parts from the saved source, the secret
   * is never returned to the form). Stores nothing. Webhook: transform over the last received
   * body (or a sample).
   */
  async test(t: TestSource): Promise<FetchOutcome> {
    const saved = t.id ? this.row(t.id) : undefined;
    if (t.id && !saved) throw new SourceError('Source not found', 404);
    const kind = t.kind ?? (saved?.kind as SourceKind | undefined) ?? 'http';
    const code = t.transform !== undefined ? t.transform : (saved?.transform ?? null);
    const meta = saved ? { id: saved.id, name: saved.name } : null;
    if (kind === 'webhook') {
      let body: unknown = t.sample;
      if (body === undefined) {
        if (!saved?.raw) {
          if (saved?.data) throw new SourceError('The last received body is not stored (larger than 256 kB) – paste a sample');
          throw new SourceError('The webhook has not received anything yet – send it data or paste a sample JSON body');
        }
        body = JSON.parse(saved.raw) as unknown;
      }
      return this.processPush({ id: meta?.id ?? 'test', name: meta?.name ?? 'test', transform: code }, body, 'application/json');
    }
    const cfg = t.http ?? (saved ? this.httpConfig(saved) : null);
    if (!cfg) throw new SourceError('Missing HTTP configuration');
    let secret: string | null;
    if (t.secret !== undefined) secret = t.secret || null;
    else secret = saved ? this.secretOf(saved.id) : null;
    return this.fetchAndTransform(cfg, secret, code, saved ? this.data(saved.id) : null, meta);
  }

  // ── management ─────────────────────────────────────────────────────────────
  private rows(): Row[] {
    return this.db.select().from(schema.customSources).orderBy(asc(schema.customSources.createdAt)).all();
  }

  private row(id: string): Row | undefined {
    return this.db.select().from(schema.customSources).where(eq(schema.customSources.id, id)).get();
  }

  private touchRow(id: string): void {
    this.db.update(schema.customSources).set({ updatedAt: this.now().toISOString() }).where(eq(schema.customSources.id, id)).run();
  }

  private httpConfig(s: Row): HttpConfig | null {
    if (s.kind !== 'http') return null;
    try {
      return HttpConfig.parse(JSON.parse(s.config));
    } catch {
      return null;
    }
  }

  private secretOf(id: string): string | null {
    return this.secrets.has(authSecret(id)) ? this.secrets.get(authSecret(id)) : null;
  }

  private requireSecrets(what: string): void {
    if (!this.secrets.available) throw new SecretsError(`SECRETS_KEY is missing in .env (openssl rand -hex 32) – the ${what} is stored encrypted.`);
  }

  async create(input: CreateSource, actor: string): Promise<{ source: SourceView; token: string | null; sync: FetchOutcome | null }> {
    const id = newId();
    const at = this.now().toISOString();
    if (input.kind === 'http') {
      checkSourceUrl(input.http.url);
      if (input.secret) {
        this.requireSecrets('source secret');
        this.secrets.set(authSecret(id), input.secret);
      }
    } else this.requireSecrets('webhook token');
    const token = input.kind === 'webhook' ? newToken() : null;
    if (token) this.secrets.set(hookSecret(id), token);
    this.db
      .insert(schema.customSources)
      .values({
        id,
        kind: input.kind,
        name: input.name,
        config: input.kind === 'http' ? JSON.stringify(input.http) : '{}',
        transform: input.transform?.trim() ? input.transform : null,
        status: 'pending',
        createdAt: at,
        createdBy: actor,
        updatedAt: at,
      })
      .run();
    const sync = input.kind === 'http' ? await this.syncSource(id) : null;
    return { source: this.view(id)!, token, sync };
  }

  async update(id: string, patch: PatchSource): Promise<{ source: SourceView; sync: FetchOutcome | null }> {
    const s = this.row(id);
    if (!s) throw new SourceError('Source not found', 404);
    if (patch.http && s.kind !== 'http') throw new SourceError('A webhook has no HTTP configuration');
    if (patch.secret !== undefined && s.kind !== 'http') throw new SourceError('A webhook has no auth secret – use "Generate new token"');
    if (patch.http) checkSourceUrl(patch.http.url);
    if (patch.secret) {
      this.requireSecrets('source secret');
      this.secrets.set(authSecret(id), patch.secret);
    } else if (patch.secret !== undefined) this.secrets.delete(authSecret(id));
    const set: Partial<Row> = { updatedAt: this.now().toISOString() };
    if (patch.name !== undefined) set.name = patch.name;
    if (patch.http) set.config = JSON.stringify(patch.http);
    if (patch.transform !== undefined) set.transform = patch.transform?.trim() ? patch.transform : null;
    this.db.update(schema.customSources).set(set).where(eq(schema.customSources.id, id)).run();
    let sync: FetchOutcome | null = null;
    if (s.kind === 'http' && (patch.http || patch.secret !== undefined || patch.transform !== undefined)) {
      this.failures.delete(id);
      sync = await this.syncSource(id);
    }
    return { source: this.view(id)!, sync };
  }

  remove(id: string): boolean {
    const s = this.row(id);
    if (!s) return false;
    this.db.delete(schema.customSources).where(eq(schema.customSources.id, id)).run();
    this.secrets.delete(authSecret(id));
    this.secrets.delete(hookSecret(id));
    this.failures.delete(id);
    this.cache.delete(id);
    if (s.data !== null) this.onUpdate();
    return true;
  }

  list(): SourceView[] {
    return this.rows().map((s) => this.toView(s));
  }

  view(id: string): SourceView | null {
    const s = this.row(id);
    return s ? this.toView(s) : null;
  }

  /** For the picker in the editor (everyone logged in): without configuration. */
  options(): SourceOption[] {
    return this.rows().map((s) => ({ id: s.id, name: s.name, kind: s.kind as SourceKind, status: s.status as SourceStatus }));
  }

  /** The last received/fetched body and data (field tree in the settings). */
  lastPayload(id: string): { raw: unknown; data: unknown; at: string | null } {
    const s = this.row(id);
    if (!s) throw new SourceError('Source not found', 404);
    const parse = (v: string | null) => (v === null ? null : (JSON.parse(v) as unknown));
    return { raw: parse(s.raw), data: parse(s.data), at: s.lastSuccessAt };
  }

  private toView(s: Row): SourceView {
    const status = s.status as SourceStatus;
    return {
      id: s.id,
      kind: s.kind as SourceKind,
      name: s.name,
      status,
      statusText: s.kind === 'webhook' && status === 'pending' ? 'Waiting for the first data' : (STATUS_TEXT[status] ?? s.status),
      lastSyncAt: s.lastSyncAt,
      lastSuccessAt: s.lastSuccessAt,
      lastError: s.lastError,
      lastErrorAt: s.lastErrorAt,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      http: this.httpConfig(s),
      secretSet: this.secrets.has(authSecret(s.id)),
      transform: s.transform,
      hookPath: s.kind === 'webhook' ? `/api/hook/${s.id}` : null,
      dataRev: s.dataRev,
    };
  }

  // ── data for rendering ─────────────────────────────────────────────────────
  /** Current source data (null = none yet or the source does not exist). */
  data(id: string): unknown {
    const row = this.db.select({ rev: schema.customSources.dataRev, data: schema.customSources.data }).from(schema.customSources).where(eq(schema.customSources.id, id)).get();
    if (!row || row.data === null) return null;
    const hit = this.cache.get(id);
    if (hit && hit.rev === row.rev) return hit.data;
    let data: unknown = null;
    try {
      data = JSON.parse(row.data) as unknown;
    } catch {
      data = null;
    }
    this.cache.set(id, { rev: row.rev, data });
    return data;
  }
}
