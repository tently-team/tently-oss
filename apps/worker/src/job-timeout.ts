/**
 * Per-job wall-clock guard. The heavy handlers (`index-repo`, `review-pr`) clone
 * a repo, build a code graph, and make LLM calls — any one of which can hang on a
 * hostile or merely enormous repo, or a wedged model call. `checkout.ts` already
 * bounds the clone step; this bounds the *whole job*.
 *
 * `withJobTimeout` races the job's work against a configurable deadline. On
 * timeout it:
 *  - aborts an `AbortSignal` (handed to `work`) so anything observing it can stop;
 *  - runs the caller's `onTimeout` cleanup (delete the ephemeral clone, mark the
 *    index state FAILED) — cleanup that a normal `finally` can't reach, because
 *    the inner work promise is still pending;
 *  - rejects with {@link JobTimeoutError} so pg-boss applies its retry policy.
 *
 * JavaScript can't truly cancel a promise, so the inner work keeps running in the
 * background after a timeout; the guarantees we make are the abort signal and the
 * cleanup, not instant reclamation of the work's CPU. With `settleMs`, the
 * rejection also waits (that long, at most) for the work to settle, so a caller
 * that records what the job spent sees what the work's finished calls recorded
 * (a call aborted mid-request reports no usage, though the provider may still
 * bill the tokens it already produced). The default is generous —
 * these jobs legitimately take minutes — and overridable via `WORKER_JOB_TIMEOUT_MS`.
 */

/** Thrown when a job outruns its deadline. Distinct type so tests/callers can match it. */
export class JobTimeoutError extends Error {
  readonly timeoutMs: number;
  constructor(label: string, timeoutMs: number) {
    super(`job "${label}" exceeded its ${timeoutMs}ms timeout`);
    this.name = 'JobTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Thrown when the worker stops (deploy, shutdown) before a job could finish. The
 * job did nothing wrong and is retried, so callers report it as interrupted
 * rather than failed.
 */
export class JobInterruptedError extends Error {
  constructor(label: string) {
    super(`job "${label}" was interrupted by worker shutdown`);
    this.name = 'JobInterruptedError';
  }
}

/** Default per-job budget: 15 minutes. Cloning + graphing + mining a big repo is slow. */
export const DEFAULT_JOB_TIMEOUT_MS = 15 * 60_000;

/**
 * Resolve the per-job timeout from `WORKER_JOB_TIMEOUT_MS` (milliseconds),
 * falling back to {@link DEFAULT_JOB_TIMEOUT_MS} when unset or not a positive number.
 */
export function resolveJobTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
  fallback: number = DEFAULT_JOB_TIMEOUT_MS,
): number {
  const raw = env.WORKER_JOB_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export interface JobTimeoutArgs<T> {
  /** Human-readable label for logs and the error message (e.g. `index-repo acme/widgets`). */
  label: string;
  /** Deadline in milliseconds. */
  timeoutMs: number;
  /** The job's work. Receives an `AbortSignal` aborted on timeout. */
  work: (signal: AbortSignal) => Promise<T>;
  /**
   * Cleanup run *only* on timeout or interruption, before the rejection settles —
   * delete the ephemeral clone, mark state FAILED, etc. Failures here are logged,
   * never allowed to mask the {@link JobTimeoutError}.
   */
  onTimeout?: () => Promise<void> | void;
  /**
   * Aborted when the worker is out of drain time. Treated like the deadline —
   * same abort, same cleanup — but rejects with {@link JobInterruptedError}.
   */
  interrupt?: AbortSignal;
  /**
   * After aborting and cleanup, wait up to this long for `work` to settle before
   * the rejection settles. Useful only when `work` honors the signal.
   * Default 0: reject at once.
   */
  settleMs?: number;
}

/**
 * Race `work` against `timeoutMs`. Resolves with the work's value if it finishes
 * in time; otherwise runs `onTimeout` and rejects with {@link JobTimeoutError}
 * (or {@link JobInterruptedError} when `interrupt` fired first).
 */
export async function withJobTimeout<T>(args: JobTimeoutArgs<T>): Promise<T> {
  const { label, timeoutMs, work, onTimeout, interrupt, settleMs = 0 } = args;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onInterrupt: (() => void) | undefined;

  // Start the work eagerly and keep a reference so a late rejection (after the
  // timeout has already won the race) still has a handler — no unhandled rejection.
  const workPromise = work(controller.signal);
  workPromise.catch(() => {});

  const deadline = new Promise<never>((_resolve, reject) => {
    let stopped = false;
    const stop = (err: Error) => {
      if (stopped) return;
      stopped = true;
      controller.abort(err);
      // Run cleanup (it can unblock the work, e.g. by killing its sandbox), let
      // the aborted work wind down, then reject regardless of either outcome.
      Promise.resolve()
        .then(() => onTimeout?.())
        .catch((cleanupErr) => {
          console.warn(`[worker] cleanup after stopping "${label}" failed:`, cleanupErr);
        })
        .then(() => settledWithin(workPromise, settleMs))
        .finally(() => reject(err));
    };
    timer = setTimeout(() => stop(new JobTimeoutError(label, timeoutMs)), timeoutMs);
    onInterrupt = () => stop(new JobInterruptedError(label));
    if (interrupt?.aborted) onInterrupt();
    else interrupt?.addEventListener('abort', onInterrupt, { once: true });
  });

  try {
    return await Promise.race([workPromise, deadline]);
  } catch (err) {
    // Once stopped, the work may reject first (inside `settleMs`) with whatever
    // the abort or cleanup broke — a killed sandbox, a git error. Callers tell a
    // timeout from an interruption by type, so a failure surfaces the deadline's.
    // Work that *succeeds* inside the window keeps its result: it finished (a
    // review already posted and recorded itself), and a timeout now would fail
    // its check and retry it into a second review.
    if (controller.signal.aborted) await deadline;
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    if (onInterrupt) interrupt?.removeEventListener('abort', onInterrupt);
  }
}

/** Resolve once `promise` settles, or after `ms` — whichever comes first. */
async function settledWithin(promise: Promise<unknown>, ms: number): Promise<void> {
  if (ms <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    promise.then(
      () => undefined,
      () => undefined,
    ),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(timer);
}
