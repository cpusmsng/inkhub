import type { FetchFn } from '../../fetch-fn.js';

/**
 * Garmin Connect client without Python. The sign-in flow is ported from `python-garminconnect`
 * 0.3.x (in March 2026 Garmin turned off the old OAuth1 flow that garth relied on):
 *
 * 1. GET the SSO sign-in page (cookies SESSION, __cf_bm) → after a few seconds
 *    POST `/<flow>/api/login` with user name and password (JSON). Response `MFA_REQUIRED` → code from
 *    e-mail or the app to `/<flow>/api/mfa/verifyCode` in the same SSO session.
 * 2. The service ticket (`ST-…`) is exchanged at `diauth.garmin.com` for DI OAuth2 tokens
 *    (access ~25 h, refresh ~30 days; the refresh token changes on every refresh).
 * 3. API (`connectapi.garmin.com`) with `Authorization: Bearer` and Android app headers.
 *
 * The Python version mimics a browser TLS fingerprint (curl_cffi). Node cannot, so Garmin
 * (Cloudflare) may refuse the sign-in from the server (403/429). Token refresh and the API work
 * from plain `fetch` in practice – that is why tokens can also be pasted (import).
 */

export const SSO = 'https://sso.garmin.com';
export const CONNECTAPI = 'https://connectapi.garmin.com';
export const DI_TOKEN_URL = 'https://diauth.garmin.com/di-oauth2-service/oauth/token';
const DI_GRANT_TYPE = 'https://connectapi.garmin.com/di-oauth2-service/oauth/grant/service_ticket';
/** Garmin Jr. (kids, Bounce/vívofit jr. watches): parent DI token → Jr. app token */
export const VIVOKID = 'https://vivokidapi.garmin.com/GCSVivokidServlet';
const JR_CLIENT_ID = 'VIVOFIT_JR_ANDROID';
/** token of a specific kid from the Garmin Jr. token (like `garmin_jr` for watch settings) */
const KID_GRANT = 'https://connectapi.garmin.com/di-oauth2-service/oauth/grant/gc_kid';
const JR_UA = 'GarminJr/2.0.0 (Android)';
export const DI_CLIENT_IDS = ['GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2', 'GARMIN_CONNECT_MOBILE_ANDROID_DI_2024Q4', 'GARMIN_CONNECT_MOBILE_ANDROID_DI', 'GARMIN_CONNECT_MOBILE_IOS_DI'];

const IOS_LOGIN_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
const DESKTOP_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** SSO sign-in flows: iOS mobile app and the web portal (fallback). */
export const FLOWS = {
  mobile: { path: 'mobile', signin: '/mobile/sso/en_US/sign-in', clientId: 'GCM_IOS_DARK', service: 'https://mobile.integration.garmin.com/gcm/ios', ua: IOS_LOGIN_UA, delayMs: [2000, 5000] },
  portal: { path: 'portal', signin: '/portal/sso/en-US/sign-in', clientId: 'GarminConnect', service: 'https://connect.garmin.com/app', ua: DESKTOP_UA, delayMs: [10_000, 20_000] },
} as const;
export type FlowName = keyof typeof FLOWS;

/** Native app headers (connectapi and diauth). */
export function nativeHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    'User-Agent': 'GCM-Android-5.23',
    'X-Garmin-User-Agent': 'com.garmin.android.apps.connectmobile/5.23; ; Google/sdk_gphone64_arm64/google; Android/33; Dalvik/2.1.0',
    'X-Garmin-Paired-App-Version': '10861',
    'X-Garmin-Client-Platform': 'Android',
    'X-App-Ver': '10861',
    'X-Lang': 'en',
    'X-GCExperience': 'GC5',
    'Accept-Language': 'en-US,en;q=0.9',
    ...extra,
  };
}

export interface GarminTokens {
  accessToken: string;
  refreshToken: string | null;
  clientId: string;
}

/** Errors with text for the user; `kind` sets the connector status. */
export class GarminError extends Error {
  constructor(
    message: string,
    readonly kind: 'credentials' | 'blocked' | 'mfa' | 'reauth' | 'network' | 'api',
    readonly statusCode = 502,
  ) {
    super(message);
  }
}

/** JWT payload without signature check (Garmin signs it; we only need `exp` and `client_id`). */
export function jwtPayload(token: string): Record<string, unknown> | null {
  const part = token.split('.')[1];
  if (!part) return null;
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Access token expiry (ms) or null. */
export function tokenExpiry(token: string): number | null {
  const exp = jwtPayload(token)?.exp;
  return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : null;
}

/**
 * Tokens from `garmin_tokens.json` (python-garminconnect 0.3.x: `di_token`, `di_refresh_token`,
 * `di_client_id`) or from a custom export (`accessToken`, …).
 */
export function parseTokenImport(raw: string): GarminTokens {
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new GarminError('This is not JSON. Paste the whole content of garmin_tokens.json.', 'credentials', 400);
  }
  const access = (v.di_token ?? v.accessToken ?? v.access_token) as unknown;
  const refresh = (v.di_refresh_token ?? v.refreshToken ?? v.refresh_token ?? null) as unknown;
  if (typeof access !== 'string' || access.split('.').length < 3) {
    throw new GarminError('di_token is missing in the JSON. Old tokens from garth (oauth1_token.json) cannot be used.', 'credentials', 400);
  }
  const fromJwt = jwtPayload(access)?.client_id;
  const clientId = (v.di_client_id ?? v.clientId ?? (typeof fromJwt === 'string' ? fromJwt : null) ?? DI_CLIENT_IDS[0]) as string;
  return { accessToken: access, refreshToken: typeof refresh === 'string' ? refresh : null, clientId };
}

// ── cookies for SSO ──────────────────────────────────────────────────────────
/** Minimal "cookie jar" for one SSO session (fetch in Node does not manage cookies). */
export class CookieJar {
  readonly cookies = new Map<string, string>();

  store(res: Response): void {
    const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const c of list) {
      const pair = c.split(';', 1)[0] ?? '';
      const i = pair.indexOf('=');
      if (i > 0) this.cookies.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
    }
  }

  header(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  toJSON(): Record<string, string> {
    return Object.fromEntries(this.cookies);
  }

  static from(obj: Record<string, string>): CookieJar {
    const jar = new CookieJar();
    for (const [k, v] of Object.entries(obj)) jar.cookies.set(k, v);
    return jar;
  }
}

/** Sign-in in progress waiting for the MFA code (holds the SSO session cookies – treat like a password). */
export interface MfaState {
  flow: FlowName;
  method: string;
  cookies: Record<string, string>;
}

export type LoginResult = { status: 'ok'; tokens: GarminTokens } | { status: 'mfa'; state: MfaState };

export interface GarminClientDeps {
  fetchFn: FetchFn;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  random?: () => number;
}

const qs = (o: Record<string, string>) => new URLSearchParams(o).toString();
const BLOCKED = new Set([403, 427, 429]);

export class GarminClient {
  private readonly fetchFn: FetchFn;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => Date;
  private readonly random: () => number;
  /** called after every token refresh (the refresh token changes – store it right away) */
  onTokens: (t: GarminTokens) => void = () => {};
  /** Garmin Jr. app token (valid ~6 h, in memory only) */
  private jr: { token: string; expires: number } | null = null;

  constructor(
    private tokens: GarminTokens | null,
    deps: GarminClientDeps,
  ) {
    this.fetchFn = deps.fetchFn;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = deps.now ?? (() => new Date());
    this.random = deps.random ?? Math.random;
  }

  get current(): GarminTokens | null {
    return this.tokens;
  }

  // ── sign-in ────────────────────────────────────────────────────────────────
  /**
   * User name and password: the mobile app flow first, the portal when blocked (403/429, CAPTCHA).
   * A wrong password stops right away (more attempts would only lock the account).
   */
  async login(email: string, password: string): Promise<LoginResult> {
    const errors: string[] = [];
    let blocked = 0;
    for (const flow of ['mobile', 'portal'] as FlowName[]) {
      try {
        return await this.loginFlow(flow, email, password);
      } catch (err) {
        if (!(err instanceof GarminError) || err.kind === 'credentials') throw err;
        if (err.kind === 'blocked') blocked++;
        errors.push(`${flow}: ${err.message}`);
      }
    }
    if (blocked === 2) {
      throw new GarminError(
        'Garmin blocked the sign-in from the server (Cloudflare, HTTP 403/429). Try later, or use "Paste tokens" (sign in on a computer with python-garminconnect).',
        'blocked',
        429,
      );
    }
    throw new GarminError(`Sign-in failed (${errors.join('; ')})`, 'network');
  }

  private async loginFlow(name: FlowName, email: string, password: string): Promise<LoginResult> {
    const f = FLOWS[name];
    const jar = new CookieJar();
    const params = { clientId: f.clientId, service: f.service };
    const signinUrl = `${SSO}${f.signin}?${qs(params)}`;
    const page = await this.ssoRequest(jar, signinUrl, {
      headers: { 'User-Agent': f.ua, Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.9' },
    });
    if (BLOCKED.has(page.status)) throw new GarminError(`sign-in page HTTP ${page.status}`, 'blocked');
    // Cloudflare treats a fast GET → POST as a bot
    const [lo, hi] = f.delayMs;
    await this.sleep(lo + this.random() * (hi - lo));
    const res = await this.ssoRequest(jar, `${SSO}/${f.path}/api/login?${qs({ ...params, locale: 'en-US' })}`, {
      method: 'POST',
      headers: this.postHeaders(name, signinUrl),
      body: JSON.stringify({ username: email, password, rememberMe: true, captchaToken: '' }),
    });
    return this.handleSsoResponse(name, jar, res, 'sign-in');
  }

  /** Finishes the sign-in with the MFA code (in the same SSO session). */
  async verifyMfa(state: MfaState, code: string): Promise<GarminTokens> {
    const f = FLOWS[state.flow];
    const jar = CookieJar.from(state.cookies);
    const signinUrl = `${SSO}${f.signin}?${qs({ clientId: f.clientId, service: f.service })}`;
    const res = await this.ssoRequest(jar, `${SSO}/${f.path}/api/mfa/verifyCode?${qs({ clientId: f.clientId, locale: 'en-US', service: f.service })}`, {
      method: 'POST',
      headers: this.postHeaders(state.flow, signinUrl),
      body: JSON.stringify({ mfaMethod: state.method, mfaVerificationCode: code.trim(), rememberMyBrowser: true, reconsentList: [], mfaSetup: false }),
    });
    const r = await this.handleSsoResponse(state.flow, jar, res, 'code check');
    if (r.status !== 'ok') throw new GarminError('Garmin asks for a code again – start the sign-in over.', 'mfa', 400);
    return r.tokens;
  }

  private postHeaders(name: FlowName, referer: string): Record<string, string> {
    return {
      'User-Agent': FLOWS[name].ua,
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'en-US,en;q=0.9',
      'Content-Type': 'application/json',
      Origin: SSO,
      Referer: referer,
    };
  }

  private async handleSsoResponse(name: FlowName, jar: CookieJar, res: Response, what: string): Promise<LoginResult> {
    if (BLOCKED.has(res.status)) throw new GarminError(`${what} HTTP ${res.status}`, 'blocked');
    let body: { responseStatus?: { type?: string }; serviceTicketId?: string; customerMfaInfo?: { mfaLastMethodUsed?: string }; error?: { 'status-code'?: string } };
    try {
      body = (await res.json()) as typeof body;
    } catch {
      // HTML instead of JSON = Cloudflare challenge
      throw new GarminError(`${what}: HTTP ${res.status}, response is not JSON`, 'blocked');
    }
    const type = body.responseStatus?.type;
    if (type === 'SUCCESSFUL' && body.serviceTicketId) {
      return { status: 'ok', tokens: await this.exchangeTicket(body.serviceTicketId, FLOWS[name].service) };
    }
    if (type === 'MFA_REQUIRED') {
      return { status: 'mfa', state: { flow: name, method: body.customerMfaInfo?.mfaLastMethodUsed ?? 'email', cookies: jar.toJSON() } };
    }
    if (type === 'INVALID_USERNAME_PASSWORD') throw new GarminError('Wrong e-mail or password.', 'credentials', 401);
    if (type === 'INVALID_MFA_CODE' || type === 'MFA_CODE_INVALID') throw new GarminError('Wrong or expired code.', 'mfa', 400);
    if (body.error?.['status-code'] === '429' || type === 'CAPTCHA_REQUIRED') throw new GarminError(`${what}: ${type ?? '429'}`, 'blocked');
    throw new GarminError(`${what}: HTTP ${res.status}, ${type ?? 'unknown response'}`, 'network');
  }

  /** SSO request with cookies; redirects are followed by hand so the cookies are not lost. */
  private async ssoRequest(jar: CookieJar, url: string, init: RequestInit): Promise<Response> {
    let target = url;
    for (let hop = 0; hop < 5; hop++) {
      const headers = { ...(init.headers as Record<string, string>) };
      const cookie = jar.header();
      if (cookie) headers.Cookie = cookie;
      const res = await this.call(target, { ...init, headers, redirect: 'manual' });
      jar.store(res);
      const loc = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && loc) {
        const next = new URL(loc, target);
        if (!next.hostname.endsWith('garmin.com')) return res;
        target = next.toString();
        init = { method: 'GET', headers: init.headers };
        continue;
      }
      return res;
    }
    throw new GarminError('Too many redirects during sign-in', 'network');
  }

  private async call(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchFn(url, { ...init, signal: AbortSignal.timeout(30_000) });
    } catch (err) {
      throw new GarminError(`Garmin is not responding (${(err as Error).message})`, 'network', 504);
    }
  }

  // ── DI tokens ──────────────────────────────────────────────────────────────
  private diPost(clientId: string, form: Record<string, string>, accept: string): Promise<Response> {
    return this.call(DI_TOKEN_URL, {
      method: 'POST',
      headers: nativeHeaders({
        Authorization: `Basic ${Buffer.from(`${clientId}:`).toString('base64')}`,
        Accept: accept,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Cache-Control': 'no-cache',
      }),
      body: new URLSearchParams(form).toString(),
    });
  }

  /** Service ticket → DI tokens (tries the known app client_ids). */
  async exchangeTicket(ticket: string, serviceUrl: string): Promise<GarminTokens> {
    for (const clientId of DI_CLIENT_IDS) {
      const res = await this.diPost(clientId, { client_id: clientId, service_ticket: ticket, grant_type: DI_GRANT_TYPE, service_url: serviceUrl }, 'application/json,text/html;q=0.9,*/*;q=0.8');
      if (res.status === 429) throw new GarminError('Ticket exchange for tokens: HTTP 429', 'blocked');
      if (!res.ok) continue;
      const data = (await res.json().catch(() => null)) as { access_token?: string; refresh_token?: string } | null;
      if (!data?.access_token) continue;
      const fromJwt = jwtPayload(data.access_token)?.client_id;
      const tokens: GarminTokens = { accessToken: data.access_token, refreshToken: data.refresh_token ?? null, clientId: typeof fromJwt === 'string' ? fromJwt : clientId };
      this.setTokens(tokens);
      return tokens;
    }
    throw new GarminError('Garmin issued no tokens for any known app (DI exchange).', 'network');
  }

  /** Access token refresh. 400/401 = the refresh token is no longer valid → sign in again. */
  async refresh(): Promise<GarminTokens> {
    const t = this.tokens;
    if (!t?.refreshToken) throw new GarminError('Refresh token missing – sign in again.', 'reauth', 401);
    const res = await this.diPost(t.clientId, { grant_type: 'refresh_token', client_id: t.clientId, refresh_token: t.refreshToken }, 'application/json');
    if (res.status === 400 || res.status === 401) throw new GarminError('Garmin refused to refresh the sign-in – sign in again.', 'reauth', 401);
    if (!res.ok) throw new GarminError(`Obnova tokenu: HTTP ${res.status}`, res.status === 429 ? 'blocked' : 'network');
    const data = (await res.json()) as { access_token: string; refresh_token?: string };
    const fromJwt = jwtPayload(data.access_token)?.client_id;
    const next: GarminTokens = { accessToken: data.access_token, refreshToken: data.refresh_token ?? t.refreshToken, clientId: typeof fromJwt === 'string' ? fromJwt : t.clientId };
    this.setTokens(next);
    return next;
  }

  private setTokens(t: GarminTokens): void {
    this.tokens = t;
    this.onTokens(t);
  }

  /** The token expires within 15 min (or `exp` cannot be read). */
  expiresSoon(): boolean {
    if (!this.tokens) return false;
    const exp = tokenExpiry(this.tokens.accessToken);
    return exp !== null && this.now().getTime() > exp - 15 * 60_000;
  }

  // ── API ────────────────────────────────────────────────────────────────────
  async api<T>(path: string, params: Record<string, string> = {}): Promise<T> {
    if (!this.tokens) throw new GarminError('Garmin is not connected.', 'reauth', 401);
    if (this.expiresSoon()) await this.refresh();
    const url = `${CONNECTAPI}${path}${Object.keys(params).length ? `?${qs(params)}` : ''}`;
    const get = () => this.call(url, { headers: nativeHeaders({ Authorization: `Bearer ${this.tokens!.accessToken}`, Accept: 'application/json' }) });
    let res = await get();
    if (res.status === 401) {
      await this.refresh();
      res = await get();
    }
    if (res.status === 401) throw new GarminError('Garmin did not accept the sign-in – sign in again.', 'reauth', 401);
    if (res.status === 429) throw new GarminError(`Garmin API: too many requests (${path})`, 'blocked');
    if (!res.ok) throw new GarminError(`Garmin API ${path}: HTTP ${res.status}`, 'api');
    if (res.status === 204) return {} as T;
    return (await res.json()) as T;
  }

  // ── Garmin Jr. (vivokid) ───────────────────────────────────────────────────
  /**
   * Token for the vivokid API: exchange of the parent DI token (OAuth token exchange, client
   * `VIVOFIT_JR_ANDROID`, no Basic auth – like `garmin_jr`). When the exchange fails, vivokid
   * also accepts the DI token itself (the same fallback as in `garmin_jr`).
   */
  private async jrToken(): Promise<string> {
    const now = this.now().getTime();
    if (this.jr && now + 5 * 60_000 < this.jr.expires) return this.jr.token;
    if (!this.tokens) throw new GarminError('Garmin is not connected.', 'reauth', 401);
    if (this.expiresSoon()) await this.refresh();
    const res = await this.call(DI_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        subject_token: this.tokens.accessToken,
        subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
        client_id: JR_CLIENT_ID,
      }).toString(),
    });
    if (res.ok) {
      const data = (await res.json().catch(() => null)) as { access_token?: string; expires_in?: number } | null;
      if (data?.access_token) {
        this.jr = { token: data.access_token, expires: now + (data.expires_in ?? 21_600) * 1000 };
        return this.jr.token;
      }
    }
    return this.tokens.accessToken;
  }

  private async jrGet<T>(path: string): Promise<T> {
    const get = async () => this.call(`${VIVOKID}${path}`, { headers: { Authorization: `Bearer ${await this.jrToken()}`, 'User-Agent': JR_UA, Accept: 'application/json' } });
    let res = await get();
    if (res.status === 401) {
      // the Jr. token may have expired earlier – a new one from a fresh DI token
      this.jr = null;
      await this.refresh();
      res = await get();
    }
    if (res.status === 401) throw new GarminError('Garmin Jr. did not accept the sign-in – sign in again.', 'reauth', 401);
    if (res.status === 429) throw new GarminError(`Garmin Jr.: too many requests (${path.split('/').slice(0, 3).join('/')})`, 'blocked');
    if (!res.ok) throw new GarminError(`Garmin Jr. ${path.split('/').slice(0, 3).join('/')}: HTTP ${res.status}`, 'api');
    return (await res.json()) as T;
  }

  /**
   * Kids diagnostics step by step: token exchange, family (only when vivokid is not paused after a
   * block), steps of each kid via Garmin Connect, leaderboard. HTTP status and what came back, no tokens.
   * Throws nothing; also returns the family (to store connectId) and whether Cloudflare blocked.
   */
  async jrDiagnose(
    date: string,
    opts: { vivokid: boolean; blockedText: string; cachedKids: JrKid[] },
  ): Promise<{ steps: { step: string; ok: boolean; detail: string }[]; family: { familyId: number | null; kids: JrKid[] } | null; blocked: boolean }> {
    const out: { step: string; ok: boolean; detail: string }[] = [];
    const result = { steps: out, family: null as { familyId: number | null; kids: JrKid[] } | null, blocked: false };
    const cut = (t: string) => (t.length > 160 ? `${t.slice(0, 160)}…` : t);
    const blockedHtml = (status: number, text: string) => status === 429 || /Just a moment/i.test(text);
    try {
      this.jr = null;
      await this.jrToken();
      // jrToken() sets this.jr only on a successful exchange (TS does not see it after `= null`)
      const jr = this.jr as { token: string; expires: number } | null;
      out.push({ step: 'token exchange for Garmin Jr.', ok: !!jr, detail: jr ? `valid for ${Math.round((jr.expires - this.now().getTime()) / 60_000)} min` : 'failed – trying the parent token' });
    } catch (err) {
      out.push({ step: 'token exchange for Garmin Jr.', ok: false, detail: (err as Error).message });
      return result;
    }
    const get = async (path: string) => {
      const res = await this.call(`${VIVOKID}${path}`, { headers: { Authorization: `Bearer ${this.jr?.token ?? this.tokens!.accessToken}`, 'User-Agent': JR_UA, Accept: 'application/json' } });
      const text = await res.text();
      let json: unknown = null;
      try {
        json = JSON.parse(text);
      } catch {
        /* not JSON */
      }
      return { status: res.status, text, json };
    };
    let kids = opts.cachedKids;
    let familyId: number | null = null;
    if (!opts.vivokid) {
      out.push({ step: 'family (Garmin Jr.)', ok: false, detail: `${opts.blockedText}; stored kids: ${kids.map((k) => `${k.name}${k.connectId ? '' : ' (no connectId)'}`).join(', ') || 'none'}` });
    } else {
      const fam = await get('/v3/family/info');
      const fj = fam.json as { families?: JrFamily[]; family?: JrFamily } | null;
      const f = fj?.families?.[0] ?? fj?.family ?? null;
      if (fam.status === 200 && f) {
        kids = (f.kids ?? []).map(jrKid);
        familyId = f.familyId ?? null;
        result.family = { familyId, kids };
        out.push({ step: 'family (Garmin Jr.)', ok: true, detail: `family ${familyId ?? '?'}, kids: ${kids.map((k) => `${k.name} (connectId ${k.connectId ?? '–'})`).join(', ') || 'none'}` });
      } else {
        result.blocked = blockedHtml(fam.status, fam.text);
        out.push({
          step: 'family (Garmin Jr.)',
          ok: false,
          detail: result.blocked ? `HTTP ${fam.status}: Cloudflare block ("Just a moment…"); the server will not call Garmin Jr. for a while` : fam.status === 200 ? `no family, keys: ${Object.keys(fj ?? {}).join(', ')}` : `HTTP ${fam.status}: ${cut(fam.text)}`,
        });
      }
    }
    for (const k of kids.slice(0, 6)) {
      if (!k.connectId) {
        out.push({ step: `${k.name} via Garmin Connect`, ok: false, detail: 'connectId missing (loaded from the Garmin Jr. family)' });
        continue;
      }
      try {
        const d = await this.kidDaily(k.connectId, date);
        out.push({ step: `${k.name} via Garmin Connect`, ok: d.steps !== null, detail: `steps ${d.steps ?? '–'}, goal ${d.goal ?? '–'} (account ${d.displayName})` });
        if (d.steps === null) out.push({ step: `${k.name}: where else in Garmin Connect`, ok: false, detail: await this.kidProbe(k.connectId, date) });
      } catch (err) {
        out.push({ step: `${k.name} via Garmin Connect`, ok: false, detail: (err as Error).message });
      }
    }
    // leaderboard only when the family just worked (otherwise the block would get longer)
    if (familyId) {
      const lb = await get(`/v2/leaderboard/daily/${familyId}/${date}`);
      const rows = (lb.json as { kidStepsData?: Record<string, unknown>[] } | null)?.kidStepsData;
      if (lb.status !== 200 && blockedHtml(lb.status, lb.text)) result.blocked = true;
      out.push({
        step: `Garmin Jr. leaderboard ${date}`,
        ok: lb.status === 200 && Array.isArray(rows),
        detail:
          lb.status === 200
            ? Array.isArray(rows)
              ? rows.map((r) => `${r.id}: ${r.steps ?? '–'} steps${syncText(r.lastSyncDate)}`).join(', ') + (rows[0] ? ` · fields: ${Object.keys(rows[0]).join(', ')}` : '') || 'empty'
              : 'no kidStepsData'
            : blockedHtml(lb.status, lb.text)
              ? `HTTP ${lb.status}: Cloudflare block`
              : `HTTP ${lb.status}: ${cut(lb.text)}`,
      });
      // daily summary of each kid (goal, other step counts, last watch sync)
      if (!result.blocked) {
        for (const k of kids.slice(0, 6)) {
          const sm = await get(`/v2/activity/summary/kid/${encodeURIComponent(k.id)}/${date}`);
          if (sm.status !== 200) {
            if (blockedHtml(sm.status, sm.text)) result.blocked = true;
            out.push({ step: `Garmin Jr. summary ${k.name}`, ok: false, detail: blockedHtml(sm.status, sm.text) ? `HTTP ${sm.status}: Cloudflare block` : `HTTP ${sm.status}: ${cut(sm.text)}` });
            if (result.blocked) break;
            continue;
          }
          const sj = (sm.json ?? {}) as Record<string, unknown>;
          const nums = Object.entries(sj)
            .filter(([key, v]) => typeof v === 'number' && /step|minute|goal/i.test(key))
            .map(([key, v]) => `${key} ${v}`)
            .join(', ');
          out.push({ step: `Garmin Jr. summary ${k.name}`, ok: true, detail: `${nums || 'no numbers'}${syncText(sj.lastSyncDate)}` });
        }
      }
    }
    return result;
  }

  /** Family in Garmin Jr. (kids with ids). No family = empty array. */
  async family(): Promise<{ familyId: number | null; kids: JrKid[] }> {
    const d = await this.jrGet<{ families?: JrFamily[]; family?: JrFamily }>('/v3/family/info');
    const f = d.families?.[0] ?? d.family ?? null;
    return { familyId: f?.familyId ?? null, kids: (f?.kids ?? []).map(jrKid) };
  }

  /**
   * Kid's token (their Garmin Connect account): exchange of the Garmin Jr. token via `gc_kid`. With it
   * the kid's daily summary goes via connectapi – Cloudflare blocks vivokid `/v2/…` for the server (429).
   */
  async kidToken(connectId: string): Promise<string> {
    const jr = await this.jrToken();
    const res = await this.call(DI_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ grant_type: KID_GRANT, access_token: jr, gc_kid_id: connectId, client_id: JR_CLIENT_ID }).toString(),
    });
    const d = (await res.json().catch(() => null)) as { access_token?: string; error?: string } | null;
    if (!res.ok || !d?.access_token) throw new GarminError(`kid token: HTTP ${res.status}${d?.error ? ` (${d.error})` : ''}`, res.status === 429 ? 'blocked' : 'api');
    return d.access_token;
  }

  /** Today's steps and goal of a kid via connectapi (with the kid's token). */
  async kidDaily(connectId: string, date: string): Promise<{ steps: number | null; goal: number | null; displayName: string }> {
    const token = await this.kidToken(connectId);
    const get = async (path: string, what: string) => {
      const res = await this.call(`${CONNECTAPI}${path}`, { headers: nativeHeaders({ Authorization: `Bearer ${token}`, Accept: 'application/json' }) });
      if (!res.ok) throw new GarminError(`${what}: HTTP ${res.status}`, res.status === 429 ? 'blocked' : 'api');
      return (await res.json()) as Record<string, unknown>;
    };
    const profile = await get('/userprofile-service/socialProfile', 'kid profile');
    const displayName = String(profile.displayName ?? '');
    if (!displayName) throw new GarminError('kid profile without displayName', 'api');
    const sum = await get(`/usersummary-service/usersummary/daily/${encodeURIComponent(displayName)}?calendarDate=${date}`, 'kid summary');
    const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null);
    return { steps: n(sum.totalSteps), goal: n(sum.dailyStepGoal), displayName };
  }

  /**
   * Diagnostics: where in Garmin Connect the kid's steps are (daily summary, step stats, day chart,
   * account devices). Garmin Jr. watches sync via the parent's phone – only this shows whether the
   * steps also reach Garmin Connect.
   */
  async kidProbe(connectId: string, date: string): Promise<string> {
    const token = await this.kidToken(connectId);
    const get = async (path: string) => {
      const res = await this.call(`${CONNECTAPI}${path}`, { headers: nativeHeaders({ Authorization: `Bearer ${token}`, Accept: 'application/json' }) });
      const json = res.ok ? ((await res.json().catch(() => null)) as unknown) : null;
      return { status: res.status, json };
    };
    const parts: string[] = [];
    const prof = await get('/userprofile-service/socialProfile');
    const displayName = String((prof.json as { displayName?: string } | null)?.displayName ?? '');
    if (!displayName) return `profil HTTP ${prof.status}, bez displayName`;
    const sum = await get(`/usersummary-service/usersummary/daily/${encodeURIComponent(displayName)}?calendarDate=${date}`);
    const sj = (sum.json ?? {}) as Record<string, unknown>;
    const filled = Object.entries(sj).filter(([, v]) => v !== null && v !== undefined && v !== 0 && v !== '').length;
    parts.push(`summary HTTP ${sum.status}: steps ${sj.totalSteps ?? '–'}, goal ${sj.dailyStepGoal ?? '–'} (${filled}/${Object.keys(sj).length} fields filled)`);
    const st = await get(`/usersummary-service/stats/steps/daily/${date}/${date}`);
    const row = Array.isArray(st.json) ? (st.json[0] as Record<string, unknown> | undefined) : undefined;
    parts.push(`stats HTTP ${st.status}: ${row ? `steps ${row.totalSteps ?? '–'}, goal ${row.stepGoal ?? '–'}` : 'empty'}`);
    const ch = await get(`/wellness-service/wellness/dailySummaryChart/${encodeURIComponent(displayName)}?date=${date}`);
    const pts = Array.isArray(ch.json) ? (ch.json as { steps?: number }[]) : [];
    parts.push(`day chart HTTP ${ch.status}: ${pts.length ? `${pts.reduce((a, p) => a + (p.steps ?? 0), 0)} steps in ${pts.length} intervals` : 'empty'}`);
    const dev = await get('/device-service/deviceregistration/devices');
    parts.push(`devices HTTP ${dev.status}: ${Array.isArray(dev.json) ? (dev.json as { productDisplayName?: string; displayName?: string }[]).map((d) => d.productDisplayName ?? d.displayName ?? '?').join(', ') || 'none' : '–'}`);
    return parts.join(' · ');
  }

  /** Daily family leaderboard: steps of all kids at once (`YYYY-MM-DD`). */
  async leaderboard(familyId: number, date: string) {
    const d = await this.jrGet<{ kidStepsData?: { id: number | string; steps?: number | null; displayName?: string }[] }>(`/v2/leaderboard/daily/${familyId}/${date}`);
    return d.kidStepsData ?? [];
  }


  profile() {
    return this.api<{ displayName: string; fullName?: string; userName?: string }>('/userprofile-service/socialProfile');
  }

  /** Daily summary (steps, goal) for `YYYY-MM-DD`. */
  dailySummary(displayName: string, date: string) {
    return this.api<{ totalSteps?: number | null; dailyStepGoal?: number | null; calendarDate?: string }>(`/usersummary-service/usersummary/daily/${encodeURIComponent(displayName)}`, { calendarDate: date });
  }

  activities(limit = 10) {
    return this.api<GarminActivityRaw[]>('/activitylist-service/activities/search/activities', { start: '0', limit: String(limit) });
  }
}

interface JrFamily {
  familyId?: number;
  name?: string;
  kids?: { id: number | string; name?: string | null; connectId?: number | string | null; account?: { connectId?: number | string | null } | null }[];
}

export interface JrKid {
  /** kid id in Garmin Jr. */
  id: string;
  name: string;
  /** id of their Garmin Connect account (for the kid token); null = unknown */
  connectId: string | null;
}

function jrKid(k: NonNullable<JrFamily['kids']>[number]): JrKid {
  const c = k.connectId ?? k.account?.connectId ?? null;
  return { id: String(k.id), name: (k.name ?? '').trim() || 'Kid', connectId: c === null || c === undefined ? null : String(c) };
}


export interface GarminActivityRaw {
  activityId: number;
  activityName?: string | null;
  activityType?: { typeKey?: string } | null;
  startTimeLocal?: string | null;
  startTimeGMT?: string | null;
  distance?: number | null;
  duration?: number | null;
  calories?: number | null;
  averageHR?: number | null;
  steps?: number | null;
  elevationGain?: number | null;
}

/** " (watch synced 17/11, 07:42)" from ms/ISO; empty when missing */
function syncText(v: unknown): string {
  const ms = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const t = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' }).format(ms);
  return ` (watch synced ${t})`;
}
