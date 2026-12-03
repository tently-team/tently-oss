import { randomUUID } from 'node:crypto';
import { BUILT_IN_REPO_DEFAULTS, type RepoDefaults, type Role } from '@repo/core';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import type { Repositories } from '../plugins/db.js';

const testConfig = loadConfig({
  NODE_ENV: 'test',
  SESSION_SECRET: 'test-session-secret-at-least-32-chars-long',
});

const ORG_A = '00000000-0000-0000-0000-00000000000a';
const ORG_B = '00000000-0000-0000-0000-00000000000b';
const URL = '/v1/workspaces/active/repo-defaults';

/** githubUserId → role in every workspace. Anyone else is a non-member. */
const ROLES: Record<number, Role> = { 1: 'owner', 2: 'member', 3: 'viewer' };

const CUSTOM: RepoDefaults = {
  newRepoEnabled: true,
  reviewTriggerMode: 'manual',
  reviewCheckMode: 'blocking',
  reviewBranchMode: 'custom',
  reviewBranchPatterns: ['release/*'],
  reviewDependencyPrs: true,
  prMiningLimit: 250,
};

function makeFakes(opts: { withDefaults?: boolean } = {}) {
  const store = new Map<string, RepoDefaults>();
  const repoDefaults = {
    async get(orgId: string) {
      const saved = store.get(orgId);
      return saved
        ? { defaults: saved, saved: true }
        : { defaults: BUILT_IN_REPO_DEFAULTS, saved: false };
    },
    async put(orgId: string, defaults: RepoDefaults) {
      store.set(orgId, defaults);
      return defaults;
    },
  };
  const repositories = {
    ...(opts.withDefaults === false ? {} : { repoDefaults }),
    memberships: {
      async findForUser(orgId: string, githubUserId: number) {
        const role = ROLES[githubUserId];
        return role
          ? { id: randomUUID(), orgId, githubUserId, githubLogin: 'x', role, createdAt: new Date() }
          : null;
      },
    },
  } as unknown as Repositories;
  return { repositories, store };
}

let openApp: FastifyInstance | null = null;
afterEach(async () => {
  if (openApp) {
    await openApp.close();
    openApp = null;
  }
});

async function buildTestApp(repositories: Repositories): Promise<FastifyInstance> {
  const app = await buildApp({ config: testConfig, deps: { repositories } });
  app.post('/__test__/login', async (request) => {
    request.session.user = JSON.parse(request.headers['x-test-user'] as string);
    return { ok: true };
  });
  await app.ready();
  openApp = app;
  return app;
}

async function login(app: FastifyInstance, githubUserId = 1, orgId = ORG_A): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/__test__/login',
    headers: {
      'x-test-user': JSON.stringify({
        userId: randomUUID(),
        orgId,
        role: 'owner',
        githubUserId,
        githubLogin: `user-${githubUserId}`,
        githubLogins: [`user-${githubUserId}`],
      }),
    },
  });
  const cookie = res.cookies.find((c) => c.name === 'tently_session');
  if (!cookie) throw new Error('no session cookie set');
  return `${cookie.name}=${cookie.value}`;
}

describe('workspace repository defaults', () => {
  it('401 without a session, 403 for a non-member', async () => {
    const app = await buildTestApp(makeFakes().repositories);
    expect((await app.inject({ method: 'GET', url: URL })).statusCode).toBe(401);
    const cookie = await login(app, 99);
    expect((await app.inject({ method: 'GET', url: URL, headers: { cookie } })).statusCode).toBe(
      403,
    );
  });

  it('a viewer reads the built-in defaults until the workspace saves its own', async () => {
    const app = await buildTestApp(makeFakes().repositories);
    const cookie = await login(app, 3);
    const res = await app.inject({ method: 'GET', url: URL, headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ defaults: BUILT_IN_REPO_DEFAULTS, saved: false });
  });

  it('an owner saves them, scoped to the active workspace', async () => {
    const { repositories, store } = makeFakes();
    const app = await buildTestApp(repositories);
    const cookie = await login(app, 1);
    const res = await app.inject({ method: 'PUT', url: URL, headers: { cookie }, payload: CUSTOM });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ defaults: CUSTOM, saved: true });
    expect(store.get(ORG_A)).toEqual(CUSTOM);
    expect(store.has(ORG_B)).toBe(false);
  });

  it('a member or viewer cannot save them', async () => {
    const { repositories, store } = makeFakes();
    const app = await buildTestApp(repositories);
    for (const user of [2, 3]) {
      const cookie = await login(app, user);
      const res = await app.inject({
        method: 'PUT',
        url: URL,
        headers: { cookie },
        payload: CUSTOM,
      });
      expect(res.statusCode).toBe(403);
    }
    expect(store.size).toBe(0);
  });

  it('rejects custom branch targeting without a pattern, and an out-of-range PR budget', async () => {
    const app = await buildTestApp(makeFakes().repositories);
    const cookie = await login(app, 1);
    for (const payload of [
      { ...CUSTOM, reviewBranchPatterns: [] },
      { ...CUSTOM, prMiningLimit: 0 },
      { ...CUSTOM, reviewTriggerMode: 'sometimes' },
    ]) {
      const res = await app.inject({ method: 'PUT', url: URL, headers: { cookie }, payload });
      expect(res.statusCode).toBe(400);
    }
  });

  it('503 when the store is not wired', async () => {
    const app = await buildTestApp(makeFakes({ withDefaults: false }).repositories);
    const cookie = await login(app, 1);
    expect((await app.inject({ method: 'GET', url: URL, headers: { cookie } })).statusCode).toBe(
      503,
    );
  });
});
