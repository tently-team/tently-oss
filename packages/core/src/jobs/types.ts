/**
 * JobQueue interface — the seam for background work.
 *
 * Declared in `core` (I/O-free) so producers (the API webhook receiver, the
 * reviewer) enqueue against an interface, never against pg-boss directly. The
 * concrete pg-boss implementation lives in `@repo/db` (Postgres-backed, shares
 * DATABASE_URL); swapping to SQS/BullMQ later is a one-file change.
 */

/** A job's payload is arbitrary JSON, validated by each handler at its boundary. */
export type JobData = Record<string, unknown>;

export interface EnqueueOptions {
  /** Retry attempts on handler throw (in addition to the first try). */
  retryLimit?: number;
  /** Seconds to wait before the first retry; pg-boss backs off from here. */
  retryDelaySeconds?: number;
  /** Delay before the job becomes available, in seconds. */
  startAfterSeconds?: number;
  /**
   * Seconds a job may stay `active` before pg-boss reclaims it as expired. Set
   * this above the handler's own wall-clock budget for long jobs (e.g. a large
   * index mine) so pg-boss doesn't fail/retry a run that's still progressing.
   * Omitted → pg-boss's queue/global default (15 min).
   */
  expireInSeconds?: number;
  /** Dedupe key: at most one active job with this key per queue. */
  singletonKey?: string;
  /**
   * Higher runs first (default 0). With `singletonKey`, an enqueue that was
   * deduped instead raises the queued job's priority to this and merges this
   * enqueue's data into it — and makes it due now, unless its own handler put
   * it off (an index waiting for GitHub's rate limit stays waiting). So a job
   * someone is waiting on isn't stuck behind its own earlier background copy.
   */
  priority?: number;
}

/** Producer side: enqueue work. */
export interface JobQueue {
  /** Enqueue a job on the named queue. Returns the job id, or null if deduped. */
  enqueue<T extends JobData>(
    queue: string,
    data: T,
    options?: EnqueueOptions,
  ): Promise<string | null>;
  /**
   * Remove pending (`created`/`active`/`retry`) jobs — `index-repo`, `review-pr`,
   * and `extract-decisions` — whose payload targets `repoId`. Used when a repo is
   * disconnected so orphaned work does not run against a deleted repo. Returns the
   * number of jobs removed. Idempotent — purging a repo with no pending jobs
   * removes nothing and returns 0.
   */
  purgeForRepo(repoId: string): Promise<number>;
  /**
   * Remove queued (`created`/`retry`) `review-pr` jobs targeting one PR. Called
   * before enqueueing a review for a new head SHA: a not-yet-started review of a
   * superseded commit is pure wasted LLM spend. Deliberately leaves `active`
   * jobs alone — an in-flight review can't be cancelled, only followed by the
   * newer job. Returns the reviews removed, so the caller can close the checks
   * they had opened (they'd otherwise stay "in progress" on the PR).
   */
  purgeForPr(repoId: string, prNumber: number): Promise<PurgedReview[]>;
  /**
   * When each of these repos' queued index is due, for the ones whose index put
   * itself off to wait out GitHub's budget or rate limit (the indexer's
   * `deferUntil`). Repos with no such wait are absent. Optional: a queue that
   * can't tell leaves it out, and the dashboard shows a plain "Pending".
   */
  deferredIndexStarts?(repoIds: string[]): Promise<Map<string, Date>>;
}

/** A queued review removed by {@link JobQueue.purgeForPr}. */
export interface PurgedReview {
  installationId: number;
  fullName: string;
  /** The check it had opened; null when it hadn't one yet. */
  checkRunId: number | null;
}

/** A handler processes one job's data. Throwing triggers pg-boss retry semantics. */
export type JobHandler<T extends JobData = JobData> = (job: {
  id: string;
  data: T;
}) => Promise<void>;

/** How a registered handler consumes its queue. */
export interface RegisterOptions {
  /**
   * Jobs of this queue processed at once by this worker process (default 1).
   * Across replicas the total is replicas × concurrency.
   */
  concurrency?: number;
}

/** Consumer side: register handlers and run them. Implemented in the worker. */
export interface JobWorker {
  /** Register a handler for a queue. Call before `start`. */
  register<T extends JobData>(
    queue: string,
    handler: JobHandler<T>,
    options?: RegisterOptions,
  ): void;
  start(): Promise<void>;
  /**
   * Stop fetching new jobs and wait up to `drainMs` for running ones to finish;
   * whatever is still running then is failed, so it retries. Omitted → the
   * implementation's short default.
   */
  stop(options?: { drainMs?: number }): Promise<void>;
}
