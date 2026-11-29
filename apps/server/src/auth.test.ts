/**
 * Built-in web login: password mode (login, rate limit, roles, logout, sliding expiry),
 * proxy mode (forward-auth header) and the production start-up check.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp, type App } from './app.js';
import { SESSION_TTL_MS } from './auth/session.js';
import { loadConfig } from './config.js';
import { openDb, type Db } from './db/index.js';

const ORIGIN = 'https://inkhub.example';
const ADMIN_PW = 'correct horse battery staple';
const MEMBER_PW = 'member-password-123';

let clock = new Date('2026-11-08T10:00:00Z');
let built: App;
let app: FastifyInstance;
let db: Db;

async function start(env: Record<string, string> = {}) {
  clock = new Date('2026-11-08T10:00:00Z');
  const config = loadConfig({ NODE_ENV: 'test', SERVICE_URL: ORIGIN, ADMIN_PASSWORD: ADMIN_PW, MEMBER_PASSWORD: MEMBER_PW, DATA_DIR: mkdtempSync(join(tmpdir(), 'eink-auth-')), ...env });
  db = openDb(':memory:');
  built = await buildApp({ config, db, now: () => clock, logger: false, fetchFn: (async () => new Response('', { status: 404 })) as typeof fetch });
  app = built.app;
}
afterEach(async () => app?.close());

const login = (password: unknown, headers: Record<string, string> = { origin: ORIGIN }) => app.inject({ method: 'POST', url: '/api/auth/login', headers, payload: { password } as never });

function sessionCookie(res: { cookies: { name: string; value: string }[] }): string {
  const c = res.cookies.find((x) => x.name === 'session');
  if (!c) throw new Error('no session cookie');
  return `session=${c.value}`;
}

const me = (cookie?: string) => app.inject({ url: '/api/me', headers: cookie ? { cookie } : {} });

describe('AUTH_MODE=password', () => {
  it('login: the right password issues an HttpOnly, Secure, SameSite=Lax cookie; only the hash is in the DB', async () => {
    await start();
    expect((await me()).statusCode).toBe(401);
    const r = await login(ADMIN_PW);
    expect(r.statusCode).toBe(200);
    expect(r.json().user).toMatchObject({ name: 'Admin', isAdmin: true });
    const c = r.cookies.find((x) => x.name === 'session')!;
    expect(c).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Lax', path: '/' });
    expect(c.domain).toBeUndefined();
    expect(Buffer.from(c.value, 'base64url')).toHaveLength(32);
    const rows = db.$client.prepare('SELECT token_hash, role FROM sessions').all() as { token_hash: string; role: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.role).toBe('admin');
    expect(rows[0]!.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0]!.token_hash).not.toContain(c.value);
    const m = await me(sessionCookie(r));
    expect(m.statusCode).toBe(200);
    expect(m.json()).toMatchObject({ user: { name: 'Admin', isAdmin: true }, authMode: 'password' });
  });

  it('a wrong or missing password gives 401, no cookie', async () => {
    await start();
    for (const pw of ['wrong', '', undefined, 42, ADMIN_PW + ' ']) {
      const r = await login(pw);
      expect(r.statusCode, String(pw)).toBe(401);
      expect(r.cookies.find((x) => x.name === 'session')).toBeUndefined();
    }
  });

  it('http SERVICE_URL: cookie without Secure (local network without TLS)', async () => {
    await start({ SERVICE_URL: 'http://192.168.1.10:8080', ALLOWED_ORIGINS: 'http://192.168.1.10:8080' });
    const r = await login(ADMIN_PW, { origin: 'http://192.168.1.10:8080' });
    expect(r.statusCode).toBe(200);
    expect(r.cookies.find((x) => x.name === 'session')!.secure).toBeFalsy();
  });

  it('attempt limit: 10 per minute from one IP, then 429 even with the right password', async () => {
    await start();
    for (let i = 0; i < 10; i++) expect((await login(`zle-${i}`)).statusCode).toBe(401);
    expect((await login(ADMIN_PW)).statusCode).toBe(429);
    // another IP is not blocked
    const other = await app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress: '10.0.0.7', headers: { origin: ORIGIN }, payload: { password: ADMIN_PW } });
    expect(other.statusCode).toBe(200);
  });

  it('CSRF: login from a foreign origin or without Origin/Referer gives 403; dev allows localhost', async () => {
    await start();
    expect((await login(ADMIN_PW, { origin: 'https://evil.example' })).statusCode).toBe(403);
    expect((await login(ADMIN_PW, {})).statusCode).toBe(403);
    expect((await login(ADMIN_PW, { referer: `${ORIGIN}/` })).statusCode).toBe(200);
    await app.close();
    await start({ NODE_ENV: 'development' });
    expect((await login(ADMIN_PW, { origin: 'http://localhost:5173' })).statusCode).toBe(200);
  });

  it('household member: normal API yes, admin actions 403', async () => {
    await start();
    const r = await login(MEMBER_PW);
    expect(r.statusCode).toBe(200);
    expect(r.json().user).toMatchObject({ name: 'Member', isAdmin: false });
    const cookie = sessionCookie(r);
    expect((await app.inject({ url: '/api/pages', headers: { cookie } })).statusCode).toBe(200);
    const approve = await app.inject({ method: 'POST', url: '/api/pairings/approve', headers: { cookie, origin: ORIGIN }, payload: { code: '123456' } });
    expect(approve.statusCode).toBe(403);
    expect((await app.inject({ url: '/api/sources', headers: { cookie } })).statusCode).toBe(403);
    // an admin may do the same (404 = the code does not exist, not forbidden)
    const admin = sessionCookie(await login(ADMIN_PW));
    expect((await app.inject({ method: 'POST', url: '/api/pairings/approve', headers: { cookie: admin, origin: ORIGIN }, payload: { code: '123456' } })).statusCode).toBe(404);
  });

  it('without MEMBER_PASSWORD nobody can log in as a member', async () => {
    await start({ MEMBER_PASSWORD: '' });
    expect((await login(MEMBER_PW)).statusCode).toBe(401);
    expect((await login(ADMIN_PW)).statusCode).toBe(200);
  });

  it('logout revokes the session on the server and deletes the cookie', async () => {
    await start();
    const cookie = sessionCookie(await login(ADMIN_PW));
    const other = sessionCookie(await login(ADMIN_PW));
    expect((await me(cookie)).statusCode).toBe(200);
    // logout is a POST under CSRF protection
    expect((await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie } })).statusCode).toBe(403);
    const out = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie, origin: ORIGIN } });
    expect(out.statusCode).toBe(200);
    const cleared = out.cookies.find((x) => x.name === 'session')!;
    expect(cleared.value).toBe('');
    expect((await me(cookie)).statusCode).toBe(401);
    // another session (another device) stays
    expect((await me(other)).statusCode).toBe(200);
  });

  it('valid for 30 days, extended on use (sliding)', async () => {
    await start();
    const cookie = sessionCookie(await login(ADMIN_PW));
    const t0 = clock.getTime();
    // used after 20 days → valid for another 30 days from then
    clock = new Date(t0 + 20 * 24 * 3600_000);
    const used = await me(cookie);
    expect(used.statusCode).toBe(200);
    // the browser cookie is renewed too
    expect(used.cookies.find((x) => x.name === 'session')?.maxAge).toBe(SESSION_TTL_MS / 1000);
    clock = new Date(t0 + 45 * 24 * 3600_000);
    expect((await me(cookie)).statusCode).toBe(200);
    // then 31 days of nothing → expired and gone from the DB
    clock = new Date(clock.getTime() + 31 * 24 * 3600_000);
    expect((await me(cookie)).statusCode).toBe(401);
    expect(db.$client.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 0 });
  });

  it('a forged cookie gives 401; the Remote-User header is ignored in password mode', async () => {
    await start();
    expect((await me('session=made-up-value')).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/me', headers: { 'remote-user': 'admin' } })).statusCode).toBe(401);
  });

  it('production without ADMIN_PASSWORD does not start', () => {
    expect(() => loadConfig({ NODE_ENV: 'production', SERVICE_URL: ORIGIN })).toThrow(/ADMIN_PASSWORD/);
    expect(loadConfig({ NODE_ENV: 'production', SERVICE_URL: ORIGIN, ADMIN_PASSWORD: ADMIN_PW }).auth.mode).toBe('password');
    // proxy mode does not need a password
    expect(loadConfig({ NODE_ENV: 'production', SERVICE_URL: ORIGIN, AUTH_MODE: 'proxy' }).auth.mode).toBe('proxy');
  });

  it('DEV_AUTH_USER applies only outside production', () => {
    expect(loadConfig({ NODE_ENV: 'development', DEV_AUTH_USER: 'Dev|dev@localhost|admin' }).devAuthUser).toMatchObject({ isAdmin: true });
    expect(loadConfig({ NODE_ENV: 'production', ADMIN_PASSWORD: ADMIN_PW, DEV_AUTH_USER: 'Dev|dev@localhost|admin' }).devAuthUser).toBeNull();
  });
});

describe('AUTH_MODE=proxy', () => {
  it('user from the reverse proxy header; admins from AUTH_PROXY_ADMINS', async () => {
    await start({ AUTH_MODE: 'proxy', AUTH_PROXY_USER_HEADER: 'X-Forwarded-User', AUTH_PROXY_ADMINS: 'alex, eve' });
    expect((await me()).statusCode).toBe(401);
    // the default header does not apply when another one is set
    expect((await app.inject({ url: '/api/me', headers: { 'remote-user': 'alex' } })).statusCode).toBe(401);
    const admin = await app.inject({ url: '/api/me', headers: { 'x-forwarded-user': 'alex' } });
    expect(admin.json()).toMatchObject({ user: { name: 'alex', email: 'alex', isAdmin: true }, authMode: 'proxy' });
    const member = await app.inject({ url: '/api/me', headers: { 'x-forwarded-user': 'peter' } });
    expect(member.json().user).toMatchObject({ name: 'peter', isAdmin: false });
    const approve = await app.inject({ method: 'POST', url: '/api/pairings/approve', headers: { 'x-forwarded-user': 'peter', origin: ORIGIN }, payload: { code: '123456' } });
    expect(approve.statusCode).toBe(403);
    // no password login in proxy mode
    expect((await login(ADMIN_PW)).statusCode).toBe(400);
  });

  it('without AUTH_PROXY_ADMINS everyone logged in is an admin; CSRF applies to the proxy header too', async () => {
    await start({ AUTH_MODE: 'proxy' });
    const r = await app.inject({ url: '/api/me', headers: { 'remote-user': 'someone' } });
    expect(r.json().user).toMatchObject({ isAdmin: true });
    const put = (headers: Record<string, string>) => app.inject({ method: 'POST', url: '/api/pairings/approve', headers: { 'remote-user': 'alex', ...headers }, payload: { code: '123456' } });
    expect((await put({})).statusCode).toBe(403);
    expect((await put({ origin: 'https://evil.example' })).statusCode).toBe(403);
    expect((await put({ origin: ORIGIN })).statusCode).toBe(404);
  });
});
