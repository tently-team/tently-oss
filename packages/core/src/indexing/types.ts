/**
 * Repo index state — the "have we indexed this repo?" gate and the resumable
 * cursor the mining pipeline advances.
 *
 * A PR that arrives before indexing is `READY` is queued; the reviewer only runs
 * once the decision store for the repo exists. Declared in `core`, implemented
 * in `db`. Org-scoped.
 */

import { z } from 'zod';

/**
 * `DISCONNECTED` is a terminal, non-error state: Tently can no longer reach the
 * repo on GitHub (the App was uninstalled or never had an installation), so
 * indexing can't run. It's set lazily when a user tries to re-index a repo whose
 * installation is gone — distinct from `FAILED` (indexing ran and errored) so the
 * UI can prompt a reconnect rather than a retry.
 */
export type IndexStatus = 'PENDING' | 'INDEXING' | 'READY' | 'FAILED' | 'DISCONNECTED';

/**
 * Ordered phases the indexer moves through while `status` is `INDEXING` — surfaced
 * so the dashboard can show *what* the worker is doing, not a static "Indexing…".
 * Maps 1:1 to the stages in `apps/worker/src/indexer.ts`. Order matters: the UI
 * renders these as a sequence and derives a coarse step index from it.
 *
 * These are the phases the worker **writes**. To retire one, move it to
 * {@link LEGACY_INDEX_PHASES} rather than deleting it — see there for why.
 */
export const INDEX_PHASES = [
  'resolving',
  'scanning_docs',
  'mining_docs',
  'mining_prs',
  'deduping',
  'finalizing',
] as const;

/**
 * Phases no longer written, still **accepted when read**.
 *
 * `progress` is a jsonb column that outlives the worker that wrote it: an index
 * running across a deploy leaves a row stamped with the old worker's phase, and
 * `indexProgressSchema` validates on two read paths (the `/v1/repos` response
 * schema and the `index_status` SSE payload). Dropping a value outright would
 * therefore 500 the repo list for whoever was mid-index at deploy time, until
 * that row happened to be rewritten.
 *
 * `cloning` was retired when the indexer stopped cloning and moved to the GitHub
 * Git-data API; `resolving` replaced it. Keep entries here for at least one
 * deploy cycle past the release that stopped writing them.
 */
export const LEGACY_INDEX_PHASES = ['cloning'] as const;

/** Accepts live *and* legacy phases — reads must tolerate what older workers wrote. */
export const indexPhaseSchema = z.enum([...INDEX_PHASES, ...LEGACY_INDEX_PHASES]);
export type IndexPhase = z.infer<typeof indexPhaseSchema>;

/** The phases the worker may write. Narrower than {@link IndexPhase} on purpose:
 * it makes stamping a retired phase a type error. */
export type LiveIndexPhase = (typeof INDEX_PHASES)[number];

/**
 * A snapshot of where indexing currently is. Persisted on `repo_index_state` and
 * broadcast on the `index_status` channel, so a late page-load and the live SSE
 * feed agree. `current`/`total` are set only for countable phases (`mining_prs`),
 * which drive a determinate bar; other phases are discrete (label + spinner).
 * Structured counts only — never repo contents (ephemeral-source rule).
 */
export const indexProgressSchema = z.object({
  phase: indexPhaseSchema,
  current: z.number().int().nonnegative().nullable(),
  total: z.number().int().nonnegative().nullable(),
});
export type IndexProgress = z.infer<typeof indexProgressSchema>;

export interface RepoIndexState {
  orgId: string;
  repoId: string;
  status: IndexStatus;
  /** Head SHA the current index reflects, null until first index completes. */
  lastIndexedSha: string | null;
  /** Resumable cursor into PR-history mining (e.g. the oldest PR number mined). */
  prMiningCursor: number | null;
  /** Failure detail when status is FAILED. */
  error: string | null;
  /** Current indexing phase while `status === 'INDEXING'`; null otherwise. */
  progress: IndexProgress | null;
  updatedAt: Date;
}

export interface IndexStateRepository {
  get(orgId: string, repoId: string): Promise<RepoIndexState | null>;
  /** Every repo's state in the org, in one read (the repo list). Repos with no row are absent. */
  listByOrg(orgId: string): Promise<RepoIndexState[]>;
  /** Create the row (PENDING) or return the existing one — idempotent on install. */
  ensure(orgId: string, repoId: string): Promise<RepoIndexState>;
  /** Update status/cursor/sha/error/progress. Partial patch; `updatedAt` is set by
   * the impl, which also fires the `index_status` notification. */
  update(
    orgId: string,
    repoId: string,
    patch: Partial<
      Pick<RepoIndexState, 'status' | 'lastIndexedSha' | 'prMiningCursor' | 'error' | 'progress'>
    >,
  ): Promise<RepoIndexState>;
  /** Set just the live phase snapshot (a lightweight `update({ progress })`). Used
   * by the worker to tick phases without touching status/sha. */
  setProgress(orgId: string, repoId: string, progress: IndexProgress | null): Promise<void>;
  /**
   * Delete the row: the repo reads as never indexed (no state) and is indexed
   * when it is first needed. For a repo whose index never completed — a stale
   * PENDING or FAILED row would otherwise show as stuck. Idempotent.
   */
  reset(orgId: string, repoId: string): Promise<void>;
  /**
   * How many of the org's repos other than `exceptRepoId` are INDEXING right now
   * (rows updated within `freshWithinMs`, so a dead index doesn't count). An
   * index checking the installation's GitHub budget reserves room for these.
   */
  countIndexing(orgId: string, exceptRepoId: string, freshWithinMs: number): Promise<number>;
}
