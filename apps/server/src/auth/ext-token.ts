import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from '../config.js';

/**
 * API tokens for machines (Hermes agent, scripts): `EXT_API_TOKENS=name:token,…` in the
 * environment. Every token has read and write access. Tokens are compared as SHA-256 digests
 * with `timingSafeEqual`, always against every configured token (no early exit).
 */

export type Scope = 'read' | 'write';

export interface ExtPrincipal {
  /** name of the token from EXT_API_TOKENS (or "dev") */
  userId: string;
  scopes: string[];
  /** stable token identifier for idempotency and rate limits (hash, not the token) */
  tokenKey: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    ext?: ExtPrincipal;
  }
}

type Outcome = { ok: true; principal: ExtPrincipal } | { ok: false; status: 401 | 403 | 429 | 503; error: string };

/** invalid tokens per IP and minute before further attempts are refused */
const INVALID_PER_IP = 10;
const IP_MAX = 1000;

const digest = (v: string) => createHash('sha256').update(v).digest();

export class ExtTokenValidator {
  private readonly tokens: { name: string; digest: Buffer }[];
  private readonly dev: Buffer | null;
  private invalidHits = new Map<string, number[]>();

  constructor(config: Config) {
    this.tokens = config.extTokens.map((t) => ({ name: t.name, digest: digest(t.token) }));
    this.dev = config.devExtToken ? digest(config.devExtToken) : null;
  }

  get configured(): boolean {
    return this.tokens.length > 0 || !!this.dev;
  }

  private recentInvalid(ip: string | undefined): number {
    if (!ip) return 0;
    const t = Date.now();
    return (this.invalidHits.get(ip) ?? []).filter((x) => t - x < 60_000).length;
  }

  private markInvalid(ip: string | undefined): void {
    if (!ip) return;
    const t = Date.now();
    const list = (this.invalidHits.get(ip) ?? []).filter((x) => t - x < 60_000);
    list.push(t);
    this.invalidHits.delete(ip);
    this.invalidHits.set(ip, list);
    while (this.invalidHits.size > IP_MAX) this.invalidHits.delete(this.invalidHits.keys().next().value!);
  }

  validate(token: string, scope: Scope, ip?: string): Outcome {
    if (!this.configured) return { ok: false, status: 503, error: 'Ext API is not configured (set EXT_API_TOKENS)' };
    if (this.recentInvalid(ip) >= INVALID_PER_IP) return { ok: false, status: 429, error: 'Too many invalid tokens, try again in a minute' };
    const d = digest(token);
    let name: string | null = null;
    for (const t of this.tokens) if (timingSafeEqual(d, t.digest) && name === null) name = t.name;
    if (name === null && this.dev && timingSafeEqual(d, this.dev)) name = 'dev';
    if (name === null) {
      this.markInvalid(ip);
      return { ok: false, status: 401, error: 'Invalid token' };
    }
    const scopes: Scope[] = ['read', 'write'];
    if (!scopes.includes(scope)) return { ok: false, status: 403, error: `Token lacks the ${scope} scope` };
    return { ok: true, principal: { userId: name, scopes, tokenKey: d.toString('hex') } };
  }
}

/** Bearer token with a scope; GET needs read, everything else write. Use in `onRequest`. */
export function requireExtToken(validator: ExtTokenValidator) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '');
    if (!m) return reply.code(401).send({ error: 'Missing Authorization: Bearer <token>' });
    const scope: Scope = req.method === 'GET' || req.method === 'HEAD' ? 'read' : 'write';
    const r = validator.validate(m[1]!, scope, req.ip);
    if (!r.ok) return reply.code(r.status).send({ error: r.error });
    req.ext = r.principal;
  };
}
