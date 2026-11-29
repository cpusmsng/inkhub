import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { App } from './app.js';
import { buildTestApp } from './test/auth.js';
import { loadConfig } from './config.js';
import { openDb } from './db/index.js';
import { schema } from './db/index.js';
import { CookieJar, GarminClient, parseTokenImport, tokenExpiry } from './services/connectors/garmin-client.js';
import { garminVars } from './services/vars.js';

/**
 * Garmin Connect connector against a fake Garmin: mobile SSO with cookies, MFA, ticket exchange
 * for DI tokens, refresh (the refresh token changes), steps to the Steps widget and activities to bindings.
 */

const ORIGIN = 'https://inkhub.example.com';
const ADMIN = 'session=admin-session';
const KEY = 'cd'.repeat(32);
const EXT = 'dev-ext-token';

let clock = new Date('2026-11-11T09:00:00Z');

/** JWT with `exp` and `client_id` (Garmin checks the signature itself, the client does not read it) */
const jwt = (expSec: number, n: number) =>
  `${Buffer.from('{"alg":"RS256"}').toString('base64url')}.${Buffer.from(JSON.stringify({ exp: expSec, client_id: 'GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2', n })).toString('base64url')}.sig`;

interface Fake {
  mfa: boolean;
  blockSso: boolean;
  tokenN: number;
  refreshes: number;
  validRefresh: string;
  validAccess: Set<string>;
  steps: number;
  calls: string[];
  loginBodies: unknown[];
  /** Garmin Jr.: the leaderboard returns 429 (n times), kids without a family */
  boardBlocked: number;
  noFamily: boolean;
  /** vivokid answers 503 */
  jrDown?: boolean;
  /** Cloudflare blocks vivokid `/v2/…` (429 "Just a moment…"), `/v3/family/info` gets through */
  v2Blocked?: boolean;
  /** Cloudflare blocks the whole vivokid (the family too) */
  jrBlockedAll?: boolean;
  /** connectapi with the kid token unavailable */
  kidDown?: boolean;
  /** the kid's summary in Garmin Connect is empty (Garmin Jr. watches do not put steps there) */
  kidNull?: boolean;
  /** kid tokens (gc_kid) → connectId */
  kidTokens?: Map<string, string>;
  jrTokens: Set<string>;
}
let g: Fake;

const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const headers = new Headers(init?.headers);
  const method = init?.method ?? 'GET';
  g.calls.push(`${method} ${url.host}${url.pathname}`);
  const issue = () => {
    g.tokenN++;
    const access = jwt(Math.floor(clock.getTime() / 1000) + 25 * 3600, g.tokenN);
    g.validAccess.add(access);
    g.validRefresh = `refresh-${g.tokenN}`;
    return Response.json({ access_token: access, refresh_token: g.validRefresh, expires_in: 89604 });
  };
  if (url.host === 'sso.garmin.com') {
    if (g.blockSso) return new Response('<html>Just a moment…</html>', { status: 429 });
    if (method === 'GET' && url.pathname === '/mobile/sso/en_US/sign-in') {
      return new Response('<html></html>', { status: 200, headers: [['set-cookie', 'SESSION=s1; Path=/; HttpOnly'], ['set-cookie', '__cf_bm=cf; Path=/']] });
    }
    // without cookies from the page Garmin answers 429
    if (!(headers.get('cookie') ?? '').includes('SESSION=s1')) return new Response('', { status: 429 });
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (url.pathname === '/mobile/api/login') {
      g.loginBodies.push(body);
      if (body.password !== 'correct-password') return Response.json({ responseStatus: { type: 'INVALID_USERNAME_PASSWORD' } });
      if (g.mfa) return Response.json({ responseStatus: { type: 'MFA_REQUIRED' }, customerMfaInfo: { mfaLastMethodUsed: 'email' } });
      return Response.json({ responseStatus: { type: 'SUCCESSFUL' }, serviceTicketId: 'ST-123' });
    }
    if (url.pathname === '/mobile/api/mfa/verifyCode') {
      if (body.mfaVerificationCode !== '123456') return Response.json({ responseStatus: { type: 'INVALID_MFA_CODE' } });
      return Response.json({ responseStatus: { type: 'SUCCESSFUL' }, serviceTicketId: 'ST-456' });
    }
  }
  if (url.host === 'diauth.garmin.com') {
    const form = new URLSearchParams(String(init?.body));
    // kid token from the Garmin Jr. token (gc_kid)
    if (form.get('grant_type') === 'https://connectapi.garmin.com/di-oauth2-service/oauth/grant/gc_kid') {
      if (form.get('client_id') !== 'VIVOFIT_JR_ANDROID' || !g.jrTokens.has(form.get('access_token') ?? '')) return Response.json({ error: 'invalid_grant' }, { status: 400 });
      const kid = form.get('gc_kid_id') ?? '';
      const t = `kid-${kid}-${(g.kidTokens ??= new Map()).size + 1}`;
      g.kidTokens.set(t, kid);
      g.validAccess.add(t);
      return Response.json({ access_token: t, expires_in: 21600 });
    }
    // Garmin Jr.: parent token exchange (no Basic auth)
    if (form.get('grant_type') === 'urn:ietf:params:oauth:grant-type:token-exchange') {
      if (form.get('client_id') !== 'VIVOFIT_JR_ANDROID' || !g.validAccess.has(form.get('subject_token') ?? '')) return new Response('', { status: 401 });
      const jr = `jr-${g.jrTokens.size + 1}`;
      g.jrTokens.add(jr);
      return Response.json({ access_token: jr, expires_in: 21600 });
    }
    if (!headers.get('authorization')?.startsWith('Basic ')) return new Response('', { status: 401 });
    if (form.get('grant_type')?.endsWith('service_ticket')) {
      if (form.get('client_id') !== 'GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2' || !form.get('service_ticket')?.startsWith('ST-')) return new Response('', { status: 400 });
      return issue();
    }
    if (form.get('grant_type') === 'refresh_token') {
      g.refreshes++;
      if (form.get('refresh_token') !== g.validRefresh) return Response.json({ error: 'invalid_grant' }, { status: 400 });
      return issue();
    }
  }
  if (url.host === 'vivokidapi.garmin.com') {
    if (g.jrBlockedAll) return new Response('<!DOCTYPE html><title>Just a moment...</title>', { status: 429 });
    if (g.jrDown) return new Response('', { status: 503 });
    const token = headers.get('authorization')?.replace('Bearer ', '') ?? '';
    if (!g.jrTokens.has(token)) return new Response('', { status: 401 });
    if (headers.get('user-agent') !== 'GarminJr/2.0.0 (Android)') return new Response('', { status: 403 });
    const p = url.pathname.replace('/GCSVivokidServlet', '');
    if (p === '/v3/family/info') {
      return Response.json(g.noFamily ? { families: [] } : { families: [{ familyId: 77, kids: [{ id: 501, name: 'Anna', connectId: 9001 }, { id: 502, name: 'Cyril', account: { connectId: 9002 } }] }] });
    }
    if (g.v2Blocked && p.startsWith('/v2/')) return new Response('<!DOCTYPE html><title>Just a moment...</title>', { status: 429 });
    if (p === '/v2/leaderboard/daily/77/2026-11-11') {
      if (g.boardBlocked > 0) {
        g.boardBlocked--;
        return new Response('<html>Just a moment…</html>', { status: 429 });
      }
      return Response.json({ kidStepsData: [{ id: 501, steps: 4100, lastSyncDate: Date.parse('2026-11-11T07:42:00Z') }, { id: 502, steps: 9300 }] });
    }
    if (p === '/v2/activity/summary/kid/501/2026-11-11') return Response.json({ stepsGoal: 8000, totalSteps: 4000 });
    if (p === '/v2/activity/summary/kid/502/2026-11-11') return Response.json({ stepsGoal: 9000, totalSteps: 9200 });
  }
  if (url.host === 'connectapi.garmin.com') {
    const token = headers.get('authorization')?.replace('Bearer ', '') ?? '';
    if (!g.validAccess.has(token)) return new Response('', { status: 401 });
    if (headers.get('x-garmin-client-platform') !== 'Android') return new Response('', { status: 403 });
    const kid = g.kidTokens?.get(token);
    if (kid) {
      if (g.kidDown) return new Response('', { status: 503 });
      // kid's account: own profile and daily summary
      if (url.pathname === '/userprofile-service/socialProfile') return Response.json({ displayName: `child-${kid}` });
      if (url.pathname === `/usersummary-service/usersummary/daily/child-${kid}`) {
        if (g.kidNull) return Response.json({ totalSteps: null, dailyStepGoal: null, calendarDate: '2026-11-11' });
        return Response.json(kid === '9001' ? { totalSteps: 4050, dailyStepGoal: 8000 } : { totalSteps: 9250, dailyStepGoal: 9000 });
      }
      if (url.pathname.startsWith('/usersummary-service/stats/steps/daily/')) return Response.json([]);
      if (url.pathname.startsWith('/wellness-service/wellness/dailySummaryChart/')) return Response.json([]);
      if (url.pathname === '/device-service/deviceregistration/devices') return Response.json([{ productDisplayName: 'Bounce' }]);
      return new Response('', { status: 403 });
    }
    if (url.pathname === '/userprofile-service/socialProfile') return Response.json({ displayName: 'tester-123', fullName: 'Alex Tester' });
    if (url.pathname === '/usersummary-service/usersummary/daily/tester-123') return Response.json({ totalSteps: g.steps, dailyStepGoal: 9000, calendarDate: url.searchParams.get('calendarDate') });
    if (url.pathname === '/activitylist-service/activities/search/activities') {
      return Response.json([
        { activityId: 2, activityName: 'Evening run', activityType: { typeKey: 'running' }, startTimeGMT: '2026-11-10 16:05:00', distance: 8450, duration: 2730, calories: 610, averageHR: 151, steps: 7900 },
        { activityId: 1, activityName: 'Sunday ride', activityType: { typeKey: 'road_biking' }, startTimeGMT: '2026-11-08 08:00:00', distance: 42100, duration: 5400.5, calories: 900, averageHR: 132 },
      ]);
    }
  }
  return new Response('not found', { status: 404 });
}) as typeof fetch;

const noSleep = async () => {};

describe('GarminClient', () => {
  beforeEach(() => {
    g = { mfa: false, blockSso: false, tokenN: 0, refreshes: 0, validRefresh: '', validAccess: new Set(), steps: 5000, calls: [], loginBodies: [], boardBlocked: 0, noFamily: false, jrTokens: new Set() };
  });

  it('cookie jar: Set-Cookie from the page goes into the next request', () => {
    const jar = new CookieJar();
    jar.store(new Response('', { headers: [['set-cookie', 'A=1; Path=/'], ['set-cookie', 'B=x=y; HttpOnly']] }));
    expect(jar.header()).toBe('A=1; B=x=y');
    expect(CookieJar.from(jar.toJSON()).header()).toBe('A=1; B=x=y');
  });

  it('token import from python-garminconnect, rejects old garth tokens', () => {
    const t = parseTokenImport(JSON.stringify({ di_token: jwt(2_000_000_000, 1), di_refresh_token: 'r1', di_client_id: 'X' }));
    expect(t).toEqual({ accessToken: expect.any(String), refreshToken: 'r1', clientId: 'X' });
    expect(tokenExpiry(t.accessToken)).toBe(2_000_000_000_000);
    expect(() => parseTokenImport('{"oauth_token":"a","oauth_token_secret":"b"}')).toThrow(/di_token/);
    expect(() => parseTokenImport('not json')).toThrow(/JSON/);
  });

  it('blocked SSO (429) tries the portal too and returns a clear error', async () => {
    g.blockSso = true;
    const c = new GarminClient(null, { fetchFn: fakeFetch, sleep: noSleep });
    await expect(c.login('a@example.com', 'correct-password')).rejects.toMatchObject({ kind: 'blocked', message: expect.stringMatching(/Paste tokens/) });
    expect(g.calls.filter((x) => x.includes('sign-in'))).toEqual(['GET sso.garmin.com/mobile/sso/en_US/sign-in', 'GET sso.garmin.com/portal/sso/en-US/sign-in']);
  });

  it('a wrong password stops right away (no other flow)', async () => {
    const c = new GarminClient(null, { fetchFn: fakeFetch, sleep: noSleep });
    await expect(c.login('a@example.com', 'wrong')).rejects.toMatchObject({ kind: 'credentials', statusCode: 401 });
    expect(g.loginBodies).toHaveLength(1);
  });

  it('API: a token right before expiry is refreshed, the new refresh token is reported', async () => {
    const c = new GarminClient(null, { fetchFn: fakeFetch, sleep: noSleep, now: () => clock });
    const saved: string[] = [];
    c.onTokens = (t) => saved.push(t.refreshToken ?? '');
    await c.exchangeTicket('ST-1', 'https://mobile.integration.garmin.com/gcm/ios');
    expect(saved).toEqual(['refresh-1']);
    clock = new Date(clock.getTime() + 25 * 3600_000 - 10 * 60_000);
    await c.profile();
    expect(g.refreshes).toBe(1);
    expect(saved).toEqual(['refresh-1', 'refresh-2']);
    clock = new Date('2026-11-11T09:00:00Z');
  });
});

describe('Garmin connector (server API)', () => {
  let app: FastifyInstance;
  let built: App;
  const web = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) => app.inject({ method, url, headers: { cookie: ADMIN, origin: ORIGIN }, payload: payload as never });

  beforeEach(async () => {
    clock = new Date('2026-11-11T09:00:00Z');
    g = { mfa: false, blockSso: false, tokenN: 0, refreshes: 0, validRefresh: '', validAccess: new Set(), steps: 5000, calls: [], loginBodies: [], boardBlocked: 0, noFamily: false, jrTokens: new Set() };
    const config = loadConfig({ NODE_ENV: 'test', SERVICE_URL: ORIGIN, SECRETS_KEY: KEY, DEV_EXT_TOKEN: EXT, DATA_DIR: mkdtempSync(join(tmpdir(), 'inkhub-garmin-')) });
    built = await buildTestApp({ config, db: openDb(':memory:'), fetchFn: fakeFetch, now: () => clock, logger: false, sleep: noSleep });
    app = built.app;
  });
  afterEach(async () => app.close());

  it('catalog: Garmin not connected, existing integrations with their own status; admin only', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/connectors' })).statusCode).toBe(401);
    const r = (await web('GET', '/api/connectors')).json() as { connectors: { id: string; status: string; connectable: boolean }[] };
    expect(r.connectors.map((c) => c.id)).toEqual(['garmin', 'google-calendar', 'weather', 'savings', 'hermes', 'custom']);
    expect(r.connectors[0]).toMatchObject({ id: 'garmin', status: 'disconnected', connectable: true });
    expect(r.connectors.find((c) => c.id === 'weather')).toMatchObject({ status: 'info', connectable: false });
  });

  it('sign-in with MFA: a wrong code can be retried, the password is not stored, tokens are encrypted', async () => {
    g.mfa = true;
    const r1 = (await web('POST', '/api/connectors/garmin/login', { email: 'tester@example.com', password: 'correct-password' })).json();
    expect(r1).toMatchObject({ status: 'mfa', method: 'email', loginId: expect.stringMatching(/^[0-9a-f]{32}$/) });
    const bad = await web('POST', '/api/connectors/garmin/mfa', { loginId: r1.loginId, code: '000000' });
    expect(bad.statusCode).toBe(400);
    const ok = (await web('POST', '/api/connectors/garmin/mfa', { loginId: r1.loginId, code: '123456' })).json();
    expect(ok.connector).toMatchObject({ status: 'ok', account: 'Alex Tester', personName: 'Alex', data: { steps: 5000, goal: 9000, date: '2026-11-11' } });
    // the MFA session is dropped after success
    expect((await web('POST', '/api/connectors/garmin/mfa', { loginId: r1.loginId, code: '123456' })).statusCode).toBe(410);

    const secrets = built.calendar.secrets;
    const dump = JSON.stringify(openDbRows(built));
    expect(dump).not.toContain('correct-password');
    expect(dump).not.toContain('refresh-1');
    expect(JSON.parse(secrets.get('connector:garmin:tokens')!)).toMatchObject({ refreshToken: 'refresh-1' });
    // tokens never go back to the browser
    expect(JSON.stringify(ok)).not.toContain('refresh-1');
  });

  it('steps go to the Steps widget; Hermes does not overwrite the same person, kids yes', async () => {
    g.noFamily = true;
    await web('POST', '/api/connectors/garmin/login', { email: 'tester@example.com', password: 'correct-password' });
    expect(built.display.steps().people).toEqual([expect.objectContaining({ name: 'Alex', steps: 5000, goal: 9000 })]);
    // Hermes: "ALEX" (other case) is skipped, a kid (no family in Garmin Jr.) is added
    const ext = await app.inject({ method: 'POST', url: '/api/ext/v1/steps', headers: { authorization: `Bearer ${EXT}` }, payload: { people: [{ name: 'ALEX', steps: 1, goal: 1 }, { name: 'Annie', steps: 4000, goal: 8000 }] } });
    expect(ext.json()).toMatchObject({ skipped: 1 });
    expect(built.display.steps().people.map((p) => [p.name, p.steps])).toEqual([
      ['Alex', 5000],
      ['Annie', 4000],
    ]);
    // next sync in 15 minutes
    g.steps = 6200;
    clock = new Date(clock.getTime() + 14 * 60_000);
    await built.garmin.tick();
    expect(built.display.steps().people[0]!.steps).toBe(5000);
    clock = new Date(clock.getTime() + 2 * 60_000);
    await built.garmin.tick();
    expect(built.display.steps().people[0]!.steps).toBe(6200);
    // custom name in the widget
    await web('PATCH', '/api/connectors/garmin', { personName: 'Jano' });
    await web('POST', '/api/connectors/garmin/sync');
    expect(built.display.steps().people.map((p) => p.name)).toContain('Jano');
  });

  it('kids: the list from Garmin Jr. once, steps via Garmin Connect; custom names; Hermes no longer writes them', async () => {
    const vivokid = () => g.calls.filter((c) => c.includes('vivokidapi')).length;
    const r = (await web('POST', '/api/connectors/garmin/login', { email: 'tester@example.com', password: 'correct-password' })).json();
    expect(r.connector.data.kids).toEqual([
      { id: '501', name: 'Anna', connectId: '9001', steps: 4050, goal: 8000 },
      { id: '502', name: 'Cyril', connectId: '9002', steps: 9250, goal: 9000 },
    ]);
    // from Garmin Jr. only the family, no leaderboard needed (all kids have steps)
    expect(vivokid()).toBe(1);
    expect(built.display.steps().people.map((p) => [p.name, p.steps, p.goal])).toEqual([
      ['Alex', 5000, 9000],
      ['Anna', 4050, 8000],
      ['Cyril', 9250, 9000],
    ]);
    const ext = await app.inject({ method: 'POST', url: '/api/ext/v1/steps', headers: { authorization: `Bearer ${EXT}` }, payload: { people: [{ name: 'Anna', steps: 1 }, { name: 'cyril', steps: 1 }] } });
    expect(ext.json()).toMatchObject({ stored: 0, skipped: 2 });
    // next syncs: the family from the stored list
    clock = new Date(clock.getTime() + 16 * 60_000);
    await web('POST', '/api/connectors/garmin/sync');
    expect(vivokid()).toBe(1);
    // rename: "Annie" in the widget
    await web('PATCH', '/api/connectors/garmin', { kidNames: { '501': 'Annie' } });
    await web('POST', '/api/connectors/garmin/sync');
    // the old name disappears from the widget right away (otherwise both "Anna" and "Annie" would be there until midnight)
    expect(built.display.steps().people.map((p) => p.name)).toEqual(['Alex', 'Cyril', 'Annie']);
    const v = garminVars(built.garmin.data(), clock, 'Europe/Berlin', (k) => built.garmin.kidName(k)) as { kids: unknown[] };
    expect(v.kids).toEqual([
      { name: 'Annie', steps: 4050, goal: 8000, done: false },
      { name: 'Cyril', steps: 9250, goal: 9000, done: true },
    ]);
  });

  it('Cloudflare blocks the whole Garmin Jr.: delay 1 h, 2 h…; then kids from the stored list; without steps Hermes gets through', async () => {
    const vivokid = () => g.calls.filter((c) => c.includes('vivokidapi')).length;
    g.jrBlockedAll = true;
    const r = (await web('POST', '/api/connectors/garmin/login', { email: 'tester@example.com', password: 'correct-password' })).json();
    expect(r.connector).toMatchObject({ status: 'ok', data: { steps: 5000, kids: [], kidsError: expect.stringMatching(/Cloudflare is temporarily blocking Garmin Jr\., next attempt at \d\d:\d\d/), jr: { blocks: 1 } } });
    expect(vivokid()).toBe(1);
    // kids the connector does not have are still sent by Hermes
    const ext = await app.inject({ method: 'POST', url: '/api/ext/v1/steps', headers: { authorization: `Bearer ${EXT}` }, payload: { people: [{ name: 'Anna', steps: 4500, goal: 8000 }] } });
    expect(ext.json()).toMatchObject({ stored: 1, skipped: 0 });
    // during the delay Garmin Jr. is not called
    clock = new Date(clock.getTime() + 16 * 60_000);
    await web('POST', '/api/connectors/garmin/sync');
    expect(vivokid()).toBe(1);
    // after an hour one attempt, block again → delay 2 h
    clock = new Date(clock.getTime() + 46 * 60_000);
    const r2 = (await web('POST', '/api/connectors/garmin/sync')).json();
    expect(vivokid()).toBe(2);
    expect(r2.data.jr.blocks).toBe(2);
    expect(Date.parse(r2.data.jr.blockedUntil) - clock.getTime()).toBe(2 * 3600_000);
    // block over: the family once, kids' steps via Garmin Connect
    g.jrBlockedAll = false;
    clock = new Date(clock.getTime() + 2 * 3600_000 + 60_000);
    const r3 = (await web('POST', '/api/connectors/garmin/sync')).json();
    expect(r3.data).toMatchObject({ kidsError: null, jr: { blocks: 0, blockedUntil: null }, kids: [{ name: 'Anna', steps: 4050 }, { name: 'Cyril', steps: 9250 }] });
    // block again, but the list of kids is stored: steps go without Garmin Jr.
    g.jrBlockedAll = true;
    const before = vivokid();
    clock = new Date(clock.getTime() + 16 * 60_000);
    const r4 = (await web('POST', '/api/connectors/garmin/sync')).json();
    expect(vivokid()).toBe(before);
    expect(r4.data).toMatchObject({ kidsError: null, kids: [{ steps: 4050 }, { steps: 9250 }] });
    // steps via Garmin Connect unavailable too: the last value stays the same day
    g.kidDown = true;
    clock = new Date(clock.getTime() + 16 * 60_000);
    const r4b = (await web('POST', '/api/connectors/garmin/sync')).json();
    expect(r4b.data).toMatchObject({ kidsError: null, kids: [{ steps: 4050 }, { steps: 9250 }] });
    // a new day without any value: the connector does not claim kids without steps
    clock = new Date('2026-11-12T08:00:00Z');
    const r5 = (await web('POST', '/api/connectors/garmin/sync')).json();
    expect(r5.data).toMatchObject({ kidsError: expect.stringMatching(/Kids without steps \(Anna, Cyril\)/), kids: [{ steps: null }, { steps: null }] });
    const ext2 = await app.inject({ method: 'POST', url: '/api/ext/v1/steps', headers: { authorization: `Bearer ${EXT}` }, payload: { people: [{ name: 'Anna', steps: 4600, goal: 8000 }] } });
    expect(ext2.json()).toMatchObject({ stored: 1 });
    g.kidDown = false;
    g.jrBlockedAll = false;
    // kids turned off: vivokid is not called
    await web('PATCH', '/api/connectors/garmin', { kids: false });
    const b2 = vivokid();
    await web('POST', '/api/connectors/garmin/sync');
    expect(vivokid()).toBe(b2);
  });

  it('empty summary in Garmin Connect: steps from the Garmin Jr. leaderboard at most once per 30 min, the last value in between', async () => {
    g.kidNull = true;
    const board = () => g.calls.filter((c) => c.includes('leaderboard')).length;
    const r = (await web('POST', '/api/connectors/garmin/login', { email: 'tester@example.com', password: 'correct-password' })).json();
    expect(r.connector.data).toMatchObject({ kidsError: null, kids: [{ name: 'Anna', steps: 4100 }, { name: 'Cyril', steps: 9300 }] });
    expect(board()).toBe(1);
    clock = new Date(clock.getTime() + 16 * 60_000);
    const r2 = (await web('POST', '/api/connectors/garmin/sync')).json();
    expect(board()).toBe(1);
    expect(r2.data.kids.map((k: { steps: number }) => k.steps)).toEqual([4100, 9300]);
    // Hermes does not write the kids even between leaderboard calls
    expect(built.garmin.stepNames()).toEqual(['Alex', 'Anna', 'Cyril']);
    clock = new Date(clock.getTime() + 16 * 60_000);
    await web('POST', '/api/connectors/garmin/sync');
    expect(board()).toBe(2);
    // the diagnostics show where else in Garmin Connect it looked for steps
    const d = (await web('POST', '/api/connectors/garmin/diagnose')).json() as { steps: { step: string; detail: string }[] };
    expect(d.steps.find((x) => x.step === 'Anna: where else in Garmin Connect')?.detail).toBe(
      'summary HTTP 200: steps –, goal – (1/3 fields filled) · stats HTTP 200: empty · day chart HTTP 200: empty · devices HTTP 200: Bounce',
    );
    g.kidNull = false;
  });

  it('kids diagnostics: step by step without tokens; during a block it does not call Garmin Jr. and uses the stored kids', async () => {
    await web('POST', '/api/connectors/garmin/login', { email: 'tester@example.com', password: 'correct-password' });
    const d = (await web('POST', '/api/connectors/garmin/diagnose')).json() as { steps: { step: string; ok: boolean; detail: string }[] };
    expect(d.steps.map((x) => x.ok)).toEqual([true, true, true, true, true, true, true]);
    expect(d.steps[1]!.detail).toBe('family 77, kids: Anna (connectId 9001), Cyril (connectId 9002)');
    expect(d.steps[2]).toMatchObject({ step: 'Anna via Garmin Connect', detail: 'steps 4050, goal 8000 (account child-9001)' });
    // leaderboard with the watch sync time, Garmin Jr. summaries with goal and steps
    expect(d.steps[4]!.detail).toBe('501: 4100 steps (watch synced 11/11, 08:42), 502: 9300 steps · fields: id, steps, lastSyncDate');
    expect(d.steps[5]).toMatchObject({ step: 'Garmin Jr. summary Anna', detail: 'stepsGoal 8000, totalSteps 4000' });
    expect(JSON.stringify(d)).not.toMatch(/jr-\d|refresh-|kid-\d/);
    // block: the family fails, kids' steps from the stored list get through; the server remembers the block
    g.jrBlockedAll = true;
    const e = (await web('POST', '/api/connectors/garmin/diagnose')).json() as { steps: { step: string; ok: boolean; detail: string }[] };
    expect(e.steps.map((x) => x.ok)).toEqual([true, false, true, true]);
    expect(e.steps[1]!.detail).toMatch(/Cloudflare block/);
    expect(built.garmin.data()!.jr).toMatchObject({ blocks: 1 });
    // a second diagnostics during the delay does not touch Garmin Jr. at all
    const calls = g.calls.filter((c) => c.includes('vivokidapi')).length;
    const f = (await web('POST', '/api/connectors/garmin/diagnose')).json() as { steps: { detail: string }[] };
    expect(f.steps[1]!.detail).toMatch(/does not call Garmin Jr\. until \d\d:\d\d.*stored kids: Anna, Cyril/);
    expect(g.calls.filter((c) => c.includes('vivokidapi')).length).toBe(calls);
    g.jrBlockedAll = false;
  });

  it('activities in the bindings of the "garmin" source', async () => {
    await web('POST', '/api/connectors/garmin/login', { email: 'tester@example.com', password: 'correct-password' });
    const v = garminVars(built.garmin.data(), clock, 'Europe/Berlin') as { last: Record<string, unknown>; activities: unknown[]; steps: number; done: boolean };
    expect(v.steps).toBe(5000);
    expect(v.done).toBe(false);
    expect(v.activities).toHaveLength(2);
    expect(v.last).toMatchObject({ name: 'Evening run', type: 'running', date: '10 Nov', time: '17:05', distance_km: 8.5, duration: '46 min', heart_rate: 151, today: false });
    expect((v.activities[1] as Record<string, unknown>)).toMatchObject({ type: 'road cycling', duration: '1:30', distance_km: 42.1 });
    // after midnight until the first sync yesterday's steps are not shown
    expect(garminVars(built.garmin.data(), new Date('2026-11-11T23:30:00Z'), 'Europe/Berlin')).toMatchObject({ steps: null, connected: true });
  });

  it('refused refresh → "sign in again" and webhook; disconnecting deletes the tokens', async () => {
    await web('POST', '/api/connectors/garmin/login', { email: 'tester@example.com', password: 'correct-password' });
    g.validAccess.clear();
    g.validRefresh = 'revoked';
    const v = (await web('POST', '/api/connectors/garmin/sync')).json();
    expect(v).toMatchObject({ status: 'reauth', lastError: expect.stringMatching(/sign in/) });
    expect(built.hub.webhooks.recent(5).map((w) => w.event)).toContain('connector.reauth');
    // reauth does not retry by itself
    const before = g.calls.length;
    clock = new Date(clock.getTime() + 60 * 60_000);
    await built.garmin.tick();
    expect(g.calls.length).toBe(before);
    expect((await web('DELETE', '/api/connectors/garmin')).statusCode).toBe(200);
    expect(built.calendar.secrets.has('connector:garmin:tokens')).toBe(false);
    expect((await web('GET', '/api/connectors/garmin')).json()).toMatchObject({ status: 'disconnected' });
  });

  it('token import (when Garmin blocks the sign-in from the server)', async () => {
    g.tokenN = 7;
    const access = jwt(Math.floor(clock.getTime() / 1000) + 3600, 7);
    g.validAccess.add(access);
    g.validRefresh = 'r7';
    const r = (await web('POST', '/api/connectors/garmin/tokens', { json: JSON.stringify({ di_token: access, di_refresh_token: 'r7', di_client_id: 'GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2' }) })).json();
    expect(r.connector).toMatchObject({ status: 'ok', account: 'Alex Tester' });
    expect(g.calls.some((c) => c.startsWith('POST sso'))).toBe(false);
  });
});

/** everything from the connectors, secrets and audit tables (check that neither the password nor tokens are readable) */
function openDbRows(b: App) {
  const db = (b.display as unknown as { db: ReturnType<typeof openDb> }).db;
  return [db.select().from(schema.connectors).all(), db.select().from(schema.secrets).all(), db.select().from(schema.auditLog).all()];
}
