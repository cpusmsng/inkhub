import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/**
 * Safe outgoing HTTP requests (SSRF). The address is checked before every hop:
 * an IP literal directly, a name after DNS (all addresses), redirects by hand (each one again), the body
 * is read with a limit even without Content-Length.
 *
 * Policies:
 * - `public`: only the public internet (images from a URL) – no
 *   loopback, LAN, CGNAT/Tailscale, link-local, ULA or single-label names (Docker networks).
 * - `lan`: LAN and Tailscale allowed too (custom sources, webhook to Hermes), only
 *   link-local and cloud metadata are blocked.
 */

export type AddressPolicy = 'public' | 'lan';
export type LookupFn = (host: string) => Promise<{ address: string }[]>;

export const defaultLookup: LookupFn = (host) => dnsLookup(host, { all: true, verbatim: true });

export class NetGuardError extends Error {
  constructor(
    message: string,
    readonly code: 'blocked' | 'too_big' | 'timeout' | 'network' | 'redirect',
  ) {
    super(message);
  }
}

/** IPv4 from IPv4-mapped/compatible IPv6 (`::ffff:a9fe:a9fe`, `::ffff:169.254.169.254`, `::7f00:1`), otherwise null. */
export function embeddedV4(addr: string): string | null {
  const a = addr.replace(/^\[|\]$/g, '').toLowerCase();
  // WHATWG URL and DNS give the short form; the long "0:0:0:0:0:ffff:…" is shortened to "::ffff:…"
  const s = a.replace(/^(?:0{1,4}:){5}(ffff:)?/, '::$1');
  const m = s.match(/^::(?:ffff:)?(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/);
  if (!m) return null;
  if (m[1]) return m[1];
  const hi = parseInt(m[2]!, 16);
  const lo = parseInt(m[3]!, 16);
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

function v4Parts(ip: string): [number, number] {
  const [a, b] = ip.split('.').map(Number) as [number, number];
  return [a, b];
}

/** Link-local and cloud metadata (always blocked). */
export function isLinkLocalOrMeta(addr: string): boolean {
  const raw = addr.replace(/^\[|\]$/g, '').toLowerCase();
  const ip = embeddedV4(raw) ?? raw;
  if (isIP(ip) === 4) {
    const [a, b] = v4Parts(ip);
    return (a === 169 && b === 254) || a === 0;
  }
  if (isIP(ip) === 6) return /^fe[89ab]/.test(ip) || ip === 'fd00:ec2::254' || ip === '::';
  return false;
}

/** Not a public address: loopback, LAN, CGNAT (Tailscale), link-local, ULA, multicast. */
export function isNonPublicAddress(addr: string): boolean {
  const raw = addr.replace(/^\[|\]$/g, '').toLowerCase();
  const ip = embeddedV4(raw) ?? raw;
  if (isIP(ip) === 4) {
    const [a, b] = v4Parts(ip);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19));
  }
  if (isIP(ip) === 6) return ip === '::' || ip === '::1' || /^f[cd]/.test(ip) || /^fe[89ab]/.test(ip) || ip.startsWith('ff') || ip.startsWith('64:ff9b:') || ip.startsWith('::');
  return true;
}

const BLOCKED_HOSTS = new Set(['metadata', 'metadata.google.internal', 'metadata.goog']);

function blocked(addr: string, policy: AddressPolicy): boolean {
  return policy === 'public' ? isNonPublicAddress(addr) : isLinkLocalOrMeta(addr);
}

/** Checks the URL host against the policy (an IP literal directly, a name via DNS – all addresses). */
export async function assertAllowedHost(url: URL, policy: AddressPolicy, lookup: LookupFn = defaultLookup): Promise<void> {
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (BLOCKED_HOSTS.has(host)) throw new NetGuardError('The address points to a metadata server – not allowed', 'blocked');
  if (isIP(host)) {
    if (blocked(host, policy)) throw new NetGuardError(policy === 'public' ? 'The address points to a private network' : 'The address points to a link-local or metadata server – not allowed', 'blocked');
    return;
  }
  if (policy === 'public' && (!host.includes('.') || /\.(localhost|local|internal|lan|home\.arpa)$/.test(host))) throw new NetGuardError('The address points to a private network', 'blocked');
  let addrs: { address: string }[];
  try {
    addrs = await lookup(host);
  } catch {
    throw new NetGuardError(`The address ${host} cannot be resolved (DNS)`, 'network');
  }
  if (!addrs.length || addrs.some((a) => blocked(a.address, policy))) throw new NetGuardError(policy === 'public' ? 'The address points to a private network' : 'The address points to a link-local or metadata server – not allowed', 'blocked');
}

/** Response body of at most `max` bytes (checks Content-Length and while reading). */
export async function readLimited(res: Response, max: number): Promise<Buffer> {
  const tooBig = () => new NetGuardError(`The response is larger than ${max >= 1024 * 1024 ? `${Math.round(max / 1024 / 1024)} MB` : `${Math.round(max / 1024)} kB`}`, 'too_big');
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

export interface SafeFetchOptions {
  fetchFn?: typeof fetch;
  lookup?: LookupFn;
  policy: AddressPolicy;
  maxBytes: number;
  timeoutMs: number;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  /** 0 = do not follow redirects (returns the 3xx) */
  maxRedirects?: number;
  /** headers (keys, tokens) not sent to another origin after a redirect */
  sensitiveHeaders?: string[];
  /** allowed schemes (default http and https) */
  protocols?: string[];
}

export interface SafeResponse {
  status: number;
  ok: boolean;
  headers: Headers;
  body: Buffer;
  url: URL;
}

/** A request with an address check on every hop, manual redirects, a time and size limit. */
export async function safeFetch(raw: string | URL, o: SafeFetchOptions): Promise<SafeResponse> {
  const fetchFn = o.fetchFn ?? fetch;
  const protocols = o.protocols ?? ['http:', 'https:'];
  let url = new URL(raw);
  const origin = url.origin;
  const headers = new Headers(o.headers ?? {});
  let method = o.method ?? 'GET';
  let body = o.body;
  const deadline = Date.now() + o.timeoutMs;
  const maxRedirects = o.maxRedirects ?? 3;
  for (let hop = 0; ; hop++) {
    if (!protocols.includes(url.protocol)) throw new NetGuardError(`Scheme not allowed: ${url.protocol}`, 'blocked');
    if (url.username || url.password) throw new NetGuardError('The address must not contain a user name and password', 'blocked');
    await assertAllowedHost(url, o.policy, o.lookup);
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), Math.max(1, deadline - Date.now()));
    try {
      let res: Response;
      try {
        res = await fetchFn(url, { method, headers, body, signal: controller.signal, redirect: 'manual' });
      } catch {
        throw new NetGuardError(controller.signal.aborted ? 'The server did not respond in time' : 'The server is unreachable (network)', controller.signal.aborted ? 'timeout' : 'network');
      }
      const location = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && location && maxRedirects > 0) {
        await res.body?.cancel().catch(() => {});
        if (hop >= maxRedirects) throw new NetGuardError('Too many redirects', 'redirect');
        url = new URL(location, url);
        if (url.origin !== origin) for (const h of o.sensitiveHeaders ?? []) headers.delete(h);
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
          method = 'GET';
          body = undefined;
          headers.delete('content-type');
        }
        continue;
      }
      let buf: Buffer;
      try {
        buf = await readLimited(res, o.maxBytes);
      } catch (err) {
        if (err instanceof NetGuardError) throw err;
        throw new NetGuardError(controller.signal.aborted ? 'The server did not respond in time' : 'The connection was interrupted', controller.signal.aborted ? 'timeout' : 'network');
      }
      return { status: res.status, ok: res.ok, headers: res.headers, body: buf, url };
    } finally {
      clearTimeout(t);
    }
  }
}
