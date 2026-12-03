import type { Repo } from '@/lib/types';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BulkIndexDialog } from './bulk-index-dialog';

const mutate = vi.fn();

vi.mock('@/lib/queries/repos', () => ({
  useIndexRepos: () => ({ mutate, isPending: false }),
}));

const repo = (id: string, over: Partial<Repo> = {}): Repo => ({
  id,
  name: id,
  fullName: `acme/${id}`,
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

describe('BulkIndexDialog', () => {
  it('indexes them all with one review mode and budget, starting from the one most have', () => {
    const repos = [
      repo('a', { reviewTriggerMode: 'manual' }),
      repo('b', { reviewTriggerMode: 'manual' }),
      repo('c'),
    ];
    render(<BulkIndexDialog repos={repos} open onOpenChange={() => {}} />);
    expect(screen.getByRole('radio', { name: /Manual only/ })).toHaveProperty('checked', true);
    fireEvent.click(screen.getByLabelText(/On open only/));
    fireEvent.click(screen.getByRole('button', { name: 'Index 3 repositories' }));
    expect(mutate).toHaveBeenCalledWith(
      { repoIds: ['a', 'b', 'c'], reviewTriggerMode: 'on_open', prMiningLimit: 100 },
      expect.anything(),
    );
  });

  it('indexes any number of repositories: no plan, slot or fee', () => {
    const repos = Array.from({ length: 30 }, (_, i) => repo(`r${i}`));
    render(<BulkIndexDialog repos={repos} open onOpenChange={() => {}} />);
    expect(screen.queryByText(/slot|plan|fee|upgrade/i)).toBeNull();
    expect(screen.getByRole('button', { name: 'Index 30 repositories' })).toBeTruthy();
  });
});
