import type { Repo } from '@/lib/types';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { RepoStatus, canRetryIndex, repoStatus, shortSha } from './repo-status';

const repo = (over: Partial<Repo> = {}): Repo => ({
  id: 'r1',
  name: 'web',
  fullName: 'acme/web',
  defaultBranch: 'main',
  indexState: 'READY',
  enabled: true,
  lastIndexedSha: 'abc1234def',
  prMiningLimit: 100,
  reviewBranchMode: 'default_only',
  reviewBranchPatterns: [],
  reviewTriggerMode: 'on_open_and_commit',
  reviewCheckMode: 'advisory',
  reviewDependencyPrs: false,
  services: [],
  ...over,
});

const never = { lastIndexedSha: undefined };

afterEach(cleanup);

describe('repoStatus', () => {
  it.each([
    ['ready', repo(), 'Ready'],
    ['off', repo({ enabled: false }), 'Off'],
    ['failed', repo({ indexState: 'FAILED' }), 'Failed'],
    ['indexing', repo({ indexState: 'INDEXING' }), 'Indexing…'],
    ['pending', repo({ indexState: 'PENDING' }), 'Pending'],
    ['not_indexed', repo({ indexState: 'NOT_INDEXED', enabled: false, ...never }), 'Not indexed'],
  ] as const)('%s', (key, r, label) => {
    expect(repoStatus(r)).toMatchObject({ key, label });
  });

  it('lost access wins over off', () => {
    expect(repoStatus(repo({ indexState: 'DISCONNECTED', enabled: false })).key).toBe(
      'disconnected',
    );
  });

  it('an off repo is never "Ready", even with a ready index', () => {
    expect(repoStatus(repo({ enabled: false })).key).toBe('off');
  });

  it('a first index that failed (off, never indexed) shows as failed; one off after indexing is off', () => {
    expect(repoStatus(repo({ indexState: 'FAILED', enabled: false, ...never })).key).toBe('failed');
    expect(repoStatus(repo({ indexState: 'FAILED', enabled: false })).key).toBe('off');
  });

  it('a pending index waiting out GitHub’s rate limit says so', () => {
    expect(
      repoStatus(repo({ indexState: 'PENDING', indexDeferredUntil: '2026-07-01T10:00:00Z' })),
    ).toMatchObject({ key: 'pending', label: 'Waiting for GitHub' });
  });

  it('only a failed or disconnected index can be retried', () => {
    expect(canRetryIndex(repo({ indexState: 'FAILED' }))).toBe(true);
    expect(canRetryIndex(repo({ indexState: 'DISCONNECTED' }))).toBe(true);
    expect(canRetryIndex(repo())).toBe(false);
    expect(canRetryIndex(repo({ indexState: 'FAILED', enabled: false }))).toBe(false);
  });
});

describe('RepoStatus', () => {
  it('says the status in words (the dot is decorative), with the hint on hover', () => {
    render(<RepoStatus repo={repo({ enabled: false })} />);
    const label = screen.getByText('Off');
    expect(label.getAttribute('title')).toMatch(/Nothing is reviewed or mined/);
  });

  it('shows the phase while indexing', () => {
    render(
      <RepoStatus
        repo={repo({
          indexState: 'INDEXING',
          progress: { phase: 'mining_prs', current: 3, total: 9 },
        })}
      />,
    );
    expect(screen.getByText('Mining pull requests · 3/9')).toBeTruthy();
  });
});

describe('shortSha', () => {
  it('keeps GitHub’s 7 characters', () => {
    expect(shortSha('86fd0b0c1f2e')).toBe('86fd0b0');
  });
});
