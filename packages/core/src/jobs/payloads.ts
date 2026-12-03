import { z } from 'zod';

/**
 * Job payload schemas — the shared contract between producers (the API webhook
 * receiver, the reviewer) and the worker handlers. zod-first so the same schema
 * validates the enqueue call and types the handler.
 *
 * Every payload carries `orgId` + `repoId` (tenant scope travels with the job)
 * and an `installationId` so the handler can mint a short-lived GitHub token to
 * clone. Job names are the queue keys; keep them in sync with the handlers.
 */

/** Canonical queue names. Producers enqueue against these; the worker registers them. */
export const JOB_NAMES = {
  indexRepo: 'index-repo',
  reviewPr: 'review-pr',
  extractDecisions: 'extract-decisions',
  mention: 'mention',
} as const;

/** Default number of recent merged PRs to mine when the user picks nothing. */
export const DEFAULT_PR_MINING_LIMIT = 100;
/** Hard ceiling on how many merged PRs one index job may mine. */
export const MAX_PR_MINING_LIMIT = 1000;

/**
 * Standard wall-clock budget for an index job (also the worker's default handler
 * timeout). Small mines keep this; large ones scale past it via
 * {@link estimateIndexTimeoutMs}.
 */
export const DEFAULT_INDEX_TIMEOUT_MS = 15 * 60_000;
/** Fixed budget for clone + graph build + markdown mining, before PR mining. */
const INDEX_OVERHEAD_MS = 5 * 60_000;
/** Wall-clock budget per merged PR mined (LLM fetch+extract), before concurrency. */
const PER_PR_BUDGET_MS = 12_000;
/** Assumed PR-mining concurrency; mirrors the worker's `MINING_CONCURRENCY`. */
const INDEX_MINING_CONCURRENCY = 6;

/**
 * Wall-clock an index run needs given how many PRs it will mine: fixed overhead
 * plus the PR-mining batches (limit ÷ concurrency), floored at
 * {@link DEFAULT_INDEX_TIMEOUT_MS} so small mines keep the standard budget.
 *
 * Shared by the worker (its abort-signal deadline) and the API (which derives the
 * pg-boss job-expiration cap from it via {@link indexJobExpireSeconds}) so the two
 * never drift — a large mine that the handler is allowed to run must not be
 * reclaimed out from under it by pg-boss.
 */
export function estimateIndexTimeoutMs(prMiningLimit: number): number {
  const prBatches = Math.ceil(prMiningLimit / INDEX_MINING_CONCURRENCY);
  return Math.max(DEFAULT_INDEX_TIMEOUT_MS, INDEX_OVERHEAD_MS + prBatches * PER_PR_BUDGET_MS);
}

/**
 * pg-boss job-expiration cap (seconds) for an index job: the handler's own
 * wall-clock budget ({@link estimateIndexTimeoutMs}) plus a margin, so pg-boss
 * reclaims/fails the job only *after* the handler's abort-signal deadline — never
 * mid-mine. Without this, pg-boss's default 15-min expiration would kill any mine
 * that legitimately runs longer (a large `prMiningLimit`). Note: raising
 * `WORKER_JOB_TIMEOUT_MS` beyond this estimate reintroduces the gap.
 */
export function indexJobExpireSeconds(prMiningLimit: number): number {
  const MARGIN_S = 120;
  return Math.ceil(estimateIndexTimeoutMs(prMiningLimit) / 1000) + MARGIN_S;
}

/** Index a repo on install: build the graph, mine markdown + PR history → proposed decisions. */
export const indexRepoJobSchema = z.object({
  orgId: z.string().uuid(),
  repoId: z.string().uuid(),
  installationId: z.number().int(),
  /** `owner/name`, for cloning and API calls. */
  fullName: z.string(),
  defaultBranch: z.string(),
  /** How many recent merged PRs to mine. Per-repo; defaulted by the producer. */
  prMiningLimit: z
    .number()
    .int()
    .positive()
    .max(MAX_PR_MINING_LIMIT)
    .default(DEFAULT_PR_MINING_LIMIT),
  /**
   * How many times this index already re-queued itself for GitHub's rate limit
   * to reset (the worker caps it at {@link MAX_INDEX_RATE_LIMIT_DEFERRALS}).
   * Optional: absent on every producer's first enqueue, and an older worker
   * ignores it.
   */
  rateLimitDeferrals: z.number().int().min(0).optional(),
  /**
   * How many times this index waited before starting because the installation's
   * GitHub budget couldn't cover it (capped at {@link MAX_INDEX_BUDGET_DEFERRALS}).
   * Counted apart from {@link rateLimitDeferrals}: a wait before starting spends
   * nothing, so a big backlog can wait its turn for many hours. Optional.
   */
  budgetDeferrals: z.number().int().min(0).optional(),
  /**
   * Why this index runs: `on_demand` when a review or mention is waiting on it
   * (it runs ahead of background indexes, see {@link INDEX_PRIORITY}), else
   * background. Kept across the index's own re-queues. Optional (older producers).
   */
  trigger: z.enum(['on_demand', 'background']).optional(),
});
export type IndexRepoJob = z.infer<typeof indexRepoJobSchema>;

/**
 * Queue priority of an index (higher runs first). A review or mention waiting on
 * a repo's first index must not wait behind another workspace's backlog.
 */
export const INDEX_PRIORITY = { onDemand: 10, background: 0 } as const;

/** The queue priority for an index job's {@link IndexRepoJob.trigger}. */
export function indexPriority(trigger: IndexRepoJob['trigger']): number {
  return trigger === 'on_demand' ? INDEX_PRIORITY.onDemand : INDEX_PRIORITY.background;
}

/**
 * Times an index waits for the installation's GitHub budget before failing.
 * Each wait is at most an hour, so ~2 days: an org's backlog drains at what its
 * budget allows instead of failing after a few hours.
 */
export const MAX_INDEX_BUDGET_DEFERRALS = 48;

/**
 * Times an index waits out a GitHub rate limit before failing. Each wait is at
 * most an hour (the limit's window), so this bounds a stuck index to ~6h.
 */
export const MAX_INDEX_RATE_LIMIT_DEFERRALS = 6;

/** Retry policy for `index-repo` jobs: a few tries, a minute apart, backing off. */
export const INDEX_REPO_RETRY = { retryLimit: 3, retryDelaySeconds: 60 } as const;

/**
 * Gap between the starts of indexes queued together for one installation (an
 * install that brings in several repos, a bulk retry): about 15 an hour, which
 * at ~250 GitHub requests each stays inside an installation's hourly budget
 * with room for its reviews.
 */
export const BACKGROUND_INDEX_SPACING_SECONDS = 240;

/**
 * pg-boss dedupe key for `index-repo`, keyed on the repo. Two producers can
 * enqueue an index for the same repo at once — the post-install setup callback
 * and the `installation_repositories` webhook both fire when a repo is added —
 * and a repo has no reason to be indexed twice concurrently (a manual reindex
 * while one is in flight is likewise redundant). Passed as `singletonKey`, the
 * second enqueue collapses instead of running a duplicate mine.
 */
export function indexRepoSingletonKey(repoId: string): string {
  return `index-repo:${repoId}`;
}

/** Review one PR (opened/synchronized): clone, build graph, run the reviewer, post findings. */
export const reviewPrJobSchema = z.object({
  orgId: z.string().uuid(),
  repoId: z.string().uuid(),
  installationId: z.number().int(),
  fullName: z.string(),
  prNumber: z.number().int().positive(),
  /** Head commit under review. */
  headSha: z.string(),
  /** Base ref to diff against (usually the PR base branch). */
  baseRef: z.string(),
  /** Check Run opened by the webhook receiver before the background job starts. */
  checkRunId: z.number().int().positive().optional(),
  /**
   * Free-text steering from a manual `@tently review <instruction>` mention (e.g.
   * "focus on the migration files"). Absent for automatic reviews. Passed to the
   * reviewer as an explicit reviewer request; bounded so a comment can't bloat the
   * prompt.
   */
  instruction: z.string().max(4_000).optional(),
  /**
   * Epoch ms when this review first found every sandbox busy. Set by the worker
   * when it re-queues the job to wait for capacity, so the wait has a hard limit
   * across re-queues.
   */
  capacityWaitSince: z.number().int().positive().optional(),
  /**
   * Epoch ms when the review was asked for (the webhook or `@tently` mention that
   * triggered it). Recorded on the review's usage row to measure time to review.
   * Optional: jobs enqueued by an older producer lack it.
   */
  requestedAt: z.number().int().positive().optional(),
  /**
   * Epoch ms when this review first waited for the repo's index (a repo's first
   * review or mention triggers its index). Set by the worker when it re-queues
   * the job to wait, so the wait has a hard limit ({@link INDEX_WAIT_LIMIT_MS}).
   */
  indexWaitSince: z.number().int().positive().optional(),
});
export type ReviewPrJob = z.infer<typeof reviewPrJobSchema>;

/**
 * How long a review or mention waits for the repo's first index before giving up
 * with a notice. A first index of 100 PRs takes a few minutes, longer behind a
 * GitHub rate limit.
 */
export const INDEX_WAIT_LIMIT_MS = 45 * 60_000;

/** Seconds between checks while a review or mention waits for an index (plus jitter). */
export const INDEX_WAIT_RETRY_SECONDS = 60;

/**
 * Retry policy for `review-pr`. Minute-scale backed-off retries ride out an
 * indexing run or a worker restart; a few fast retries would dead-letter the job
 * and the PR would silently never be reviewed.
 */
export const REVIEW_PR_RETRY = { retryLimit: 10, retryDelaySeconds: 60 } as const;

/**
 * Handle a `@tently …` mention on a PR (the manual/conversational entry point).
 * The webhook receiver authorizes the commenter and resolves the PR head before
 * enqueuing; the worker classifies the intent (review / answer / ignore) and
 * dispatches — running a review (reusing the review path) or a prose reply over
 * prior findings + decisions. Carries everything both branches need: the PR head
 * (for a review) and the comment coordinates + text (for a reply).
 */
export const mentionJobSchema = z.object({
  orgId: z.string().uuid(),
  repoId: z.string().uuid(),
  installationId: z.number().int(),
  fullName: z.string(),
  prNumber: z.number().int().positive(),
  /** Head commit, resolved from the PR (an issue_comment payload lacks it). */
  headSha: z.string(),
  /** Base ref to diff against, resolved from the PR. */
  baseRef: z.string(),
  /** The triggering comment id (for the ack reaction / reply threading). */
  commentId: z.string(),
  /** GitHub login of the commenter (already authorized write+ by the API). */
  commenterLogin: z.string(),
  /** The mention text with the `@tently` token stripped — the question or steering. */
  instruction: z.string().max(4_000),
  /** Epoch ms the mention arrived; carried onto a `review-pr` it dispatches. Optional (older producers). */
  requestedAt: z.number().int().positive().optional(),
  /**
   * The intent, once classified. Set when the worker re-queues an `answer` to wait
   * for the repo's index, so the comment isn't classified (and paid for) again.
   */
  intent: z.enum(['review', 'answer']).optional(),
  /** Epoch ms the mention first waited for the repo's index (see {@link INDEX_WAIT_LIMIT_MS}). */
  indexWaitSince: z.number().int().positive().optional(),
});
export type MentionJob = z.infer<typeof mentionJobSchema>;

/** Retry policy for `mention` jobs. */
export const MENTION_RETRY = { retryLimit: 3, retryDelaySeconds: 60 } as const;

/** Extract ratified decisions from a merged PR (the learning loop, §2.4). */
export const extractDecisionsJobSchema = z.object({
  orgId: z.string().uuid(),
  repoId: z.string().uuid(),
  installationId: z.number().int(),
  fullName: z.string(),
  prNumber: z.number().int().positive(),
  mergeCommitSha: z.string(),
});
export type ExtractDecisionsJob = z.infer<typeof extractDecisionsJobSchema>;
