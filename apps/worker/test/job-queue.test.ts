/**
 * pg-boss JobQueue integration test — the Phase 0 acceptance criterion:
 * enqueue a job, observe the worker execute it, and prove retry-on-throw.
 *
 * Requires a live Postgres (Docker locally, service container in CI). pg-boss
 * creates its own schema on start(). Uses the owner DATABASE_URL_OWNER when
 * present since pg-boss needs to create its schema/tables.
 */
import { PgBossJobQueue } from '@repo/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEMO_QUEUE, FLAKY_QUEUE, demoState } from '../src/handlers/demo.js';
import { type WorkerHandle, startWorker } from '../src/index.js';

// pg-boss creates tables, so use the owner role (superuser) if provided.
const connectionString = process.env.DATABASE_URL_OWNER ?? process.env.DATABASE_URL;

let worker: WorkerHandle;

beforeAll(async () => {
  worker = await startWorker({ connectionString });
}, 30_000);

afterAll(async () => {
  if (worker) await worker.stop();
});

/** Poll until `predicate` is true or the timeout elapses. */
async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('waitFor timed out');
}

describe('pg-boss JobQueue', () => {
  it('executes an enqueued job in the worker', async () => {
    const marker = `echo-${Date.now()}`;
    const jobId = await worker.queue.enqueue(DEMO_QUEUE, { message: marker });
    expect(jobId).toBeTypeOf('string');

    await waitFor(() => demoState.echoed.includes(marker));
    expect(demoState.echoed).toContain(marker);
  });

  it('retries a throwing job until it succeeds (retry-on-throw)', async () => {
    const id = `flaky-${Date.now()}`;
    // Fail twice, then succeed. Allow 3 retries and a short delay so pg-boss
    // re-queues quickly.
    const jobId = await worker.queue.enqueue(
      FLAKY_QUEUE,
      { id, failTimes: 2 },
      { retryLimit: 3, retryDelaySeconds: 1 },
    );
    expect(jobId).toBeTypeOf('string');

    await waitFor(() => demoState.flakySucceeded.has(id), 20_000);

    // Attempt 1 and 2 threw; attempt 3 succeeded → exactly 3 attempts.
    expect(demoState.flakyAttempts.get(id)).toBe(3);
    expect(demoState.flakySucceeded.has(id)).toBe(true);
  }, 25_000);
});

/**
 * Deploy safety: a stopping worker must let a running job finish. Each test uses
 * its own queue instance so stopping it leaves the shared worker above running.
 */
describe('drain on stop', () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  async function startSlowJob(name: string, workMs: number) {
    const queue = new PgBossJobQueue({ connectionString });
    const state = { started: false, finished: false };
    queue.register(name, async () => {
      state.started = true;
      await sleep(workMs);
      state.finished = true;
    });
    await queue.start();
    await queue.enqueue(name, {});
    await waitFor(() => state.started);
    return { queue, state };
  }

  it('waits for a running job to finish when the drain time allows', async () => {
    const { queue, state } = await startSlowJob(`drain.finishes.${Date.now()}`, 3_000);

    await queue.stop({ drainMs: 20_000 });

    expect(state.finished).toBe(true);
  });

  it('stops at the drain limit when a job outlives it', async () => {
    const { queue, state } = await startSlowJob(`drain.cutoff.${Date.now()}`, 12_000);

    const began = Date.now();
    await queue.stop({ drainMs: 1_000 });

    expect(state.finished).toBe(false);
    expect(Date.now() - began).toBeLessThan(6_000);
  });
});
