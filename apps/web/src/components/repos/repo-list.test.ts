import type { Repo } from '@/lib/types';
import { describe, expect, it } from 'vitest';
import { isRepoSort, repoStage, sortRepos } from './repo-list';

const repo = (fullName: string, over: Partial<Repo> = {}): Repo => ({
  id: fullName,
  name: fullName.split('/')[1] ?? fullName,
  fullName,
  defaultBranch: 'main',
  indexState: 'READY',
  prMiningLimit: 100,
  reviewBranchMode: 'default_only',
  reviewBranchPatterns: [],
  reviewTriggerMode: 'on_open_and_commit',
  reviewCheckMode: 'advisory',
  reviewDependencyPrs: false,
  services: [],
  enabled: true,
  ...over,
});
const fresh = { enabled: false, indexState: 'NOT_INDEXED' } as const;

describe('repoStage', () => {
  it('places each repo', () => {
    expect(repoStage(repo('a/ready'))).toBe('active');
    expect(repoStage(repo('a/indexing', { indexState: 'INDEXING' }))).toBe('active');
    expect(repoStage(repo('a/off', { enabled: false }))).toBe('paused');
    expect(repoStage(repo('a/new', fresh))).toBe('not_indexed');
    expect(repoStage(repo('a/failed', { indexState: 'FAILED' }))).toBe('attention');
    // Off: a failed re-index is the owner's to retry when they turn it on…
    expect(
      repoStage(
        repo('a/off-failed', { enabled: false, indexState: 'FAILED', lastIndexedSha: 'abc' }),
      ),
    ).toBe('paused');
    // …but a disconnected one needs reconnecting on GitHub.
    expect(
      repoStage(
        repo('a/gone', { enabled: false, indexState: 'DISCONNECTED', lastIndexedSha: 'abc' }),
      ),
    ).toBe('attention');
  });
});

describe('sortRepos', () => {
  const list = [
    repo('zed/beta', fresh),
    repo('acme/Alpha'),
    repo('acme/gamma', { enabled: false }),
    repo('zed/delta', { indexState: 'FAILED' }),
  ];
  const names = (sorted: Repo[]) => sorted.map((r) => r.fullName);

  it('by status, then name', () => {
    expect(names(sortRepos(list, 'status'))).toEqual([
      'zed/delta',
      'acme/Alpha',
      'acme/gamma',
      'zed/beta',
    ]);
  });

  it('by name either way, ignoring case', () => {
    expect(names(sortRepos(list, 'name'))).toEqual([
      'acme/Alpha',
      'zed/beta',
      'zed/delta',
      'acme/gamma',
    ]);
    expect(names(sortRepos(list, 'name_desc'))).toEqual([
      'acme/gamma',
      'zed/delta',
      'zed/beta',
      'acme/Alpha',
    ]);
  });

  it('by account, then name — without touching the input', () => {
    const before = names(list);
    expect(names(sortRepos(list, 'owner'))).toEqual([
      'acme/Alpha',
      'acme/gamma',
      'zed/beta',
      'zed/delta',
    ]);
    expect(names(list)).toEqual(before);
  });

  it('knows its sorts (a remembered one may be stale)', () => {
    expect(isRepoSort('owner')).toBe(true);
    expect(isRepoSort('newest')).toBe(false);
    expect(isRepoSort(null)).toBe(false);
  });
});
