/**
 * Job failures → Sentry. pg-boss catches whatever a handler throws (that is how
 * it marks the job for retry), so a failed job never reaches Sentry's
 * uncaught-exception hooks. `reportJobFailures` wraps a handler to report the
 * error first, then rethrows it so the retry policy is unchanged.
 *
 * Each job runs in its own Sentry isolation scope (`withErrorScope`), tagged with
 * the queue and org. Up to 20 jobs run at once, and the logger writes through
 * `console.*`, which Sentry keeps as breadcrumbs: without the scope, one org's
 * event would carry the log lines of every other org's concurrent job. Errors a
 * job catches itself and reports (`captureErrorOnce`) get the same tags.
 *
 * Some throws are not faults: they are how a handler asks for a retry. Those
 * are skipped, so they don't spend the error quota or bury real failures.
 */
import type { JobData, JobHandler } from '@repo/core';
import { type CaptureContext, captureError, withErrorScope } from '@repo/observability';

/** Error names thrown on purpose to re-queue a job: the worker stopped mid-job (deploy/shutdown). */
const RETRY_SIGNALS = new Set(['JobInterruptedError']);

export type ReportError = (err: unknown, context: CaptureContext) => void;

/** Whether `err` is a fault worth reporting, not a deliberate retry signal. */
export function isReportable(err: unknown): boolean {
  return !(err instanceof Error && RETRY_SIGNALS.has(err.name));
}

/** `handler` in its own error scope, reporting each reportable failure before rethrowing it. */
export function reportJobFailures<T extends JobData>(
  queue: string,
  handler: JobHandler<T>,
  report: ReportError = captureError,
): JobHandler<T> {
  return (job) => {
    const tags: Record<string, string> = { job: queue };
    const orgId = (job.data as { orgId?: unknown }).orgId;
    if (typeof orgId === 'string') tags.org_id = orgId;
    return withErrorScope(tags, async () => {
      try {
        await handler(job);
      } catch (err) {
        if (isReportable(err)) report(err, { tags, extra: { jobId: job.id } });
        throw err;
      }
    });
  };
}
