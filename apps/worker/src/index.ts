/**
 * @repo/worker — background job runner.
 *
 * Constructs the pg-boss JobQueue, registers handlers, and starts consuming.
 * Real mining/classification handlers land in later phases; the demo handler
 * here exercises the enqueue→execute→retry path end-to-end.
 */
import { PgBossJobQueue } from '@repo/db';
import { closeSentry, initObservability, shutdownOtel } from '@repo/observability';
import { type HandlerDeps, buildHandlerDeps, registerJobHandlers } from './deps.js';
import { registerDemoHandlers } from './handlers/demo.js';
import { resolveJobTimeoutMs } from './job-timeout.js';
import { log } from './logger.js';
import { redactSecrets } from './redact.js';

export const APP_NAME = '@repo/worker';

/** Drain past the job timeout by this much, so a job timing out still reports itself. */
const DRAIN_MARGIN_MS = 60_000;
/** After the drain, how long interrupted jobs get to clean up before pg-boss fails them. */
const INTERRUPT_GRACE_MS = 30_000;

/**
 * How long a stopping worker lets running jobs finish before interrupting them.
 * At least the job timeout, so a deploy never cuts a healthy review short.
 * The worker's `stop_grace_period` in `selfhost/compose.yml` must exceed this plus
 * {@link INTERRUPT_GRACE_MS}, or Docker kills the process mid-drain.
 */
export function drainMsFor(jobTimeoutMs: number): number {
  return jobTimeoutMs + DRAIN_MARGIN_MS;
}

export interface WorkerHandle {
  queue: PgBossJobQueue;
  stop: () => Promise<void>;
}

export interface StartWorkerOptions {
  connectionString?: string;
  /**
   * Pre-built handler deps (for tests / custom composition). When omitted, real
   * deps are built from the environment; if that fails (missing GitHub App or
   * DB config) the real handlers are skipped so the queue still starts.
   */
  deps?: HandlerDeps;
  /** Drain time on stop. Defaults to {@link drainMsFor} the job timeout. */
  drainMs?: number;
}

/**
 * Build the worker: init telemetry, register handlers, start pg-boss. Returns a
 * handle so tests and the entrypoint can enqueue and shut down cleanly.
 *
 * The demo handlers are always registered (they exercise the enqueue→retry
 * path). The three real handlers register when their deps can be constructed;
 * missing hosted-service config degrades to "demo-only" rather than crashing.
 */
export async function startWorker(opts: StartWorkerOptions = {}): Promise<WorkerHandle> {
  initObservability({ service: 'tently-worker', redact: redactSecrets });

  const queue = new PgBossJobQueue({ connectionString: opts.connectionString });
  registerDemoHandlers(queue);

  // Aborted when the drain time runs out with jobs still running.
  const shutdown = new AbortController();
  let jobTimeoutMs = resolveJobTimeoutMs();
  let flushTelemetry: (() => Promise<void>) | undefined;
  try {
    const deps = opts.deps ?? buildHandlerDeps();
    flushTelemetry = deps.flushTelemetry;
    jobTimeoutMs = deps.jobTimeoutMs;
    registerJobHandlers(queue, deps, shutdown.signal);
  } catch (err) {
    console.warn(
      '[worker] real handlers not registered (missing config):',
      err instanceof Error ? err.message : err,
    );
  }

  await queue.start();

  return {
    queue,
    stop: async () => {
      const drainMs = opts.drainMs ?? drainMsFor(jobTimeoutMs);
      log.info('worker: draining, no new jobs', { drainMs });
      const timer = setTimeout(() => {
        log.warn('worker: drain time is up, interrupting running jobs', { drainMs });
        shutdown.abort();
      }, drainMs);
      try {
        await queue.stop({ drainMs: drainMs + INTERRUPT_GRACE_MS });
      } finally {
        clearTimeout(timer);
      }
      log.info('worker: drained');
      // Send the last buffered traces (Langfuse) before the process exits.
      await flushTelemetry?.().catch(() => undefined);
      await shutdownOtel();
      await closeSentry();
    },
  };
}
