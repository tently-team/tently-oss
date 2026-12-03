import { describe, expect, it, vi } from 'vitest';
import type { PrCheckoutHandle } from './checkout.js';
import type { IndexableCodeGraph } from './codegraph.js';
import {
  localReviewWorkspace,
  once,
  resolveReviewConcurrency,
  resolveReviewSandbox,
} from './review-workspace.js';

const ARGS = { installationId: 1, fullName: 'acme/w', prNumber: 3, baseRef: 'main', repoId: 'r1' };

function fakes(opts: { indexFails?: boolean } = {}) {
  const order: string[] = [];
  const handle: PrCheckoutHandle = {
    dir: '/tmp/checkout',
    headSha: 'head',
    mergeBase: 'base',
    cleanup: vi.fn(async () => {
      order.push('checkout.cleanup');
    }),
  };
  const graph = {
    index: vi.fn(async () => {
      if (opts.indexFails) throw new Error('index blew up');
    }),
    close: vi.fn(async () => {
      order.push('graph.close');
    }),
  } as unknown as IndexableCodeGraph;
  const prCheckout = vi.fn(async () => handle);
  const createCodeGraph = vi.fn(() => graph);
  return { order, handle, graph, prCheckout, createCodeGraph };
}

describe('localReviewWorkspace', () => {
  it('checks out, indexes, and exposes the head/merge-base pair', async () => {
    const f = fakes();
    const ws = await localReviewWorkspace(f.prCheckout, f.createCodeGraph)(ARGS);
    expect(f.prCheckout).toHaveBeenCalledWith(1, 'acme/w', { prNumber: 3, baseRef: 'main' });
    expect(f.createCodeGraph).toHaveBeenCalledWith({ cwd: '/tmp/checkout', repoName: 'r1' });
    expect(f.graph.index).toHaveBeenCalledOnce();
    expect(ws).toMatchObject({ headSha: 'head', mergeBase: 'base', codeGraph: f.graph });
  });

  it('cleanup releases the engine BEFORE deleting its checkout, and only once', async () => {
    const f = fakes();
    const ws = await localReviewWorkspace(f.prCheckout, f.createCodeGraph)(ARGS);
    await ws.cleanup();
    await ws.cleanup();
    expect(f.order).toEqual(['graph.close', 'checkout.cleanup']);
  });

  it('cleans up the checkout when indexing fails', async () => {
    const f = fakes({ indexFails: true });
    await expect(localReviewWorkspace(f.prCheckout, f.createCodeGraph)(ARGS)).rejects.toThrow(
      /index blew up/,
    );
    expect(f.handle.cleanup).toHaveBeenCalledOnce();
  });
});

describe('resolveReviewSandbox', () => {
  it('opts into e2b only on the exact value', () => {
    expect(resolveReviewSandbox({ REVIEW_SANDBOX: 'e2b' })).toBe('e2b');
    expect(resolveReviewSandbox({ REVIEW_SANDBOX: 'E2B' })).toBe('local');
    expect(resolveReviewSandbox({})).toBe('local');
  });
});

describe('resolveReviewConcurrency', () => {
  it('runs 20 reviews at once on E2B and one at a time locally', () => {
    expect(resolveReviewConcurrency('e2b', {})).toBe(20);
    expect(resolveReviewConcurrency('local', {})).toBe(1);
  });

  it('takes REVIEW_CONCURRENCY when it is a positive integer, else the default', () => {
    expect(resolveReviewConcurrency('e2b', { REVIEW_CONCURRENCY: '8' })).toBe(8);
    for (const bad of ['0', '-3', '2.5', 'many', ' ']) {
      expect(resolveReviewConcurrency('e2b', { REVIEW_CONCURRENCY: bad })).toBe(20);
    }
  });
});

describe('once', () => {
  it('runs the function a single time and swallows its failure', async () => {
    const fn = vi.fn(async () => {
      throw new Error('kill failed');
    });
    const run = once(fn);
    await expect(run()).resolves.toBeUndefined();
    await run();
    expect(fn).toHaveBeenCalledOnce();
  });
});
