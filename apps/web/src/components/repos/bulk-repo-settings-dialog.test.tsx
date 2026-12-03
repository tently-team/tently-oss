import type { Repo } from '@/lib/types';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BulkRepoSettingsDialog } from './bulk-repo-settings-dialog';

const mutate = vi.fn();
vi.mock('@/lib/queries/repos', () => ({
  useBulkRepoSettings: () => ({ mutate, isPending: false }),
}));

const repo = (id: string, over: Partial<Repo> = {}): Repo => ({
  id,
  name: id,
  fullName: `acme/${id}`,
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

const repos = () => [
  repo('a'),
  repo('b'),
  repo('c', { reviewCheckMode: 'blocking' }),
  repo('d', { reviewTriggerMode: 'manual' }),
];

afterEach(() => {
  cleanup();
  mutate.mockReset();
});

describe('BulkRepoSettingsDialog', () => {
  it('opens on what most repositories use, and applies nothing until something changes', () => {
    render(<BulkRepoSettingsDialog repos={repos()} open onOpenChange={() => {}} />);
    expect(screen.getByRole('radio', { name: /On open and every commit/ })).toHaveProperty(
      'checked',
      true,
    );
    expect(screen.getByRole('radio', { name: /Advisory/ })).toHaveProperty('checked', true);
    expect(screen.getByText('Change a setting to apply it.')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Apply to/ })).toHaveProperty('disabled', true);
  });

  it('applies only the settings changed, counting the repositories that change', () => {
    render(<BulkRepoSettingsDialog repos={repos()} open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: /Blocking/ }));
    fireEvent.click(screen.getByRole('switch', { name: /dependency-update/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Apply to 4 repositories' }));
    expect(mutate).toHaveBeenCalledWith(
      { settings: { reviewCheckMode: 'blocking', reviewDependencyPrs: true }, repoIds: 'all' },
      expect.anything(),
    );
  });

  it('unifies a setting even when most repositories already have it', () => {
    render(<BulkRepoSettingsDialog repos={repos()} open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: /On open and every commit/ }));
    expect(screen.getByText('1 of 4 repositories will change.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Apply to 1 repository' }));
    expect(mutate).toHaveBeenCalledWith(
      { settings: { reviewTriggerMode: 'on_open_and_commit' }, repoIds: 'all' },
      expect.anything(),
    );
  });

  it('keeps the choices when the repo list is replaced (an indexing event)', async () => {
    const view = render(<BulkRepoSettingsDialog repos={repos()} open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: /Manual only/ }));
    await act(async () => {
      view.rerender(<BulkRepoSettingsDialog repos={repos()} open onOpenChange={() => {}} />);
    });
    expect(screen.getByRole('radio', { name: /Manual only/ })).toHaveProperty('checked', true);
  });

  it('custom branches need at least one branch', () => {
    render(<BulkRepoSettingsDialog repos={repos()} open onOpenChange={() => {}} />);
    fireEvent.click(screen.getByRole('radio', { name: /Specific branches/ }));
    expect(screen.getByText('Add at least one branch.')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Apply to/ })).toHaveProperty('disabled', true);
    fireEvent.change(screen.getByLabelText(/comma-separated/), {
      target: { value: 'release/*' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Apply to 4 repositories' }));
    expect(mutate).toHaveBeenCalledWith(
      {
        settings: { reviewBranchMode: 'custom', reviewBranchPatterns: ['release/*'] },
        repoIds: 'all',
      },
      expect.anything(),
    );
  });

  it('for a selection, says so and changes only the selected repositories', () => {
    const selected = repos().slice(0, 2);
    render(<BulkRepoSettingsDialog repos={selected} selection open onOpenChange={() => {}} />);
    expect(screen.getByText('Settings for 2 selected repositories')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: /Blocking/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Apply to 2 repositories' }));
    expect(mutate).toHaveBeenCalledWith(
      { settings: { reviewCheckMode: 'blocking' }, repoIds: selected.map((r) => r.id) },
      expect.anything(),
    );
  });
});
