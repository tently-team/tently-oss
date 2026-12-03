import type {
  EnqueueOptions,
  JobData,
  JobHandler,
  JobQueue,
  JobWorker,
  PurgedReview,
  RegisterOptions,
} from '@repo/core';
import { JOB_NAMES, indexRepoSingletonKey } from '@repo/core';
import pg from 'pg';
import PgBoss from 'pg-boss';

/**
 * Queues that need a pg-boss policy other than `standard`. Only these policies
 * enforce `singletonKey` — on a `standard` queue it dedupes nothing.
 */
export const QUEUE_POLICIES: Readonly<Record<string, 'stately'>> = {
  // At most one queued and one active index per repo (keyed by
  // `indexRepoSingletonKey`): the setup callback and the webhook both enqueueing
  // a new repo, a reindex while a rate-limited index waits, or that index
  // deferring itself collapse into one instead of indexing the repo twice.
  [JOB_NAMES.indexRepo]: 'stately',
};

/**
 * Payload keys marking a job its own handler put off — an index waiting out
 * GitHub's budget or rate limit (`deferUntil` in the worker's indexer). Raising
 * such a job's priority must not also make it due now: it would run into the
 * same empty budget and spend one of its waits.
 */
const HANDLER_DEFERRAL_KEYS: Readonly<Record<string, readonly string[]>> = {
  [JOB_NAMES.indexRepo]: ['budgetDeferrals', 'rateLimitDeferrals'],
};

/**
 * pg-boss-backed JobQueue + JobWorker. One PgBoss instance can act as a producer
 * (API enqueues) and/or a consumer (worker registers handlers). Both sides share
 * the same Postgres via DATABASE_URL — no Redis, one datastore.
 *
 * pg-boss v10 requires a queue to exist before sending; `enqueue` and `register`
 * both ensure the queue lazily so callers don't have to pre-declare.
 */
export class PgBossJobQueue implements JobQueue, JobWorker {
  private readonly boss: PgBoss;
  private readonly connectionString: string;
  private started = false;
  private readonly ensuredQueues = new Set<string>();
  private readonly pendingHandlers: Array<{
    queue: string;
    handler: JobHandler;
    concurrency: number;
  }> = [];
  /** Lazily-opened pool for targeted maintenance (purge, priority raise); shares the DB. */
  private purgePool: pg.Pool | undefined;

  constructor(opts: { connectionString?: string } = {}) {
    const connectionString = opts.connectionString ?? process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error('DATABASE_URL is not set; PgBossJobQueue needs a Postgres connection.');
    }
    this.connectionString = connectionString;
    this.boss = new PgBoss(connectionString);
    this.boss.on('error', (err) => {
      // pg-boss surfaces background errors here; log rather than crash the process.
      console.error('[pg-boss] error:', err);
    });
  }

  /** Start pg-boss (creates its schema on first run) and bind any pending handlers. */
  async start(): Promise<void> {
    if (this.started) return;
    await this.boss.start();
    this.started = true;
    for (const { queue, handler, concurrency } of this.pendingHandlers) {
      await this.bindWorker(queue, handler, concurrency);
    }
    this.pendingHandlers.length = 0;
  }

  async stop(options: { drainMs?: number } = {}): Promise<void> {
    if (this.purgePool) {
      await this.purgePool.end();
      this.purgePool = undefined;
    }
    if (!this.started) return;
    // pg-boss stops fetching, waits up to `timeout` for running handlers, then
    // fails what is left (so it retries). Its own default is 30s.
    await this.boss.stop({ graceful: true, timeout: options.drainMs });
    this.started = false;
  }

  async enqueue<T extends JobData>(
    queue: string,
    data: T,
    options?: EnqueueOptions,
  ): Promise<string | null> {
    if (!this.started) {
      throw new Error('PgBossJobQueue.enqueue called before start().');
    }
    await this.ensureQueue(queue);
    const sendOptions: PgBoss.SendOptions = {};
    if (options?.retryLimit !== undefined) sendOptions.retryLimit = options.retryLimit;
    if (options?.retryDelaySeconds !== undefined) {
      sendOptions.retryDelay = options.retryDelaySeconds;
      sendOptions.retryBackoff = true;
    }
    if (options?.startAfterSeconds !== undefined) {
      sendOptions.startAfter = options.startAfterSeconds;
    }
    if (options?.expireInSeconds !== undefined) {
      sendOptions.expireInSeconds = options.expireInSeconds;
    }
    if (options?.singletonKey !== undefined) {
      sendOptions.singletonKey = options.singletonKey;
    }
    if (options?.priority !== undefined) sendOptions.priority = options.priority;
    const id = await this.boss.send(queue, data, sendOptions);
    if (id === null && options?.singletonKey !== undefined && options.priority !== undefined) {
      await this.raiseQueued(queue, options.singletonKey, options.priority, data);
    }
    return id;
  }

  /**
   * A deduped send with a priority: the job already queued under the key takes
   * that priority and this send's data on top of its own (so an index's
   * `trigger: 'on_demand'` keeps it raised when it later re-queues itself). It
   * becomes due now when it was only spaced out (a background index queued to
   * start later), not when its handler put it off ({@link HANDLER_DEFERRAL_KEYS}).
   * Only a lower-priority job changes: asking again is a no-op.
   */
  private async raiseQueued(
    queue: string,
    singletonKey: string,
    priority: number,
    data: JobData,
  ): Promise<void> {
    await this.getPurgePool().query(
      `update pgboss.job
       set priority = $3,
           data = coalesce(data, '{}'::jsonb) || $4::jsonb,
           start_after = case when coalesce(data, '{}'::jsonb) ?| $5::text[]
                              then start_after
                              else least(start_after, now()) end
       where name = $1
         and singleton_key = $2
         and state in ('created', 'retry')
         and priority < $3`,
      [queue, singletonKey, priority, JSON.stringify(data), HANDLER_DEFERRAL_KEYS[queue] ?? []],
    );
  }

  /**
   * Delete pending (`created`/`active`/`retry`) index/review jobs whose payload
   * targets `repoId`. Runs a single targeted DELETE against `pgboss.job` via a
   * lazily-opened SQL client on the shared connection (pg-boss exposes no public
   * query API). Safe to call repeatedly; returns the number of rows removed.
   */
  async purgeForRepo(repoId: string): Promise<number> {
    const result = await this.getPurgePool().query(
      `delete from pgboss.job
       where name = any($1::text[])
         and data->>'repoId' = $2
         and state in ('created', 'active', 'retry')
       returning id`,
      [[JOB_NAMES.indexRepo, JOB_NAMES.reviewPr, JOB_NAMES.extractDecisions], repoId],
    );
    return result.rowCount ?? 0;
  }

  /**
   * A repo's index jobs: `background` — queued (`created`/`retry`) at priority 0
   * or below, nobody waiting on them; `other` — running, or queued on demand.
   * For ops (`repos:reset-index`).
   */
  async indexJobsFor(repoId: string): Promise<{ background: number; other: number }> {
    const result = await this.getPurgePool().query<{ background: string; other: string }>(
      `select count(*) filter (where state in ('created', 'retry') and priority <= 0) as background,
              count(*) filter (where state = 'active' or priority > 0) as other
       from pgboss.job
       where name = $1 and singleton_key = $2 and state in ('created', 'retry', 'active')`,
      [JOB_NAMES.indexRepo, indexRepoSingletonKey(repoId)],
    );
    const row = result.rows[0];
    return { background: Number(row?.background ?? 0), other: Number(row?.other ?? 0) };
  }

  /**
   * When the queued index of each repo is due, for the indexes that put
   * themselves off (`HANDLER_DEFERRAL_KEYS` in their payload) and haven't come
   * due yet. Keyed by repo id; repos with no such wait are absent.
   */
  async deferredIndexStarts(repoIds: string[]): Promise<Map<string, Date>> {
    if (repoIds.length === 0) return new Map();
    const result = await this.getPurgePool().query<{ repo_id: string; start_after: Date }>(
      `select data->>'repoId' as repo_id, min(start_after) as start_after
       from pgboss.job
       where name = $1 and singleton_key = any($2::text[])
         and state in ('created', 'retry') and start_after > now()
         and data ?| $3::text[]
       group by 1`,
      [
        JOB_NAMES.indexRepo,
        repoIds.map(indexRepoSingletonKey),
        HANDLER_DEFERRAL_KEYS[JOB_NAMES.indexRepo] ?? [],
      ],
    );
    return new Map(result.rows.map((r) => [r.repo_id, new Date(r.start_after)]));
  }

  /** Delete a repo's queued background index jobs (see {@link indexJobsFor}). Returns how many. */
  async cancelBackgroundIndexes(repoId: string): Promise<number> {
    const result = await this.getPurgePool().query(
      `delete from pgboss.job
       where name = $1 and singleton_key = $2
         and state in ('created', 'retry') and priority <= 0`,
      [JOB_NAMES.indexRepo, indexRepoSingletonKey(repoId)],
    );
    return result.rowCount ?? 0;
  }

  async purgeForPr(repoId: string, prNumber: number): Promise<PurgedReview[]> {
    // `active` is deliberately not purged: deleting the row wouldn't stop the
    // in-process handler, it would only break its completion bookkeeping.
    const result = await this.getPurgePool().query<{
      installation_id: string | null;
      full_name: string | null;
      check_run_id: string | null;
    }>(
      `delete from pgboss.job
       where name = $1
         and data->>'repoId' = $2
         and (data->>'prNumber')::int = $3
         and state in ('created', 'retry')
       returning data->>'installationId' as installation_id,
                 data->>'fullName' as full_name,
                 data->>'checkRunId' as check_run_id`,
      [JOB_NAMES.reviewPr, repoId, prNumber],
    );
    return result.rows.map((r) => ({
      installationId: Number(r.installation_id),
      fullName: r.full_name ?? '',
      checkRunId: r.check_run_id === null ? null : Number(r.check_run_id),
    }));
  }

  private getPurgePool(): pg.Pool {
    if (!this.purgePool) {
      this.purgePool = new pg.Pool({ connectionString: this.connectionString, max: 1 });
    }
    return this.purgePool;
  }

  register<T extends JobData>(
    queue: string,
    handler: JobHandler<T>,
    options?: RegisterOptions,
  ): void {
    const concurrency = options?.concurrency ?? 1;
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      throw new Error(`concurrency for ${queue} must be a positive integer, got ${concurrency}`);
    }
    // Defer binding until start(); pg-boss.work requires a started instance.
    this.pendingHandlers.push({ queue, handler: handler as JobHandler, concurrency });
  }

  private async ensureQueue(queue: string): Promise<void> {
    if (this.ensuredQueues.has(queue)) return;
    const policy = QUEUE_POLICIES[queue];
    await this.boss.createQueue(queue, policy ? { name: queue, policy } : undefined);
    // `createQueue` leaves an existing queue as it is, so move one created before
    // its policy was set. New jobs take the queue's policy; queued ones keep theirs.
    if (policy && (await this.boss.getQueue(queue))?.policy !== policy) {
      await this.boss.updateQueue(queue, { name: queue, policy });
    }
    this.ensuredQueues.add(queue);
  }

  private async bindWorker(queue: string, handler: JobHandler, concurrency: number): Promise<void> {
    await this.ensureQueue(queue);
    // pg-boss v10 has no concurrency option: each `work()` is one poller that
    // fetches a job and awaits its handler before fetching the next. N pollers
    // = N jobs in flight. Each fetch takes ONE job (the default batch), so a
    // failing job fails alone. Throwing from the handler marks that job
    // failed, so pg-boss applies retry policy.
    for (let i = 0; i < concurrency; i++) {
      await this.boss.work<JobData>(queue, async (jobs) => {
        for (const job of jobs) {
          await handler({ id: job.id, data: job.data });
        }
      });
    }
  }
}
