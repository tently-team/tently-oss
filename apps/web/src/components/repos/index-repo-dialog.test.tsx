import type { Repo } from '@/lib/types';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IndexRepoDialog, needsFirstIndex } from './index-repo-dialog';

const mutate = vi.fn();

vi.mock('@/lib/queries/repos', () => ({
  useIndexRepo: () => ({ mutate, isPending: false }),
}));

const repo = (over: Partial<Repo> = {}): Repo => ({
  id: 'r1',
  name: 'web-platform',
  fullName: 'acme-inc/web-platform',
  defaultBranch: 'main',
  indexState: 'NOT_INDEXED',
  prMiningLimit: 100,
  reviewBranchMode: 'default_only',
  reviewBranchPatterns: [],
  reviewTriggerMode: 'on_open_and_commit',
  reviewCheckMode: 'advisory',
  reviewDependencyPrs: false,
  services: [],
  enabled: false,
  ...over,
});

afterEach(() => {
  cleanup();
  mutate.mockReset();
});

describe('needsFirstIndex', () => {
  it('only a repo never indexed and with no first index under way', () => {
    expect(needsFirstIndex(repo())).toBe(true);
    expect(needsFirstIndex(repo({ enabled: true }))).toBe(true);
    expect(needsFirstIndex(repo({ indexState: 'FAILED' }))).toBe(true);
    expect(needsFirstIndex(repo({ enabled: true, indexState: 'PENDING' }))).toBe(false);
    expect(needsFirstIndex(repo({ enabled: true, indexState: 'FAILED' }))).toBe(false);
    expect(needsFirstIndex(repo({ indexState: 'READY' }))).toBe(false);
    expect(needsFirstIndex(repo({ indexState: 'INDEXING' }))).toBe(false);
    expect(needsFirstIndex(repo({ lastIndexedSha: 'abc' }))).toBe(false);
  });
});

describe('IndexRepoDialog', () => {
  it('asks how to review it, then indexes with that mode and the PR budget', () => {
    const target = { repo: repo({ reviewTriggerMode: 'manual' }) };
    render(<IndexRepoDialog target={target} onOpenChange={() => {}} />);
    fireEvent.click(screen.getByLabelText(/On open only/));
    fireEvent.click(screen.getByRole('button', { name: 'Index' }));
    expect(mutate).toHaveBeenCalledWith(
      {
        repo: target.repo,
        reviewTriggerMode: 'on_open',
        prMiningLimit: 100,
        open: false,
      },
      expect.anything(),
    );
  });

  it('never mentions a plan, a slot or a fee', () => {
    render(<IndexRepoDialog target={{ repo: repo() }} onOpenChange={() => {}} />);
    expect(screen.queryByText(/slot|plan|fee|upgrade/i)).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });
});
