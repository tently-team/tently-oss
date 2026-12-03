/**
 * Index a repo because a review or mention is waiting on it — the first
 * `@tently` mention on a mention-only repo, the first PR on a repo that was never
 * indexed, or a repo whose last index failed over an hour ago. Shared by
 * `review-pr` and `mention`.
 *
 * The index is queued ahead of background indexes (`INDEX_PRIORITY.onDemand`).
 * When one is already queued for the repo — in the background, possibly spaced
 * out to start later — the queue raises that one instead (its singleton key).
 */
import type { IndexStateRepository, JobQueue, Repo, RepoIndexState } from '@repo/core';
import {
  INDEX_PRIORITY,
  INDEX_REPO_RETRY,
  JOB_NAMES,
  indexJobExpireSeconds,
  indexRepoJobSchema,
  indexRepoSingletonKey,
} from '@repo/core';

/**
 * An INDEXING row older than this is an index that died (worker killed, job
 * purged): a live one ticks its progress — which bumps `updatedAt` — every few
 * seconds, and no index runs this long without a tick.
 */
export const STALE_INDEXING_MS = 60 * 60_000;

/**
 * How long after an index failed a review or mention leaves it failed instead
 * of running it again. A failure that repeats (a timeout on a huge repo, a
 * refused prompt) would otherwise re-mine the repo on every push.
 */
export const FAILED_INDEX_COOLDOWN_MS = 60 * 60_000;

/**
 * Whether the repo has a decision store a review or answer can use: READY, or
 * indexed before (re-indexing, waiting to re-index, or a re-index that failed).
 * Not when Tently lost access to it.
 */
export function hasUsableIndex(state: RepoIndexState | null): boolean {
  if (!state || state.status === 'DISCONNECTED') return false;
  return state.status === 'READY' || state.lastIndexedSha !== null;
}

/** The repo's last index failed less than {@link FAILED_INDEX_COOLDOWN_MS} ago. */
export function failedRecently(state: RepoIndexState | null, now: number = Date.now()): boolean {
  return state?.status === 'FAILED' && now - state.updatedAt.getTime() < FAILED_INDEX_COOLDOWN_MS;
}

export interface OnDemandIndexDeps {
  jobs: Pick<JobQueue, 'enqueue'>;
  indexState: Pick<IndexStateRepository, 'ensure' | 'update'>;
}

/**
 * Make sure an index of `repo` is running or queued at on-demand priority.
 * Returns false when it can't be indexed at all (no installation recorded).
 */
export async function requestOnDemandIndex(
  deps: OnDemandIndexDeps,
  repo: Pick<
    Repo,
    'id' | 'orgId' | 'installationId' | 'fullName' | 'defaultBranch' | 'prMiningLimit'
  >,
  state: RepoIndexState | null,
): Promise<boolean> {
  if (repo.installationId === null) return false;
  const running =
    state?.status === 'INDEXING' && Date.now() - state.updatedAt.getTime() < STALE_INDEXING_MS;
  if (running) return true;
  await deps.indexState.ensure(repo.orgId, repo.id);
  if (state?.status === 'FAILED') {
    await deps.indexState.update(repo.orgId, repo.id, { status: 'PENDING', error: null });
  }
  await deps.jobs.enqueue(
    JOB_NAMES.indexRepo,
    indexRepoJobSchema.parse({
      orgId: repo.orgId,
      repoId: repo.id,
      installationId: repo.installationId,
      fullName: repo.fullName,
      defaultBranch: repo.defaultBranch,
      prMiningLimit: repo.prMiningLimit,
      trigger: 'on_demand',
    }),
    {
      ...INDEX_REPO_RETRY,
      priority: INDEX_PRIORITY.onDemand,
      expireInSeconds: indexJobExpireSeconds(repo.prMiningLimit),
      singletonKey: indexRepoSingletonKey(repo.id),
    },
  );
  return true;
}

/** Seconds until a waiting review or mention looks again: the base plus up to 15s of jitter. */
export function indexWaitDelaySeconds(baseSeconds: number): number {
  return baseSeconds + Math.floor(Math.random() * 16);
}
