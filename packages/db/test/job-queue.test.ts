/**
 * pg-boss queue policy: `index-repo` must actually dedupe on `singletonKey`.
 * pg-boss only enforces it on `short`/`singleton`/`stately` queues; on the
 * default `standard` queue a second send with the same key is simply inserted.
 * Runs as the owner (pg-boss creates its own schema on first start).
 */
import { randomUUID } from 'node:crypto';
import { JOB_NAMES, indexRepoSingletonKey } from '@repo/core';
import PgBoss from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgBossJobQueue } from '../src/jobs/pg-boss-queue.js';

const connectionString = process.env.DATABASE_URL_OWNER ?? process.env.DATABASE_URL;
let queue: PgBossJobQueue;
let boss: PgBoss;

beforeAll(async () => {
  // A queue created before the policy existed, as in production.
  boss = new PgBoss(connectionString as string);
  await boss.start();
  if (!(await boss.getQueue(JOB_NAMES.indexRepo))) await boss.createQueue(JOB_NAMES.indexRepo);
  await boss.updateQueue(JOB_NAMES.indexRepo, { name: JOB_NAMES.indexRepo, policy: 'standard' });

  queue = new PgBossJobQueue({ connectionString });
  await queue.start();
});

afterAll(async () => {
  await queue?.stop();
  await boss?.stop({ graceful: false });
});

describe('index-repo queue', () => {
  it('moves an existing queue to the stately policy', async () => {
    const repoId = randomUUID();
    await queue.enqueue(
      JOB_NAMES.indexRepo,
      { repoId },
      { singletonKey: indexRepoSingletonKey(repoId) },
    );
    expect((await boss.getQueue(JOB_NAMES.indexRepo))?.policy).toBe('stately');
    await queue.purgeForRepo(repoId);
  });

  it('collapses a second queued index of the same repo, but not of another repo', async () => {
    const repoId = randomUUID();
    const key = indexRepoSingletonKey(repoId);
    const later = { singletonKey: key, startAfterSeconds: 3_600 };
    const first = await queue.enqueue(JOB_NAMES.indexRepo, { repoId }, later);
    const duplicate = await queue.enqueue(JOB_NAMES.indexRepo, { repoId }, later);
    const other = randomUUID();
    const another = await queue.enqueue(
      JOB_NAMES.indexRepo,
      { repoId: other },
      { singletonKey: indexRepoSingletonKey(other), startAfterSeconds: 3_600 },
    );
    expect(first).toEqual(expect.any(String));
    expect(duplicate).toBeNull();
    expect(another).toEqual(expect.any(String));
    await queue.purgeForRepo(repoId);
    await queue.purgeForRepo(other);
  });

  it('accepts a deferral sent by the active index of the same repo', async () => {
    // The rate-limited index re-queues itself while it is still `active`:
    // stately allows one job per key *per state*, so the `created` deferral lands.
    const repoId = randomUUID();
    const key = indexRepoSingletonKey(repoId);
    const running = await queue.enqueue(JOB_NAMES.indexRepo, { repoId }, { singletonKey: key });
    const [fetched] = (await boss.fetch(JOB_NAMES.indexRepo)) ?? [];
    expect(fetched?.id).toBe(running);
    expect((await boss.getJobById(JOB_NAMES.indexRepo, running as string))?.state).toBe('active');

    const deferred = await queue.enqueue(
      JOB_NAMES.indexRepo,
      { repoId, rateLimitDeferrals: 1 },
      { singletonKey: key, startAfterSeconds: 3_600 },
    );
    expect(deferred).toEqual(expect.any(String));
    expect(deferred).not.toBe(running);
    await queue.purgeForRepo(repoId);
  });

  it('runs a higher-priority index first', async () => {
    const background = randomUUID();
    const onDemand = randomUUID();
    await queue.enqueue(
      JOB_NAMES.indexRepo,
      { repoId: background },
      { singletonKey: indexRepoSingletonKey(background) },
    );
    await queue.enqueue(
      JOB_NAMES.indexRepo,
      { repoId: onDemand },
      { singletonKey: indexRepoSingletonKey(onDemand), priority: 10 },
    );
    const [first] = (await boss.fetch<{ repoId: string }>(JOB_NAMES.indexRepo)) ?? [];
    expect(first?.data.repoId).toBe(onDemand);
    await queue.purgeForRepo(background);
    await queue.purgeForRepo(onDemand);
  });

  it('a deduped on-demand enqueue raises the queued background index and makes it due now', async () => {
    const repoId = randomUUID();
    const key = indexRepoSingletonKey(repoId);
    // Queued in the background, spaced out to start in an hour.
    const queued = await queue.enqueue(
      JOB_NAMES.indexRepo,
      { repoId },
      { singletonKey: key, startAfterSeconds: 3_600 },
    );
    const again = await queue.enqueue(
      JOB_NAMES.indexRepo,
      { repoId, trigger: 'on_demand' },
      { singletonKey: key, priority: 10 },
    );
    expect(again).toBeNull();
    const job = await boss.getJobById(JOB_NAMES.indexRepo, queued as string);
    expect(job?.priority).toBe(10);
    expect(job?.startAfter.getTime()).toBeLessThanOrEqual(Date.now() + 1_000);
    const [fetched] = (await boss.fetch(JOB_NAMES.indexRepo)) ?? [];
    expect(fetched?.id).toBe(queued);
    await queue.purgeForRepo(repoId);
  });

  it('raising an index waiting for GitHub keeps it waiting, and marks it on-demand for good', async () => {
    const repoId = randomUUID();
    const key = indexRepoSingletonKey(repoId);
    // A background index that found the budget empty and re-queued itself.
    const waiting = await queue.enqueue(
      JOB_NAMES.indexRepo,
      { repoId, budgetDeferrals: 3 },
      { singletonKey: key, startAfterSeconds: 1_800 },
    );
    // A review waiting on the repo asks for it, minute after minute.
    for (let i = 0; i < 3; i++) {
      await queue.enqueue(
        JOB_NAMES.indexRepo,
        { repoId, trigger: 'on_demand' },
        { singletonKey: key, priority: 10 },
      );
    }
    const job = await boss.getJobById(JOB_NAMES.indexRepo, waiting as string);
    expect(job?.priority).toBe(10);
    expect(job?.startAfter.getTime()).toBeGreaterThan(Date.now() + 1_700_000);
    // Its next wait re-queues with this data, so it keeps priority 10.
    expect(job?.data).toMatchObject({ repoId, budgetDeferrals: 3, trigger: 'on_demand' });
    await queue.purgeForRepo(repoId);
  });

  it('leaves an already on-demand index waiting out a rate limit where it is', async () => {
    const repoId = randomUUID();
    const key = indexRepoSingletonKey(repoId);
    const waiting = await queue.enqueue(
      JOB_NAMES.indexRepo,
      { repoId },
      { singletonKey: key, priority: 10, startAfterSeconds: 1_800 },
    );
    await queue.enqueue(JOB_NAMES.indexRepo, { repoId }, { singletonKey: key, priority: 10 });
    const job = await boss.getJobById(JOB_NAMES.indexRepo, waiting as string);
    expect(job?.startAfter.getTime()).toBeGreaterThan(Date.now() + 1_700_000);
    await queue.purgeForRepo(repoId);
  });

  it('deferredIndexStarts reports when an index that put itself off is due, and only those', async () => {
    const deferred = randomUUID();
    const plain = randomUUID();
    await queue.enqueue(
      JOB_NAMES.indexRepo,
      { repoId: deferred, rateLimitDeferrals: 1 },
      { singletonKey: indexRepoSingletonKey(deferred), startAfterSeconds: 1_800 },
    );
    // Queued for later by someone else (not the indexer's own wait): no deferral.
    await queue.enqueue(
      JOB_NAMES.indexRepo,
      { repoId: plain },
      { singletonKey: indexRepoSingletonKey(plain), startAfterSeconds: 1_800 },
    );
    const starts = await queue.deferredIndexStarts([deferred, plain, randomUUID()]);
    expect([...starts.keys()]).toEqual([deferred]);
    expect(starts.get(deferred)!.getTime()).toBeGreaterThan(Date.now() + 1_700_000);
    expect(await queue.deferredIndexStarts([])).toEqual(new Map());
    await queue.purgeForRepo(deferred);
    await queue.purgeForRepo(plain);
  });
});

describe('review-pr queue', () => {
  it('purgeForPr returns the checks of the queued reviews it removed', async () => {
    const repoId = randomUUID();
    const review = (prNumber: number, checkRunId?: number) => ({
      orgId: randomUUID(),
      repoId,
      installationId: 9,
      fullName: 'o/r',
      prNumber,
      headSha: 'abc',
      baseRef: 'main',
      ...(checkRunId === undefined ? {} : { checkRunId }),
    });
    await queue.enqueue(JOB_NAMES.reviewPr, review(1, 41), { startAfterSeconds: 3_600 });
    await queue.enqueue(JOB_NAMES.reviewPr, review(1), { startAfterSeconds: 3_600 });
    await queue.enqueue(JOB_NAMES.reviewPr, review(2, 99), { startAfterSeconds: 3_600 });
    const purged = await queue.purgeForPr(repoId, 1);
    expect(purged).toEqual(
      expect.arrayContaining([
        { installationId: 9, fullName: 'o/r', checkRunId: 41 },
        { installationId: 9, fullName: 'o/r', checkRunId: null },
      ]),
    );
    expect(purged).toHaveLength(2);
    await queue.purgeForRepo(repoId);
  });
});
