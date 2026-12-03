import { describe, expect, it } from 'vitest';
import { STALE_INDEXING_MS, indexResetAction } from './reset-repo-indexes.js';

const NOW = Date.parse('2026-10-18T12:00:00Z');
const auto = { reviewTriggerMode: 'on_open_and_commit' as const, installationId: 5 };
const manual = { reviewTriggerMode: 'manual' as const, installationId: 5 };
const state = (
  status: 'PENDING' | 'INDEXING' | 'READY' | 'FAILED' | 'DISCONNECTED',
  lastIndexedSha: string | null = null,
  ageMs = 60_000,
) => ({ status, lastIndexedSha, updatedAt: new Date(NOW - ageMs) });
const act = (
  repo: typeof auto | typeof manual,
  s: ReturnType<typeof state> | null,
  opts: { retryFailed?: boolean; queued?: boolean } = {},
) =>
  indexResetAction(repo, s, {
    retryFailed: opts.retryFailed ?? false,
    queued: opts.queued ?? false,
    now: NOW,
  }).action;

describe('indexResetAction', () => {
  it('resets a never-indexed PENDING or FAILED repo to "not indexed"', () => {
    expect(act(manual, state('PENDING'))).toBe('reset');
    expect(act(manual, state('FAILED'))).toBe('reset');
    expect(act(auto, state('FAILED'))).toBe('reset');
  });

  it('restores a repo indexed before: FAILED, or PENDING with no re-index queued', () => {
    expect(act(manual, state('FAILED', 'abc'))).toBe('restore');
    expect(act(auto, state('PENDING', 'abc'))).toBe('restore');
  });

  it('with --retry-failed, re-queues a FAILED repo that reviews on its own', () => {
    expect(act(auto, state('FAILED'), { retryFailed: true })).toBe('retry');
    // Mention-only waits for its first mention; a stale PENDING is just reset.
    expect(act(manual, state('FAILED'), { retryFailed: true })).toBe('reset');
    expect(act(auto, state('PENDING'), { retryFailed: true })).toBe('reset');
    // No installation: nothing could index it.
    expect(
      act({ ...auto, installationId: null } as never, state('FAILED'), { retryFailed: true }),
    ).toBe('reset');
  });

  it('treats an INDEXING row nobody has touched for hours as dead', () => {
    expect(act(manual, state('INDEXING', null, STALE_INDEXING_MS + 1))).toBe('reset');
    expect(act(auto, state('INDEXING', 'abc', STALE_INDEXING_MS + 1))).toBe('restore');
    expect(act(auto, state('INDEXING', null, 5 * 60_000))).toBe('leave');
  });

  it('leaves a repo whose index is queued or running — including one it queued itself', () => {
    expect(act(manual, state('PENDING'), { retryFailed: true, queued: true })).toBe('leave');
    expect(act(auto, state('FAILED'), { retryFailed: true, queued: true })).toBe('leave');
  });

  it('leaves READY, DISCONNECTED and a repo with no row, and says why', () => {
    const why = (s: ReturnType<typeof state> | null, queued = false) =>
      indexResetAction(auto, s, { retryFailed: false, queued, now: NOW }).reason;
    expect(why(state('READY', 'abc'))).toBe('indexed');
    expect(why(state('DISCONNECTED'))).toBe('disconnected');
    expect(why(null)).toBe('not indexed (no state)');
    expect(why(state('PENDING'), true)).toBe('index queued or running');
    expect(why(state('INDEXING'))).toBe('indexing');
  });
});
