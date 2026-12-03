import type { JobWorker } from '@repo/core';

/** Queue names the worker knows about. Extended as real jobs are added. */
export const DEMO_QUEUE = 'demo.echo';
export const FLAKY_QUEUE = 'demo.flaky';

// `type` (not `interface`) so these satisfy the JobData index-signature constraint.
export type DemoEchoJob = {
  message: string;
};

export type FlakyJob = {
  /** How many attempts should throw before the job succeeds. */
  failTimes: number;
  /** Correlation id so a test can track attempts for one job. */
  id: string;
};

/**
 * In-memory record of processing, for the acceptance test to observe execution
 * and retries. Exported so a test in this app can assert against it. Real
 * handlers won't keep global state; this exists only to prove the wiring.
 */
export const demoState = {
  echoed: [] as string[],
  /** attempts per flaky-job correlation id */
  flakyAttempts: new Map<string, number>(),
  /** ids that eventually succeeded */
  flakySucceeded: new Set<string>(),
};

export function registerDemoHandlers(worker: JobWorker): void {
  worker.register<DemoEchoJob>(DEMO_QUEUE, async (job) => {
    demoState.echoed.push(job.data.message);
  });

  worker.register<FlakyJob>(FLAKY_QUEUE, async (job) => {
    const { id, failTimes } = job.data;
    const attempts = (demoState.flakyAttempts.get(id) ?? 0) + 1;
    demoState.flakyAttempts.set(id, attempts);
    if (attempts <= failTimes) {
      // Throwing marks the job failed; pg-boss re-queues it per retry policy.
      throw new Error(`flaky job ${id} failing on attempt ${attempts}/${failTimes}`);
    }
    demoState.flakySucceeded.add(id);
  });
}
