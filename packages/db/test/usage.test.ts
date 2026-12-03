/**
 * Review usage integration tests: recording runs and the usage aggregates.
 * Requires a real Postgres with migrations applied, connected as `tently_app`
 * (RLS enforced).
 */
import { randomUUID } from 'node:crypto';
import { type RecordReviewRunInput, usageWindows } from '@repo/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type DbClient, createClient } from '../src/client.js';
import { PgOrgRepository } from '../src/repositories/org-repository.js';
import { PgRepoRepository } from '../src/repositories/repo-repository.js';
import { PgUsageRepository } from '../src/repositories/usage-repository.js';

let client: DbClient;
let usage: PgUsageRepository;
let orgId: string;
let repoId: string;

const marker = `usage-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const githubRepoId = 9_100_000 + Math.floor(Math.random() * 100_000);

beforeAll(async () => {
  client = createClient();
  usage = new PgUsageRepository(client);
  const org = await new PgOrgRepository(client).create({ name: marker, githubLogin: marker });
  orgId = org.id;
  const repo = await new PgRepoRepository(client).create({
    orgId,
    githubRepoId,
    fullName: `${marker}/app`,
    defaultBranch: 'main',
    installationId: 1,
  });
  repoId = repo.id;
});

afterAll(async () => {
  if (!client) return;
  if (orgId) {
    await client.withOrgScope(orgId, async (tx) => {
      await tx.finding.deleteMany({ where: { orgId } });
      await tx.repo.deleteMany({ where: { orgId } });
      // Cascades to review_runs.
      await tx.org.deleteMany({ where: { id: orgId } });
    });
  }
  await client.close();
});

describe('usage aggregates', () => {
  const now = new Date();
  const OTHER_REPO = randomUUID();
  const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000);
  const daysAgo = (d: number) => new Date(now.getTime() - d * 24 * 60 * 60_000);

  function run(over: Partial<RecordReviewRunInput>): RecordReviewRunInput {
    const finishedAt = over.finishedAt ?? minutesAgo(10);
    return {
      id: randomUUID(),
      orgId,
      repoId,
      githubRepoId,
      repoFullName: `${marker}/app`,
      prNumber: 1,
      headSha: 'sha',
      prTitle: 'Add things',
      prAuthor: 'octo',
      status: 'completed',
      requestedAt: new Date(finishedAt.getTime() - 4 * 60_000),
      startedAt: new Date(finishedAt.getTime() - 3 * 60_000),
      finishedAt,
      findingsCount: 0,
      usage: {
        llmCalls: 5,
        inputTokens: 1000,
        outputTokens: 200,
        cachedInputTokens: 0,
        costUsd: 0.05,
        keySource: 'org',
      },
      ...over,
    };
  }

  beforeAll(async () => {
    const runs = [
      // PR 1: reviewed twice (two pushes), 0.05 + 0.03.
      run({ prNumber: 1, finishedAt: minutesAgo(60) }),
      run({
        prNumber: 1,
        finishedAt: minutesAgo(30),
        usage: { ...run({}).usage!, costUsd: 0.03 },
      }),
      // PR 2: one review on a sandbox: 0.10 + 0.005.
      run({
        prNumber: 2,
        usage: { ...run({}).usage!, costUsd: 0.1 },
        sandbox: { seconds: 180, costUsd: 0.005 },
        prTitle: 'Fix bug',
      }),
      // PR 3: failed attempt then a success.
      run({ prNumber: 3, status: 'failed', findingsCount: null }),
      run({ prNumber: 3 }),
      // Previous window (20 days ago, outside a 7-day window).
      run({ prNumber: 9, finishedAt: daysAgo(20) }),
      // A second repo: PR 50, 0.20.
      run({
        prNumber: 50,
        repoId: OTHER_REPO,
        githubRepoId: githubRepoId + 1,
        repoFullName: `${marker}/other`,
        usage: { ...run({}).usage!, costUsd: 0.2 },
      }),
    ];
    for (const r of runs) await usage.recordRun(r);

    // Two distinct issues on PR 1, one re-posted on the second push.
    await client.withOrgScope(orgId, (tx) =>
      tx.finding.createMany({
        data: [
          finding(1, 'sha-1', 'fp-a', 'HIGH'),
          finding(1, 'sha-2', 'fp-a', 'HIGH'),
          finding(1, 'sha-2', 'fp-b', 'LOW'),
          finding(2, 'sha-1', 'fp-c', 'MEDIUM'),
        ],
      }),
    );
  });

  function finding(prNumber: number, commitSha: string, fingerprint: string, severity: string) {
    return {
      orgId,
      repoId,
      prNumber,
      commitSha,
      fingerprint,
      category: 'REGRESSION',
      severity,
      confidence: 0.9,
      title: fingerprint,
      body: '',
      location: { path: 'a.ts', line: 1 },
    };
  }

  it('recording the same run twice is a no-op', async () => {
    // Long before every window the aggregates below read.
    const r = run({ prNumber: 77, finishedAt: daysAgo(200) });
    await usage.recordRun(r);
    await usage.recordRun(r);
    const count = await client.withOrgScope(orgId, (tx) =>
      tx.reviewRun.count({ where: { orgId, prNumber: 77 } }),
    );
    expect(count).toBe(1);
  });

  it('totals count PRs, reviews, distinct issues, and all-in per-PR cost', async () => {
    const { current } = usageWindows(7, new Date());
    const totals = await usage.totals(orgId, current, { includeCost: true });
    expect(totals).toMatchObject({
      prsReviewed: 4,
      reviews: 5,
      failedReviews: 1,
      issues: 3,
      highSeverityIssues: 1,
      medianTimeToReviewMs: 4 * 60_000,
    });
    // Per PR, all-in, completed reviews only: PR1 0.08, PR2 0.105 (model +
    // sandbox), PR3 0.05 (its failed attempt isn't counted), PR50 0.20 → median
    // of the middle two.
    expect(totals.medianCostPerPrUsd).toBeCloseTo(0.0925, 6);
    expect(totals.totalCostUsd).toBeCloseTo(0.435, 6);
  });

  it('narrows every number to one repository', async () => {
    const { current } = usageWindows(7, new Date());
    const app = { ...current, repoId };
    const other = { ...current, repoId: OTHER_REPO };
    const opts = { includeCost: true };

    expect(await usage.totals(orgId, app, opts)).toMatchObject({
      prsReviewed: 3,
      reviews: 4,
      issues: 3,
    });
    expect((await usage.totals(orgId, app, opts)).totalCostUsd).toBeCloseTo(0.235, 6);
    expect(await usage.totals(orgId, other, opts)).toMatchObject({
      prsReviewed: 1,
      reviews: 1,
      issues: 0,
    });
    const days = await usage.daily(orgId, other, opts);
    expect(days.reduce((n, d) => n + d.reviews, 0)).toBe(1);
    const prs = await usage.listPrs(orgId, other, { limit: 25 }, opts);
    expect(prs.items.map((p) => p.prNumber)).toEqual([50]);
  });

  it('hides every dollar figure when cost is not visible', async () => {
    const { current } = usageWindows(7, new Date());
    const totals = await usage.totals(orgId, current, { includeCost: false });
    expect(totals.medianCostPerPrUsd).toBeNull();
    expect(totals.totalCostUsd).toBeNull();
    const days = await usage.daily(orgId, current, { includeCost: false });
    expect(days.every((d) => d.costUsd === null)).toBe(true);
  });

  it('daily series is zero-filled and sums to the totals', async () => {
    const { current } = usageWindows(7, new Date());
    const days = await usage.daily(orgId, current, { includeCost: true });
    expect(days).toHaveLength(7);
    expect(days.reduce((n, d) => n + d.reviews, 0)).toBe(5);
    expect(days.reduce((n, d) => n + d.issues, 0)).toBe(3);
    // The daily all-in cost (model + sandbox) sums to the window total.
    expect(days.reduce((n, d) => n + (d.costUsd ?? 0), 0)).toBeCloseTo(0.435, 6);
    expect(days.at(-1)?.date).toBe(new Date().toISOString().slice(0, 10));
  });

  it('per-repo and per-PR breakdowns', async () => {
    const { current } = usageWindows(7, new Date());
    const repos = await usage.byRepo(orgId, current, { includeCost: true });
    expect(repos).toHaveLength(2);
    expect(repos[0]).toMatchObject({ repoId, prsReviewed: 3, reviews: 4, issues: 3 });
    expect(repos[1]).toMatchObject({ repoId: OTHER_REPO, reviews: 1, issues: 0 });

    const page1 = await usage.listPrs(orgId, current, { limit: 2 }, { includeCost: true });
    expect(page1.items).toHaveLength(2);
    expect(page1.nextCursor).toBeDefined();
    const page2 = await usage.listPrs(
      orgId,
      current,
      { limit: 2, cursor: page1.nextCursor },
      { includeCost: true },
    );
    const page3 = page2.nextCursor
      ? await usage.listPrs(
          orgId,
          current,
          { limit: 2, cursor: page2.nextCursor },
          { includeCost: true },
        )
      : { items: [] };
    const all = [...page1.items, ...page2.items, ...page3.items];
    expect(all.map((p) => p.prNumber).sort((a, b) => a - b)).toEqual([1, 2, 3, 50]);
    const pr1 = all.find((p) => p.prNumber === 1)!;
    expect(pr1).toMatchObject({ reviews: 2, issues: 2, prTitle: 'Add things' });
    expect(pr1.costUsd).toBeCloseTo(0.08, 6);
    // A failed attempt shows as a failure on the PR, never as cost.
    const pr3 = all.find((p) => p.prNumber === 3)!;
    expect(pr3).toMatchObject({ reviews: 1, failedReviews: 1 });
    expect(pr3.costUsd).toBeCloseTo(0.05, 6);
  });
});
