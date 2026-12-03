import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_JOB_TIMEOUT_MS,
  JobInterruptedError,
  JobTimeoutError,
  resolveJobTimeoutMs,
  withJobTimeout,
} from './job-timeout.js';

/** A promise that never settles — stands in for wedged work. */
const forever = () => new Promise<never>(() => {});

describe('withJobTimeout', () => {
  it('resolves with the work value and skips cleanup when work finishes in time', async () => {
    let cleaned = false;
    const result = await withJobTimeout({
      label: 'fast',
      timeoutMs: 1_000,
      onTimeout: () => {
        cleaned = true;
      },
      work: async () => 'ok',
    });
    expect(result).toBe('ok');
    expect(cleaned).toBe(false);
  });

  it('rejects with JobTimeoutError and runs cleanup when work exceeds the timeout', async () => {
    let cleaned = false;
    await expect(
      withJobTimeout({
        label: 'wedged',
        timeoutMs: 5,
        onTimeout: async () => {
          cleaned = true;
        },
        work: forever,
      }),
    ).rejects.toBeInstanceOf(JobTimeoutError);
    // Cleanup runs before the rejection settles.
    expect(cleaned).toBe(true);
  });

  it('aborts the signal handed to work on timeout', async () => {
    let aborted = false;
    await expect(
      withJobTimeout({
        label: 'abortable',
        timeoutMs: 5,
        work: (signal) =>
          new Promise<never>(() => {
            signal.addEventListener('abort', () => {
              aborted = true;
            });
          }),
      }),
    ).rejects.toBeInstanceOf(JobTimeoutError);
    expect(aborted).toBe(true);
  });

  it('still rejects with JobTimeoutError when cleanup itself throws', async () => {
    await expect(
      withJobTimeout({
        label: 'bad-cleanup',
        timeoutMs: 5,
        onTimeout: () => {
          throw new Error('cleanup boom');
        },
        work: forever,
      }),
    ).rejects.toBeInstanceOf(JobTimeoutError);
  });

  it('rejects with JobInterruptedError and runs cleanup when the interrupt signal fires', async () => {
    const interrupt = new AbortController();
    const cleanup = vi.fn(async () => {});
    let seen: AbortSignal | undefined;
    const pending = withJobTimeout({
      label: 'interrupted',
      timeoutMs: 60_000,
      interrupt: interrupt.signal,
      onTimeout: cleanup,
      work: (signal) => {
        seen = signal;
        return new Promise<never>(() => {});
      },
    });
    interrupt.abort();
    await expect(pending).rejects.toBeInstanceOf(JobInterruptedError);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(seen?.aborted).toBe(true);
  });

  it('with settleMs, rejects only once cleanup ran and the aborted work stopped', async () => {
    const order: string[] = [];
    await expect(
      withJobTimeout({
        label: 'winding-down',
        timeoutMs: 5,
        settleMs: 1_000,
        onTimeout: () => {
          order.push('cleanup');
        },
        work: (signal) =>
          new Promise<never>((_resolve, reject) => {
            signal.addEventListener('abort', () =>
              setTimeout(() => {
                order.push('work stopped');
                reject(signal.reason);
              }, 10),
            );
          }),
      }),
    ).rejects.toBeInstanceOf(JobTimeoutError);
    expect(order).toEqual(['cleanup', 'work stopped']);
  });

  it('with settleMs, surfaces the timeout even when the work fails first with its own error', async () => {
    await expect(
      withJobTimeout({
        label: 'killed-sandbox',
        timeoutMs: 5,
        settleMs: 1_000,
        work: (signal) =>
          new Promise<never>((_resolve, reject) => {
            // Cleanup killed the sandbox: the work fails with an unrelated error.
            signal.addEventListener('abort', () => reject(new Error('sandbox was killed')));
          }),
      }),
    ).rejects.toBeInstanceOf(JobTimeoutError);
  });

  it('with settleMs, surfaces the interruption when the work fails first with its own error', async () => {
    const shutdown = new AbortController();
    const run = withJobTimeout({
      label: 'git-broke',
      timeoutMs: 60_000,
      settleMs: 1_000,
      interrupt: shutdown.signal,
      work: (signal) =>
        new Promise<never>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('git: index.lock')));
        }),
    });
    shutdown.abort();
    await expect(run).rejects.toBeInstanceOf(JobInterruptedError);
  });

  it('with settleMs, keeps the result of work that finishes inside the window', async () => {
    // It was past its last abort check: it finished, so it must not be retried.
    const result = await withJobTimeout({
      label: 'just-made-it',
      timeoutMs: 5,
      settleMs: 1_000,
      work: (signal) =>
        new Promise<string>((resolve) => {
          signal.addEventListener('abort', () => setTimeout(() => resolve('posted'), 10));
        }),
    });
    expect(result).toBe('posted');
  });

  it('with settleMs, stops waiting for work that ignores the abort', async () => {
    const started = Date.now();
    await expect(
      withJobTimeout({ label: 'deaf', timeoutMs: 5, settleMs: 20, work: forever }),
    ).rejects.toBeInstanceOf(JobTimeoutError);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('propagates a work rejection unchanged (not a timeout)', async () => {
    await expect(
      withJobTimeout({
        label: 'boom',
        timeoutMs: 1_000,
        work: async () => {
          throw new Error('work boom');
        },
      }),
    ).rejects.toThrow('work boom');
  });
});

describe('resolveJobTimeoutMs', () => {
  it('defaults when unset, blank, or invalid', () => {
    expect(resolveJobTimeoutMs({})).toBe(DEFAULT_JOB_TIMEOUT_MS);
    expect(resolveJobTimeoutMs({ WORKER_JOB_TIMEOUT_MS: '' })).toBe(DEFAULT_JOB_TIMEOUT_MS);
    expect(resolveJobTimeoutMs({ WORKER_JOB_TIMEOUT_MS: 'abc' })).toBe(DEFAULT_JOB_TIMEOUT_MS);
    expect(resolveJobTimeoutMs({ WORKER_JOB_TIMEOUT_MS: '0' })).toBe(DEFAULT_JOB_TIMEOUT_MS);
    expect(resolveJobTimeoutMs({ WORKER_JOB_TIMEOUT_MS: '-5' })).toBe(DEFAULT_JOB_TIMEOUT_MS);
  });

  it('reads a positive millisecond override', () => {
    expect(resolveJobTimeoutMs({ WORKER_JOB_TIMEOUT_MS: '30000' })).toBe(30_000);
  });
});
