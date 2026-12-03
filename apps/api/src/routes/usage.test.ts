import { randomUUID } from 'node:crypto';
import type { Role, UsageQueryOptions, UsageTotals } from '@repo/core';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import type { Repositories } from '../plugins/db.js';

const ORG = '00000000-0000-0000-0000-00000000000a';
const REPO = '00000000-0000-0000-0000-0000000000b1';

/** githubUserId → role. Anyone else is a non-member. */
const ROLES: Record<number, Role> = { 1: 'owner', 3: 'viewer' };

function totals(cost: boolean): UsageTotals {
  return {
    prsReviewed: 3,
    reviews: 5,
    failedReviews: 1,
    issues: 4,
    highSeverityIssues: 1,
    medianTimeToReviewMs: 240_000,
    p90TimeToReviewMs: 600_000,
    medianCostPerPrUsd: cost ? 0.08 : null,
    p90CostPerPrUsd: cost ? 0.12 : null,
    totalCostUsd: cost ? 0.3 : null,
  };
}

function makeFakes() {
  const usage = {
    totals: vi.fn(async (_org: string, _w: unknown, q: UsageQueryOptions) => totals(q.includeCost)),
    daily: vi.fn(async () => [
      {
        date: '2026-10-11',
        reviews: 5,
        failed: 1,
        issues: 4,
        highSeverityIssues: 1,
        costUsd: null,
      },
    ]),
    byRepo: vi.fn(async () => []),
    listPrs: vi.fn(async () => ({
      items: [
        {
          repoId: REPO,
          repoFullName: 'acme/app',
          prNumber: 12,
          prTitle: 'Fix login',
          prAuthor: 'octo',
          reviews: 2,
          failedReviews: 0,
          issues: 1,
          lastReviewedAt: new Date('2026-10-11T08:00:00Z'),
          costUsd: null,
        },
      ],
      nextCursor: 'next',
    })),
  };
  const repositories = {
    usage,
    memberships: {
      async findForUser(orgId: string, githubUserId: number) {
        const role = ROLES[githubUserId];
        return role
          ? { id: randomUUID(), orgId, githubUserId, githubLogin: 'x', role, createdAt: new Date() }
          : null;
      },
    },
  } as unknown as Repositories;
  return { repositories, usage };
}

let openApp: FastifyInstance | null = null;
afterEach(async () => {
  if (openApp) {
    await openApp.close();
    openApp = null;
  }
});

async function buildTestApp(
  repositories: Repositories,
  env: Record<string, string> = {},
): Promise<FastifyInstance> {
  const app = await buildApp({
    config: loadConfig({
      NODE_ENV: 'test',
      SESSION_SECRET: 'test-session-secret-at-least-32-chars-long',
      ...env,
    }),
    deps: {
      repositories,
      getModel: () => {
        throw new Error('not used');
      },
    },
  });
  app.post('/__test__/login', async (request) => {
    request.session.user = JSON.parse(request.headers['x-test-user'] as string);
    return { ok: true };
  });
  await app.ready();
  openApp = app;
  return app;
}

async function login(app: FastifyInstance, githubUserId: number): Promise<string> {
  const user = {
    userId: randomUUID(),
    orgId: ORG,
    role: ROLES[githubUserId] ?? 'viewer',
    githubUserId,
    githubLogin: `user-${githubUserId}`,
    githubLogins: [`user-${githubUserId}`],
  };
  const res = await app.inject({
    method: 'POST',
    url: '/__test__/login',
    headers: { 'x-test-user': JSON.stringify(user) },
  });
  const cookie = res.cookies.find((c) => c.name === 'tently_session');
  if (!cookie) throw new Error('no session cookie set');
  return `${cookie.name}=${cookie.value}`;
}

describe('GET /v1/usage', () => {
  it('401 without a session, 403 for a non-member', async () => {
    const app = await buildTestApp(makeFakes().repositories);
    expect((await app.inject({ method: 'GET', url: '/v1/usage' })).statusCode).toBe(401);
    const cookie = await login(app, 99);
    const res = await app.inject({ method: 'GET', url: '/v1/usage', headers: { cookie } });
    expect(res.statusCode).toBe(403);
  });

  it('a viewer reads the page, all-in cost included by default', async () => {
    const { repositories, usage } = makeFakes();
    const app = await buildTestApp(repositories);
    const cookie = await login(app, 3);
    const res = await app.inject({ method: 'GET', url: '/v1/usage?days=7', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      windowDays: 7,
      repoId: null,
      costVisible: true,
      current: { reviews: 5, medianCostPerPrUsd: 0.08, totalCostUsd: 0.3 },
    });
    // Current and previous windows, workspace-wide, scoped to the session's org.
    expect(usage.totals).toHaveBeenCalledTimes(2);
    expect(usage.totals.mock.calls[0]![0]).toBe(ORG);
    expect(usage.totals.mock.calls[0]![2]).toEqual({ includeCost: true });
    expect((usage.totals.mock.calls[0]![1] as { repoId?: string }).repoId).toBeUndefined();
    expect(usage.byRepo).toHaveBeenCalledOnce();
    expect(res.json()).not.toHaveProperty('allowance');
    expect(res.json().current).not.toHaveProperty('skippedReviews');
  });

  it('USAGE_COST_VISIBILITY=none nulls cost server-side', async () => {
    const { repositories, usage } = makeFakes();
    const app = await buildTestApp(repositories, { USAGE_COST_VISIBILITY: 'none' });
    const cookie = await login(app, 1);
    const res = await app.inject({ method: 'GET', url: '/v1/usage', headers: { cookie } });
    expect(res.json()).toMatchObject({
      windowDays: 30,
      costVisible: false,
      current: { medianCostPerPrUsd: null, totalCostUsd: null },
    });
    for (const call of usage.totals.mock.calls) expect(call[2]).toEqual({ includeCost: false });
  });

  it('narrows to one repository', async () => {
    const { repositories, usage } = makeFakes();
    const app = await buildTestApp(repositories);
    const cookie = await login(app, 3);
    const res = await app.inject({
      method: 'GET',
      url: `/v1/usage?repoId=${REPO}`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ repoId: REPO, byRepo: [] });
    for (const call of [...usage.totals.mock.calls, ...usage.daily.mock.calls]) {
      expect((call[1] as { repoId?: string }).repoId).toBe(REPO);
    }
    expect(usage.byRepo).not.toHaveBeenCalled();
  });

  it('rejects a window other than 7/30/90 days', async () => {
    const app = await buildTestApp(makeFakes().repositories);
    const cookie = await login(app, 1);
    const res = await app.inject({ method: 'GET', url: '/v1/usage?days=14', headers: { cookie } });
    expect(res.statusCode).toBe(400);
  });
});

describe('GET /v1/usage/prs', () => {
  it('passes the window, cursor and page size through, scoped to the workspace', async () => {
    const { repositories, usage } = makeFakes();
    const app = await buildTestApp(repositories);
    const cookie = await login(app, 3);
    const res = await app.inject({
      method: 'GET',
      url: `/v1/usage/prs?days=90&cursor=abc&limit=10&repoId=${REPO}`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ nextCursor: 'next', items: [{ prNumber: 12 }] });
    const [orgId, window, page, opts] = usage.listPrs.mock.calls[0]! as unknown as [
      string,
      { repoId?: string },
      { cursor?: string; limit: number },
      UsageQueryOptions,
    ];
    expect(orgId).toBe(ORG);
    expect(window.repoId).toBe(REPO);
    expect(page).toEqual({ cursor: 'abc', limit: 10 });
    expect(opts).toEqual({ includeCost: true });
  });
});
