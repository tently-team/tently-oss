import { createHash } from 'node:crypto';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { type Config, allowedOrigins } from '../config.js';

/**
 * Transport / web-security hardening, applied globally (this plugin is NOT
 * encapsulated — `fp` lets its hooks and header decorators reach every route).
 *
 * Ordering matters and is set by `buildApp`: this runs AFTER the session/cookie
 * plugin (so the rate-limit key generator and the CSRF check can read the
 * session cookie) and BEFORE the routes.
 *
 * Layers:
 *  1. helmet — secure response headers. CSP is stripped only for `/docs`
 *     (Scalar renders inline scripts/styles the strict default CSP would block).
 *  2. CORS — locked to the dashboard origin(s) with credentials; never `*`.
 *  3. rate-limit — in-memory, per-instance; global default, tighter per-route.
 *  4. CSRF — an Origin/Referer allowlist check on unsafe, cookie-authenticated
 *     requests.
 */

/** Paths exempt from rate limiting: probes and API docs. */
function isRateLimitExempt(url: string): boolean {
  // Strip the query string before matching.
  const path = url.split('?', 1)[0] ?? '';
  return (
    path === '/health' || path === '/openapi.json' || path === '/docs' || path.startsWith('/docs/')
  );
}

/** Bearer token from the Authorization header, or null. */
function bearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() || null;
}

/**
 * Rate-limit key: prefer a stable tenant identity over a shared IP.
 *  - API-key routes → the key's SHA-256 (never the raw secret) so one org's
 *    traffic can't exhaust another's budget behind a NAT.
 *  - Session routes → the org id.
 *  - Everything else (webhooks, OAuth start) → the client IP.
 */
function rateLimitKey(request: FastifyRequest): string {
  const token = bearerToken(request);
  if (token) return `key:${createHash('sha256').update(token).digest('hex')}`;
  const orgId = request.session?.user?.orgId;
  if (orgId) return `org:${orgId}`;
  return request.ip;
}

/**
 * The origin of an unsafe request, derived from `Origin` (preferred) or the
 * `Referer` URL. `null` when neither is present — a non-browser caller (curl,
 * server-to-server) that carries no ambient cookie-based CSRF risk.
 */
function requestOrigin(request: FastifyRequest): string | null {
  const origin = request.headers.origin;
  if (typeof origin === 'string' && origin.length > 0) return origin;
  const referer = request.headers.referer;
  if (typeof referer === 'string' && referer.length > 0) {
    try {
      return new URL(referer).origin;
    } catch {
      return null;
    }
  }
  return null;
}

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const SESSION_COOKIE = 'tently_session';

export const securityPlugin = fp(
  async (app: FastifyInstance, opts: { config: Config }) => {
    const { config } = opts;
    const origins = allowedOrigins(config);

    // --- 1. Security headers (helmet) --------------------------------------
    await app.register(helmet, { global: true });

    // Scalar's `/docs` UI needs inline scripts/styles; the strict default CSP
    // would blank it. Drop CSP (and COEP) for that subtree only — every other
    // response keeps the full header set.
    app.addHook('onSend', async (request, reply, payload) => {
      const path = request.url.split('?', 1)[0] ?? '';
      if (path === '/docs' || path.startsWith('/docs/')) {
        reply.removeHeader('content-security-policy');
        reply.removeHeader('cross-origin-embedder-policy');
      }
      return payload;
    });

    // --- 2. CORS -----------------------------------------------------------
    // Reflect only allow-listed origins and send credentials. Returning `false`
    // for an unknown origin means no `Access-Control-Allow-Origin` header, so a
    // browser blocks the cross-site read. Never `*` with credentials.
    await app.register(cors, {
      origin(origin, cb) {
        // No Origin header → same-origin or a non-browser client; allow.
        if (!origin) return cb(null, true);
        cb(null, origins.includes(origin) ? origin : false);
      },
      credentials: true,
      methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    });

    // --- 3. Rate limiting --------------------------------------------------
    // In-memory store (no Redis; shares nothing across instances — see README
    // follow-up). Per-route tighter caps are set via `config.rateLimit` on the
    // webhook, search, and OAuth routes. The limiter sets `Retry-After` and
    // throws a 429 that the global error handler passes through unchanged.
    await app.register(rateLimit, {
      global: true,
      max: config.RATE_LIMIT_MAX,
      timeWindow: config.RATE_LIMIT_WINDOW_MS,
      keyGenerator: rateLimitKey,
      allowList: (request) => isRateLimitExempt(request.url),
    });

    // --- 4. CSRF: Origin/Referer allowlist on cookie-authed writes ---------
    // `sameSite=lax` on the session cookie blocks cross-site *top-level* POSTs
    // but not every vector, so we add an explicit Origin check on unsafe
    // methods for requests that actually carry our session cookie. This does
    // NOT fire for the HMAC-authed webhook or the API-key search route (neither
    // sends a cookie). When no Origin/Referer is present (a non-browser client)
    // there is no ambient-cookie CSRF risk, so we allow it.
    app.addHook('onRequest', async (request, reply) => {
      if (!UNSAFE_METHODS.has(request.method)) return;
      const cookieHeader = request.headers.cookie;
      if (typeof cookieHeader !== 'string' || !cookieHeader.includes(`${SESSION_COOKIE}=`)) {
        return; // no session cookie → not a cookie-authed request → not our concern
      }
      const origin = requestOrigin(request);
      if (origin === null) return; // non-browser caller, no cross-site cookie risk
      if (!origins.includes(origin)) {
        return reply.code(403).send({
          error: 'Forbidden',
          message: 'Cross-origin request rejected.',
        });
      }
    });
  },
  { name: 'security' },
);
