import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { type Config, loadConfig } from './config.js';
import type { Repositories } from './plugins/db.js';

/**
 * Transport-security hardening tests (helmet headers, CORS, rate limiting,
 * body-size limits, the CSRF Origin check, and the production error handler).
 * All exercised through `app.inject` with no infra — configs and deps are
 * injected via the `buildApp` seam.
 */

const WEB_ORIGIN = 'http://localhost:3000';
const EVIL_ORIGIN = 'https://evil.example.com';

/** A test config with sane security defaults, overridable per test. */
function config(overrides: Record<string, string> = {}): Config {
  return loadConfig({
    NODE_ENV: 'test',
    SESSION_SECRET: 'test-session-secret-at-least-32-chars-long',
    WEB_ORIGIN,
    ...overrides,
  });
}

// --- Headers / CORS / CSRF share one app (default config) ------------------
describe('HTTPS reverse proxy', () => {
  it.each(['0', '1'])('trusts forwarded HTTPS only with proxy hops enabled (%s)', async (hops) => {
    const built = await buildApp({
      config: config({ NODE_ENV: 'production', API_TRUST_PROXY_HOPS: hops }),
    });
    built.get('/test-proxy-session', async (request) => {
      request.session.oauthState = 'test-oauth-state';
      return { protocol: request.protocol };
    });
    try {
      const response = await built.inject({
        method: 'GET',
        url: '/test-proxy-session',
        headers: { 'x-forwarded-proto': 'https' },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().protocol).toBe(hops === '1' ? 'https' : 'http');
      if (hops === '1') {
        expect(response.headers['set-cookie']).toContain('Secure');
      } else {
        expect(response.headers['set-cookie']).toBeUndefined();
      }
    } finally {
      await built.close();
    }
  });
});

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp({ config: config() });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

describe('helmet security headers', () => {
  it('sets a strict header set on a normal response', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBeDefined();
    expect(res.headers['content-security-policy']).toBeDefined();
  });
});

describe('CORS', () => {
  it('reflects an allow-listed origin with credentials', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { origin: WEB_ORIGIN },
    });
    expect(res.headers['access-control-allow-origin']).toBe(WEB_ORIGIN);
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });

  it('does not reflect an unknown origin', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { origin: EVIL_ORIGIN },
    });
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('CSRF Origin check on cookie-authed writes', () => {
  // The CSRF hook fires whenever an unsafe method carries the session cookie;
  // it inspects only the cookie name, so a placeholder value is enough here.
  const cookie = 'tently_session=placeholder';

  it('rejects a cross-origin cookie-authed PATCH with 403', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/v1/decisions/00000000-0000-0000-0000-000000000000',
      headers: { cookie, origin: EVIL_ORIGIN },
      payload: { title: 'x' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('lets an allowed-origin cookie-authed PATCH past the CSRF check', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: '/v1/decisions/00000000-0000-0000-0000-000000000000',
      headers: { cookie, origin: WEB_ORIGIN },
      payload: { title: 'x' },
    });
    // The placeholder cookie is not a real session, so the route itself answers
    // 401 — the point is the CSRF hook did NOT short-circuit with a 403.
    expect(res.statusCode).not.toBe(403);
    expect(res.statusCode).toBe(401);
  });
});

describe('rate limiting', () => {
  it('returns 429 once the per-window cap is exceeded', async () => {
    const limited = await buildApp({ config: config({ RATE_LIMIT_MAX: '2' }) });
    await limited.ready();
    try {
      const first = await limited.inject({
        method: 'POST',
        url: '/v1/echo',
        payload: { message: 'a' },
      });
      const second = await limited.inject({
        method: 'POST',
        url: '/v1/echo',
        payload: { message: 'b' },
      });
      const third = await limited.inject({
        method: 'POST',
        url: '/v1/echo',
        payload: { message: 'c' },
      });
      expect(first.statusCode).toBe(200);
      expect(second.statusCode).toBe(200);
      expect(third.statusCode).toBe(429);
      expect(third.headers['retry-after']).toBeDefined();
    } finally {
      await limited.close();
    }
  });
});

describe('body-size limits', () => {
  it('rejects an oversized body with 413', async () => {
    const small = await buildApp({ config: config({ BODY_LIMIT_BYTES: '256' }) });
    await small.ready();
    try {
      const res = await small.inject({
        method: 'POST',
        url: '/v1/echo',
        payload: { message: 'x'.repeat(2048) },
      });
      expect(res.statusCode).toBe(413);
    } finally {
      await small.close();
    }
  });
});

describe('production error handler', () => {
  /** Repositories whose first lookup throws, to force a 500 in the search route. */
  function throwingRepositories(): Repositories {
    return {
      apiKeys: {
        async findByHashedKey() {
          throw new Error('internal db failure with sensitive detail');
        },
      },
      orgs: {} as Repositories['orgs'],
      users: {} as Repositories['users'],
      repos: {} as Repositories['repos'],
      decisions: {} as Repositories['decisions'],
    } as unknown as Repositories;
  }

  async function triggerServerError(nodeEnv: 'test' | 'production') {
    const built = await buildApp({
      config: config({ NODE_ENV: nodeEnv }),
      deps: { repositories: throwingRepositories() },
    });
    await built.ready();
    try {
      const res = await built.inject({
        method: 'POST',
        url: '/v1/decisions/search',
        headers: { authorization: 'Bearer some-key' },
        payload: { query: 'anything' },
      });
      return { status: res.statusCode, body: res.json() };
    } finally {
      await built.close();
    }
  }

  it('returns a generic body with no stack or internal detail in production', async () => {
    const { status, body } = await triggerServerError('production');
    expect(status).toBe(500);
    expect(body.message).toBe('An unexpected error occurred.');
    expect(body.stack).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('sensitive detail');
  });

  it('surfaces the message and stack outside production', async () => {
    const { status, body } = await triggerServerError('test');
    expect(status).toBe(500);
    expect(body.message).toContain('sensitive detail');
    expect(body.stack).toBeDefined();
  });
});
