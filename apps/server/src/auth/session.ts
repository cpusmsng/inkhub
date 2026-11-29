import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { eq, lt } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from '../config.js';
import { schema, type Db } from '../db/index.js';

/**
 * Built-in web authentication.
 *
 * - `AUTH_MODE=password`: `POST /api/auth/login {password}` compares the password with
 *   ADMIN_PASSWORD / MEMBER_PASSWORD and creates a session. The `session` cookie holds a random
 *   32-byte token; the database stores only its SHA-256 (role, created/last seen, 30-day
 *   sliding expiry).
 * - `AUTH_MODE=proxy`: a reverse proxy with forward auth (Authelia, oauth2-proxy, …) sets the
 *   user name header (AUTH_PROXY_USER_HEADER, default `Remote-User`). The header is trusted as is,
 *   so the server must be reachable only through that proxy.
 * - `DEV_AUTH_USER` (development only): everyone is that user.
 */

export interface AuthUser {
  name: string;
  /** stable identifier used in audit logs and as owner of widgets (not necessarily an e-mail) */
  email: string;
  isAdmin: boolean;
  permissions: string[];
}

export type Role = 'admin' | 'member';

declare module 'fastify' {
  interface FastifyRequest {
    user?: AuthUser;
  }
}

export const SESSION_COOKIE = 'session';
export const SESSION_TTL_MS = 30 * 24 * 3600_000;
/** last_seen/expiry are written at most this often per session (fewer DB writes from autosave) */
const TOUCH_MS = 5 * 60_000;
/** login attempts per IP and minute (successful ones included) */
export const LOGIN_MAX_PER_MIN = 10;

const sha256 = (v: string) => createHash('sha256').update(v).digest();
const sha256Hex = (v: string) => createHash('sha256').update(v).digest('hex');

/** Timing-safe string comparison (both sides hashed to equal length first). */
export function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

const USERS: Record<Role, AuthUser> = {
  admin: { name: 'Admin', email: 'admin', isAdmin: true, permissions: [] },
  member: { name: 'Member', email: 'member', isAdmin: false, permissions: [] },
};

export class SessionStore {
  constructor(
    private readonly db: Db,
    private readonly now: () => Date,
  ) {}

  /** New session; returns the raw token for the cookie. `token` only for tests. */
  create(role: Role, token = randomBytes(32).toString('base64url')): string {
    const at = this.now();
    this.purge();
    this.db
      .insert(schema.sessions)
      .values({ tokenHash: sha256Hex(token), role, createdAt: at.toISOString(), lastSeenAt: at.toISOString(), expiresAt: new Date(at.getTime() + SESSION_TTL_MS).toISOString() })
      .run();
    return token;
  }

  /** Role of a valid session; extends its expiry (sliding). `touched` = expiry was moved. */
  validate(token: string | undefined): { role: Role; touched: boolean } | null {
    if (!token) return null;
    const hash = sha256Hex(token);
    const row = this.db.select().from(schema.sessions).where(eq(schema.sessions.tokenHash, hash)).get();
    if (!row) return null;
    const t = this.now().getTime();
    if (Date.parse(row.expiresAt) <= t) {
      this.db.delete(schema.sessions).where(eq(schema.sessions.tokenHash, hash)).run();
      return null;
    }
    const touched = t - Date.parse(row.lastSeenAt) >= TOUCH_MS;
    if (touched) {
      this.db
        .update(schema.sessions)
        .set({ lastSeenAt: new Date(t).toISOString(), expiresAt: new Date(t + SESSION_TTL_MS).toISOString() })
        .where(eq(schema.sessions.tokenHash, hash))
        .run();
    }
    return { role: row.role, touched };
  }

  revoke(token: string | undefined): void {
    if (token) this.db.delete(schema.sessions).where(eq(schema.sessions.tokenHash, sha256Hex(token))).run();
  }

  private purge(): void {
    this.db.delete(schema.sessions).where(lt(schema.sessions.expiresAt, this.now().toISOString())).run();
  }
}

export type LoginResult = { ok: true; token: string; user: AuthUser } | { ok: false; status: 400 | 401 | 429; error: string };

export class Auth {
  private attempts = new Map<string, number[]>();

  constructor(
    private readonly config: Config,
    readonly sessions: SessionStore,
  ) {}

  get mode(): Config['auth']['mode'] {
    return this.config.auth.mode;
  }

  /** Does the request carry browser credentials (for the CSRF guard)? */
  hasCredentials(req: FastifyRequest): boolean {
    if (req.cookies[SESSION_COOKIE]) return true;
    // device and ext API authenticate with Bearer tokens; a proxy header there is not a browser login
    if (req.url.startsWith('/api/device/') || req.url.startsWith('/api/ext/')) return false;
    return this.config.auth.mode === 'proxy' && !!req.headers[this.config.auth.userHeader];
  }

  /** The logged-in user or null. `touched` = the session expiry moved (refresh the cookie). */
  user(req: FastifyRequest): { user: AuthUser; touched: boolean } | null {
    if (this.config.devAuthUser) return { user: { ...this.config.devAuthUser, permissions: [] }, touched: false };
    const a = this.config.auth;
    if (a.mode === 'proxy') {
      const raw = req.headers[a.userHeader];
      const name = (Array.isArray(raw) ? raw[0] : raw)?.trim();
      if (!name) return null;
      const isAdmin = a.admins.length === 0 || a.admins.includes(name);
      return { user: { name, email: name, isAdmin, permissions: [] }, touched: false };
    }
    const s = this.sessions.validate(req.cookies[SESSION_COOKIE]);
    return s ? { user: USERS[s.role], touched: s.touched } : null;
  }

  /** false = too many attempts from this IP in the last minute */
  private allowAttempt(ip: string): boolean {
    const t = Date.now();
    const list = (this.attempts.get(ip) ?? []).filter((x) => t - x < 60_000);
    if (list.length >= LOGIN_MAX_PER_MIN) return false;
    list.push(t);
    this.attempts.delete(ip);
    this.attempts.set(ip, list);
    while (this.attempts.size > 10_000) this.attempts.delete(this.attempts.keys().next().value!);
    return true;
  }

  login(password: unknown, ip: string): LoginResult {
    const a = this.config.auth;
    if (a.mode !== 'password') return { ok: false, status: 400, error: 'Login is handled by the reverse proxy (AUTH_MODE=proxy)' };
    if (!this.allowAttempt(ip)) return { ok: false, status: 429, error: 'Too many login attempts, try again in a minute' };
    if (typeof password !== 'string' || !password || password.length > 1024) return { ok: false, status: 401, error: 'Wrong password' };
    // compare with both passwords every time (no early exit that would leak which one exists)
    const admin = !!a.adminPassword && safeEqual(password, a.adminPassword);
    const member = !!a.memberPassword && safeEqual(password, a.memberPassword);
    const role: Role | null = admin ? 'admin' : member ? 'member' : null;
    if (!role) return { ok: false, status: 401, error: 'Wrong password' };
    return { ok: true, token: this.sessions.create(role), user: USERS[role] };
  }

  logout(req: FastifyRequest): void {
    this.sessions.revoke(req.cookies[SESSION_COOKIE]);
  }

  cookieOptions() {
    return { path: '/', httpOnly: true, secure: this.config.auth.cookieSecure, sameSite: 'lax' as const, maxAge: SESSION_TTL_MS / 1000 };
  }
}

export function requireAuth(auth: Auth) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const r = auth.user(req);
    if (!r) return reply.code(401).send({ error: 'Not logged in', authMode: auth.mode });
    // sliding expiry: the browser cookie moves together with the server-side session
    if (r.touched) reply.setCookie(SESSION_COOKIE, req.cookies[SESSION_COOKIE]!, auth.cookieOptions());
    req.user = r.user;
  };
}

export function requireAdmin(auth: Auth) {
  const check = requireAuth(auth);
  return async (req: FastifyRequest, reply: FastifyReply) => {
    await check(req, reply);
    if (reply.sent) return;
    if (!req.user?.isAdmin) return reply.code(403).send({ error: 'Admins only' });
  };
}
