/**
 * Ops: clean up a workspace's repo index states after an indexing storm — the
 * stale PENDING rows of cancelled indexes and the FAILED ones a rate limit left.
 *
 *   pnpm --filter @repo/db repos:reset-index <org-id | github-login>
 *     [--mode manual|on_open|on_open_and_commit] [--cancel-queued] [--retry-failed]
 *     [--verbose] [--apply]
 *
 * Dry run unless `--apply`: prints what it would do per repo, and how many it
 * leaves alone and why (`--verbose` lists those too).
 *
 * - **Never indexed** (PENDING/FAILED with no indexed commit): its state row is
 *   deleted, so it reads "Not indexed" and is indexed when first needed (a
 *   mention, or its first PR). With `--retry-failed`, a FAILED one whose repo
 *   reviews on its own is queued again instead, in the background, spaced out.
 * - **Indexed before** but left FAILED, or PENDING with no index queued (a
 *   cancelled re-index): back to READY — its decisions are there.
 * - An **INDEXING** row untouched for {@link STALE_INDEXING_MS} with no index
 *   running is a dead index, treated like FAILED.
 * - Left alone: a repo with an index queued or running, READY, DISCONNECTED,
 *   a live INDEXING, or no row.
 *
 * `--mode` first sets every repo's review trigger (e.g. `manual` before a
 * customer re-grants a whole org, so their PRs don't each start an index).
 * `--cancel-queued` first deletes queued background index jobs (priority 0 —
 * nobody is waiting on them); on-demand and running ones stay.
 *
 * Connects as the app role (`DATABASE_URL`), like `usage:set-bonus`.
 */
import {
  BACKGROUND_INDEX_SPACING_SECONDS,
  INDEX_REPO_RETRY,
  JOB_NAMES,
  type Repo,
  type RepoIndexState,
  type ReviewTriggerMode,
  indexJobExpireSeconds,
  indexRepoJobSchema,
  indexRepoSingletonKey,
  reviewTriggerModeSchema,
} from '@repo/core';
import { createClient } from './client.js';
import { PgBossJobQueue } from './jobs/pg-boss-queue.js';
import { PgIndexStateRepository } from './repositories/index-state-repository.js';
import { PgOrgRepository } from './repositories/org-repository.js';
import { PgRepoRepository } from './repositories/repo-repository.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type IndexResetAction = 'reset' | 'restore' | 'retry' | 'leave';

export interface IndexResetDecision {
  action: IndexResetAction;
  /** Why — shown per repo, and counted for the ones left alone. */
  reason: string;
}

/**
 * An INDEXING row this old is an index that died (its job was cancelled or the
 * worker was killed): a live index ticks its progress, which bumps `updatedAt`,
 * every few seconds.
 */
export const STALE_INDEXING_MS = 3 * 60 * 60_000;

/**
 * What to do with one repo's index state. Pure. `queued`: an index of the repo
 * is queued or running, so its row is live, not stale (and a re-run of this
 * script leaves what it queued alone).
 */
export function indexResetAction(
  repo: Pick<Repo, 'reviewTriggerMode' | 'installationId'>,
  state: Pick<RepoIndexState, 'status' | 'lastIndexedSha' | 'updatedAt'> | null,
  opts: { retryFailed: boolean; queued: boolean; now?: number },
): IndexResetDecision {
  if (!state) return { action: 'leave', reason: 'not indexed (no state)' };
  if (opts.queued) return { action: 'leave', reason: 'index queued or running' };
  if (state.status === 'READY') return { action: 'leave', reason: 'indexed' };
  if (state.status === 'DISCONNECTED') return { action: 'leave', reason: 'disconnected' };
  const now = opts.now ?? Date.now();
  if (state.status === 'INDEXING' && now - state.updatedAt.getTime() <= STALE_INDEXING_MS) {
    return { action: 'leave', reason: 'indexing' };
  }
  // FAILED, PENDING with no index queued, or a dead INDEXING.
  const leftOver = `${state.status} left over`;
  if (state.lastIndexedSha !== null) return { action: 'restore', reason: leftOver };
  const reviewsOnItsOwn = repo.reviewTriggerMode !== 'manual';
  if (
    opts.retryFailed &&
    state.status !== 'PENDING' &&
    reviewsOnItsOwn &&
    repo.installationId !== null
  ) {
    return { action: 'retry', reason: leftOver };
  }
  return { action: 'reset', reason: leftOver };
}

function flagValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const modeArg = flagValue(args, '--mode');
  const target = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--mode');
  const apply = args.includes('--apply');
  const retryFailed = args.includes('--retry-failed');
  const cancelQueued = args.includes('--cancel-queued');
  const verbose = args.includes('--verbose');
  const parsedMode = modeArg === undefined ? null : reviewTriggerModeSchema.safeParse(modeArg);
  if (!target || (parsedMode && !parsedMode.success)) {
    console.error(
      'usage: repos:reset-index <org-id | github-login> [--mode manual|on_open|on_open_and_commit] ' +
        '[--cancel-queued] [--retry-failed] [--verbose] [--apply]',
    );
    process.exit(2);
  }
  const mode: ReviewTriggerMode | null = parsedMode?.success ? parsedMode.data : null;

  const client = createClient();
  const queue = new PgBossJobQueue();
  try {
    const orgs = new PgOrgRepository(client);
    const org = UUID.test(target)
      ? await orgs.findById(target)
      : await orgs.findByGithubLogin(target);
    if (!org) {
      console.error(`no workspace found for "${target}"`);
      process.exit(1);
    }
    const repoRepo = new PgRepoRepository(client);
    const indexState = new PgIndexStateRepository(client);
    console.log(`${org.name} (${org.id})${apply ? '' : ' — DRY RUN'}`);

    let repos = await repoRepo.listByOrg(org.id);
    if (mode) {
      const changing = repos.filter((r) => r.reviewTriggerMode !== mode).length;
      if (apply && changing > 0) {
        await client.withOrgScope(org.id, (tx) =>
          tx.repo.updateMany({
            where: { orgId: org.id, reviewTriggerMode: { not: mode } },
            data: { reviewTriggerMode: mode },
          }),
        );
        repos = await repoRepo.listByOrg(org.id);
      } else {
        repos = repos.map((r) => ({ ...r, reviewTriggerMode: mode }));
      }
      console.log(`  review mode → ${mode} on ${changing} of ${repos.length} repos`);
    }

    const plan: Array<{ repo: Repo; state: RepoIndexState | null } & IndexResetDecision> = [];
    let cancelled = 0;
    for (const repo of repos) {
      const jobs = await queue.indexJobsFor(repo.id);
      if (cancelQueued && jobs.background > 0) {
        cancelled += apply ? await queue.cancelBackgroundIndexes(repo.id) : jobs.background;
      }
      const queued = jobs.other > 0 || (!cancelQueued && jobs.background > 0);
      const state = await indexState.get(org.id, repo.id);
      plan.push({ repo, state, ...indexResetAction(repo, state, { retryFailed, queued }) });
    }
    plan.sort((a, b) => a.repo.fullName.localeCompare(b.repo.fullName));
    if (cancelQueued) console.log(`  cancel ${cancelled} queued background index jobs`);

    const counts: Record<IndexResetAction, number> = { reset: 0, restore: 0, retry: 0, leave: 0 };
    const leftAlone = new Map<string, number>();
    for (const { repo, state, action, reason } of plan) {
      counts[action]++;
      if (action === 'leave') leftAlone.set(reason, (leftAlone.get(reason) ?? 0) + 1);
      if (action === 'leave' && !verbose) continue;
      console.log(
        `  ${action.padEnd(7)} ${repo.fullName}  (${state?.status ?? 'no state'}, ${repo.reviewTriggerMode}: ${reason})`,
      );
    }
    console.log(
      `  → reset ${counts.reset} to "not indexed", restore ${counts.restore} to READY, ` +
        `retry ${counts.retry}, leave ${counts.leave}`,
    );
    for (const [reason, n] of [...leftAlone].sort((a, b) => b[1] - a[1])) {
      console.log(`      ${n} left alone: ${reason}`);
    }
    if (!apply) {
      console.log('Nothing changed. Re-run with --apply to do it.');
      return;
    }

    if (counts.retry > 0) await queue.start();
    let retried = 0;
    for (const { repo, action } of plan) {
      if (action === 'reset') {
        // Nothing is queued for it (or it wouldn't be reset): just drop the row.
        await indexState.reset(org.id, repo.id);
      } else if (action === 'restore') {
        await indexState.update(org.id, repo.id, { status: 'READY', error: null, progress: null });
      } else if (action === 'retry' && repo.installationId !== null) {
        await indexState.update(org.id, repo.id, {
          status: 'PENDING',
          error: null,
          progress: null,
        });
        await queue.enqueue(
          JOB_NAMES.indexRepo,
          indexRepoJobSchema.parse({
            orgId: org.id,
            repoId: repo.id,
            installationId: repo.installationId,
            fullName: repo.fullName,
            defaultBranch: repo.defaultBranch,
            prMiningLimit: repo.prMiningLimit,
          }),
          {
            ...INDEX_REPO_RETRY,
            startAfterSeconds: retried * BACKGROUND_INDEX_SPACING_SECONDS,
            expireInSeconds: indexJobExpireSeconds(repo.prMiningLimit),
            singletonKey: indexRepoSingletonKey(repo.id),
          },
        );
        retried++;
      }
    }
    console.log('Done.');
  } finally {
    await queue.stop();
    await client.close();
  }
}

// Run only as a script, never on import (the unit test imports the pure part).
if (process.argv[1]?.endsWith('reset-repo-indexes.ts')) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
