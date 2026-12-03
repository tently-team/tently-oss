import {
  BACKGROUND_INDEX_SPACING_SECONDS,
  type EnqueueOptions,
  INDEX_PRIORITY,
  INDEX_REPO_RETRY,
  type IndexRepoJob,
  JOB_NAMES,
  type JobQueue,
  type Repo,
  type RepoIndexState,
  indexJobExpireSeconds,
  indexRepoJobSchema,
  indexRepoSingletonKey,
} from '@repo/core';
import type { Repositories } from '../plugins/db.js';

/**
 * Repos in name order, ignoring case — the one order the dashboard lists them
 * in and the API turns them on in, so "the first N" is the same N everywhere.
 */
export function byFullName(a: Pick<Repo, 'fullName'>, b: Pick<Repo, 'fullName'>): number {
  return a.fullName.localeCompare(b.fullName, undefined, { sensitivity: 'base' });
}

/** Why a repo wasn't turned on. */
export type ActivationSkip =
  | 'not_connected'
  /** Never indexed: indexing it is its own step (`POST /v1/repos/:id/reindex` with `enable`). */
  | 'not_indexed';

export interface ActivationResult {
  id: string;
  enabled: boolean;
  /** An index was queued for it. */
  indexing: boolean;
  skipped?: ActivationSkip;
}

/** The index job for a repo, and its queue options — on demand (someone clicked) or background. */
export function indexJobFor(
  repo: Pick<
    Repo,
    'id' | 'orgId' | 'installationId' | 'fullName' | 'defaultBranch' | 'prMiningLimit'
  >,
  opts: { onDemand: boolean; startAfterSeconds?: number; prMiningLimit?: number },
): { data: IndexRepoJob; options: EnqueueOptions } {
  const prMiningLimit = opts.prMiningLimit ?? repo.prMiningLimit;
  return {
    data: indexRepoJobSchema.parse({
      orgId: repo.orgId,
      repoId: repo.id,
      installationId: repo.installationId,
      fullName: repo.fullName,
      defaultBranch: repo.defaultBranch,
      prMiningLimit,
      ...(opts.onDemand ? { trigger: 'on_demand' } : {}),
    }),
    options: {
      ...INDEX_REPO_RETRY,
      ...(opts.onDemand ? { priority: INDEX_PRIORITY.onDemand } : {}),
      ...(opts.startAfterSeconds === undefined
        ? {}
        : { startAfterSeconds: opts.startAfterSeconds }),
      // Above the mine's wall-clock, so pg-boss doesn't reclaim a large index.
      expireInSeconds: indexJobExpireSeconds(prMiningLimit),
      // One index per repo at a time.
      singletonKey: indexRepoSingletonKey(repo.id),
    },
  };
}

/** Whether the repo has a decision store (READY, or indexed before). */
export function indexed(state: RepoIndexState | undefined): boolean {
  return state?.status === 'READY' || (state?.lastIndexedSha ?? null) !== null;
}

/**
 * Whether the repo's first index is still its own step (the one that asks for
 * its review mode): never indexed (no `lastIndexedSha`), no index ready or
 * running, and either no index state at all or switched off. The dashboard
 * applies the same rule.
 */
export function needsFirstIndex(
  repo: Pick<Repo, 'enabled'>,
  state: RepoIndexState | undefined,
): boolean {
  if (state?.lastIndexedSha) return false;
  if (state?.status === 'READY' || state?.status === 'INDEXING') return false;
  return state === undefined || !repo.enabled;
}

/**
 * Turn repos on. A repo that reviews on its own (or every one, when `index` is
 * set — onboarding: the owner picked these to index) and has no index yet is
 * queued a background index, spaced `BACKGROUND_INDEX_SPACING_SECONDS` apart. A
 * mention-only repo with no index is only switched on: it is indexed on its
 * first mention.
 */
export async function turnReposOn(
  deps: { repositories: Repositories; jobs: JobQueue },
  orgId: string,
  repos: readonly Repo[],
  opts: { index?: boolean } = {},
): Promise<ActivationResult[]> {
  const { repositories, jobs } = deps;
  const states = new Map(
    (await repositories.indexState.listByOrg(orgId)).map((s) => [s.repoId, s]),
  );
  const results: ActivationResult[] = [];
  let queued = 0;
  for (const repo of repos) {
    if (repo.installationId === null) {
      results.push({
        id: repo.id,
        enabled: repo.enabled,
        indexing: false,
        skipped: 'not_connected',
      });
      continue;
    }
    await repositories.repos.setEnabled(orgId, [repo.id], true);
    const state = states.get(repo.id);
    const wantsIndex = opts.index === true || repo.reviewTriggerMode !== 'manual';
    let indexing = false;
    // Indexing right now: leave it. PENDING is queued again — a repo turned off
    // lost its queued job, and if one is still there the singleton key dedupes.
    if (wantsIndex && !indexed(state) && state?.status !== 'INDEXING') {
      await repositories.indexState.ensure(orgId, repo.id);
      const { data, options } = indexJobFor(repo, {
        onDemand: false,
        startAfterSeconds: queued * BACKGROUND_INDEX_SPACING_SECONDS,
      });
      await jobs.enqueue(JOB_NAMES.indexRepo, data, options);
      queued++;
      indexing = true;
    }
    results.push({ id: repo.id, enabled: true, indexing });
  }
  return results;
}

/**
 * Turn repos off: nothing runs on them any more and their queued jobs (index,
 * review, mining) are dropped. Their decisions stay. An index that was only
 * waiting in the queue is undone with its job: an indexed repo shows its index
 * again (READY), a never-indexed one "not indexed".
 */
export async function turnReposOff(
  deps: { repositories: Repositories; jobs: JobQueue },
  orgId: string,
  repos: readonly Repo[],
): Promise<ActivationResult[]> {
  const { repositories, jobs } = deps;
  await repositories.repos.setEnabled(
    orgId,
    repos.map((r) => r.id),
    false,
  );
  const ids = new Set(repos.map((r) => r.id));
  const states = new Map(
    (await repositories.indexState.listByOrg(orgId))
      .filter((s) => ids.has(s.repoId))
      .map((s) => [s.repoId, s]),
  );
  const waiting = [...states.values()].filter((s) => s.status === 'PENDING');
  for (const repo of repos) await jobs.purgeForRepo(repo.id);
  for (const state of waiting) {
    if (state.lastIndexedSha) {
      await repositories.indexState.update(orgId, state.repoId, { status: 'READY', error: null });
    } else {
      await repositories.indexState.reset(orgId, state.repoId);
    }
  }
  return repos.map((r) => ({ id: r.id, enabled: false, indexing: false }));
}
