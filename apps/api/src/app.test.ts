import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';

// A DB-less, OAuth-less config so these stay pure unit tests (no infra).
const testConfig = loadConfig({
  NODE_ENV: 'test',
  SESSION_SECRET: 'test-session-secret-at-least-32-chars-long',
});

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp({ config: testConfig });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

describe('health', () => {
  it('GET /health returns ok with uptime and timestamp', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe('ok');
    expect(typeof body.uptime).toBe('number');
    expect(typeof body.timestamp).toBe('string');
  });
});

describe('zod-validated example route', () => {
  it('echoes a valid body', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/echo',
      payload: { message: 'hello', shout: true },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ echoed: 'HELLO', length: 5 });
  });

  it('defaults shout to false', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/echo',
      payload: { message: 'Hi' },
    });
    expect(res.json().echoed).toBe('Hi');
  });

  it('rejects an invalid body with 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/echo',
      payload: { message: '' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('rejects a missing body with 400', async () => {
    const res = await app.inject({ method: 'POST', url: '/v1/echo', payload: {} });
    expect(res.statusCode).toBe(400);
  });
});

describe('OpenAPI generation', () => {
  it('serves a spec derived from the route zod schemas', async () => {
    const res = await app.inject({ method: 'GET', url: '/openapi.json' });
    expect(res.statusCode).toBe(200);
    const spec = res.json();
    expect(spec.openapi).toMatch(/^3\./);
    expect(spec.info.title).toBe('Tently API');
    // The echo route's body schema should be reflected in the spec.
    expect(spec.paths['/v1/echo']).toBeDefined();
    expect(spec.paths['/health']).toBeDefined();
  });
});

describe('auth (unconfigured)', () => {
  it('GET /v1/auth/github returns 503 when OAuth is not configured', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/auth/github' });
    expect(res.statusCode).toBe(503);
  });

  it('GET /v1/auth/me returns 401 without a session', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/auth/me' });
    expect(res.statusCode).toBe(401);
  });
});

describe('self-hosted surface', () => {
  it('has no billing, admin, referral, allowance, slot or notification routes', async () => {
    for (const [method, url] of [
      ['GET', '/v1/billing'],
      ['POST', '/v1/billing/subscribe'],
      ['POST', '/webhooks/stripe'],
      ['GET', '/v1/admin/overview'],
      ['GET', '/v1/usage/allowance'],
      ['GET', '/v1/referrals'],
      ['GET', '/v1/account/notifications'],
    ] as const) {
      const res = await app.inject({ method, url });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }
  });
});
