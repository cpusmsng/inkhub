import type { FastifyReply, FastifyRequest } from 'fastify';

/**
 * CSRF protection for requests with browser credentials (session cookie, or the forward-auth
 * header in proxy mode). SameSite=Lax still lets sibling subdomains send a POST with our
 * cookie, so a state-changing request with credentials is accepted only from ALLOWED_ORIGINS.
 * The device and ext APIs (Bearer token, no cookie) are not affected. `strict` paths (login)
 * always need an allowed Origin/Referer.
 */
const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

function requestOrigin(req: FastifyRequest): string | null {
  const origin = req.headers.origin;
  if (origin) return origin;
  const referer = req.headers.referer;
  if (referer) {
    try {
      return new URL(referer).origin;
    } catch {
      return 'invalid';
    }
  }
  return null;
}

export function sameOriginGuard(
  allowed: string[],
  allowPattern: RegExp | null = null,
  hasCredentials: (req: FastifyRequest) => boolean = (req) => !!req.cookies.session,
  strict: (req: FastifyRequest) => boolean = () => false,
) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (SAFE.has(req.method)) return;
    const origin = requestOrigin(req);
    if (origin === null) {
      // without Origin and Referer it is not a browser; with a cookie (and on login) we still refuse it
      if (hasCredentials(req) || strict(req)) return reply.code(403).send({ error: 'Missing request origin' });
      return;
    }
    if (!allowed.includes(origin) && !(allowPattern && allowPattern.test(origin))) {
      req.log.warn({ origin, url: req.url }, 'CSRF: blocked foreign origin');
      return reply.code(403).send({ error: 'Request from a foreign origin' });
    }
  };
}
