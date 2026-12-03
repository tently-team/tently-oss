import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { type Config, loadConfig } from '../config.js';
import type { Repositories } from '../plugins/db.js';

/**
 * Shape tests for the SSE stream `GET /v1/repos/events`. We deliberately do NOT
 * exercise a live LISTEN here (that needs Postgres and never terminates on its
 * own): the auth/DB gates return normally, and the header test points at a
 * refused Postgres port so the stream opens, fails to LISTEN, and ends fast —
 * no hang.
 */

// The stream opens a dedicated LISTEN client; fake just that so a stream can stay
// open without Postgres.
vi.mock('pg', async (importOriginal) => {
  const actual = await importOriginal<typeof import('pg')>();
  class FakeClient {
    on() {
      return this;
    }
    async connect() {}
    async query() {}
    async end() {}
  }
  return { ...actual, default: { ...actual.default, Client: FakeClient } };
});

const baseConfig = loadConfig({
  NODE_ENV: 'test',
  SESSION_SECRET: 'test-session-secret-at-least-32-chars-long',
});

const USER_A = {
  userId: randomUUID(),
  orgId: '00000000-0000-0000-0000-00000000000a',
  githubUserId: 4242,
  githubLogin: 'octocat',
};

let openApp: FastifyInstance | null = null;

afterEach(async () => {
  if (openApp) {
    await openApp.close();
    openApp = null;
  }
});

async function buildTestApp(
  config: Config,
  repositories: Repositories | null = null,
): Promise<FastifyInstance> {
  const app = await buildApp({ config, deps: { repositories, jobs: null } });
  app.post('/__test__/login', async (request) => {
    request.session.user = JSON.parse(request.headers['x-test-user'] as string);
    return { ok: true };
  });
  await app.ready();
  openApp = app;
  return app;
}

async function login(app: FastifyInstance): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/__test__/login',
    headers: { 'x-test-user': JSON.stringify(USER_A) },
  });
  const cookie = res.cookies.find((c) => c.name === 'tently_session');
  if (!cookie) throw new Error('no session cookie set');
  return `${cookie.name}=${cookie.value}`;
}

describe('GET /v1/repos/events', () => {
  it('401 without a session', async () => {
    const app = await buildTestApp(baseConfig);
    const res = await app.inject({ method: 'GET', url: '/v1/repos/events' });
    expect(res.statusCode).toBe(401);
  });

  it('503 when DATABASE_URL is not configured', async () => {
    const app = await buildTestApp(baseConfig);
    const cookie = await login(app);
    const res = await app.inject({ method: 'GET', url: '/v1/repos/events', headers: { cookie } });
    expect(res.statusCode).toBe(503);
  });

  it('ends open streams on shutdown instead of hanging close()', async () => {
    const app = await buildTestApp(
      loadConfig({
        NODE_ENV: 'test',
        SESSION_SECRET: 'test-session-secret-at-least-32-chars-long',
        DATABASE_URL: 'postgres://unused.invalid/db',
      }),
      {
        memberships: { findForUser: async () => ({ role: 'viewer' }) },
      } as unknown as Repositories,
    );
    const cookie = await login(app);
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as AddressInfo;

    const res = await fetch(`http://127.0.0.1:${port}/v1/repos/events`, { headers: { cookie } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    const reader = res.body?.getReader();
    if (!reader) throw new Error('no stream body');
    await reader.read(); // the opening comment: the stream is live

    openApp = null;
    await app.close();
    // The server ended the stream, so the client reads to completion.
    while (!(await reader.read()).done);
  }, 5_000);

  // Real LISTEN/NOTIFY delivery needs Postgres and is not exercised here.
  // Verified manually against the dev Docker Postgres with curl (see README).
});
