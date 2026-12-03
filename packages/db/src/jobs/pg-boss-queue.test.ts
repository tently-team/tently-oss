import { describe, expect, it, vi } from 'vitest';
import { PgBossJobQueue } from './pg-boss-queue.js';

/**
 * Unit-level: pg-boss is replaced by a recording fake (no database). What is
 * pinned is how a registration becomes pollers — pg-boss v10 has no concurrency
 * option, so N concurrent jobs means N `work()` pollers on the queue.
 */
function queueWithFakeBoss() {
  const queue = new PgBossJobQueue({ connectionString: 'postgres://unused' });
  const handlers: Array<{ name: string; run: (jobs: unknown[]) => Promise<void> }> = [];
  const boss = {
    start: vi.fn(async () => undefined),
    createQueue: vi.fn(async () => undefined),
    getQueue: vi.fn(async (name: string) => ({ name, policy: 'stately' })),
    updateQueue: vi.fn(async () => undefined),
    work: vi.fn(async (name: string, run: (jobs: unknown[]) => Promise<void>) => {
      handlers.push({ name, run });
      return `worker-${handlers.length}`;
    }),
  };
  (queue as unknown as { boss: typeof boss }).boss = boss;
  return { queue, boss, handlers };
}

describe('PgBossJobQueue.register concurrency', () => {
  it('binds one poller per unit of concurrency, and one by default', async () => {
    const { queue, handlers } = queueWithFakeBoss();
    queue.register('review-pr', async () => undefined, { concurrency: 20 });
    queue.register('index-repo', async () => undefined);
    await queue.start();

    expect(handlers.filter((h) => h.name === 'review-pr')).toHaveLength(20);
    expect(handlers.filter((h) => h.name === 'index-repo')).toHaveLength(1);
  });

  it('runs jobs on different pollers at the same time', async () => {
    const { queue, handlers } = queueWithFakeBoss();
    let inFlight = 0;
    let peak = 0;
    const release: Array<() => void> = [];
    queue.register(
      'review-pr',
      async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise<void>((resolve) => release.push(resolve));
        inFlight -= 1;
      },
      { concurrency: 3 },
    );
    await queue.start();

    const runs = handlers.map((h, i) => h.run([{ id: `job-${i}`, data: {} }]));
    await vi.waitFor(() => expect(release).toHaveLength(3));
    expect(peak).toBe(3);
    for (const r of release) r();
    await Promise.all(runs);
  });

  it('rejects a concurrency that is not a positive integer', () => {
    const { queue } = queueWithFakeBoss();
    expect(() => queue.register('review-pr', async () => undefined, { concurrency: 0 })).toThrow(
      /positive integer/,
    );
    expect(() => queue.register('review-pr', async () => undefined, { concurrency: 1.5 })).toThrow(
      /positive integer/,
    );
  });
});

describe('PgBossJobQueue.stop', () => {
  it('hands the drain time to pg-boss as its graceful-stop timeout', async () => {
    const { queue, boss } = queueWithFakeBoss();
    const stop = vi.fn(async () => undefined);
    (boss as typeof boss & { stop: typeof stop }).stop = stop;
    await queue.start();

    await queue.stop({ drainMs: 16 * 60_000 });

    expect(stop).toHaveBeenCalledWith({ graceful: true, timeout: 16 * 60_000 });
  });
});
