import type { RepoDefaults } from '@/lib/api';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RepoDefaultsSettings } from './repo-defaults-settings';

const save = vi.fn();
const applyAll = vi.fn();
let canManage = true;

const SAVED: RepoDefaults = {
  newRepoEnabled: false,
  reviewTriggerMode: 'on_open_and_commit',
  reviewCheckMode: 'advisory',
  reviewBranchMode: 'default_only',
  reviewBranchPatterns: [],
  reviewDependencyPrs: false,
  prMiningLimit: 100,
};

vi.mock('@/lib/queries/repo-defaults', () => ({
  useRepoDefaults: () => ({ data: { defaults: SAVED, saved: false }, isError: false }),
  useSetRepoDefaults: () => ({ mutate: save, isPending: false }),
}));
vi.mock('@/lib/queries/repos', () => ({
  useBulkRepoSettings: () => ({ mutate: applyAll, isPending: false }),
  useRepos: () => ({ data: [{ id: 'a' }, { id: 'b' }] }),
}));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ can: () => canManage }),
}));

afterEach(() => {
  cleanup();
  save.mockReset();
  applyAll.mockReset();
  canManage = true;
});

describe('RepoDefaultsSettings', () => {
  it('saves only once something changed, with custom branches parsed', () => {
    render(<RepoDefaultsSettings />);
    const saveButton = () => screen.getByRole('button', { name: 'Save defaults' });
    expect(saveButton()).toHaveProperty('disabled', true);

    fireEvent.click(screen.getByRole('radio', { name: /Manual only/ }));
    fireEvent.click(screen.getByRole('radio', { name: /Specific branches/ }));
    // Custom without a branch can't be saved.
    expect(saveButton()).toHaveProperty('disabled', true);
    fireEvent.change(screen.getByLabelText(/comma-separated/), {
      target: { value: 'release/*, develop' },
    });
    fireEvent.click(screen.getByRole('switch', { name: /granted later/ }));
    fireEvent.click(saveButton());

    expect(save).toHaveBeenCalledWith({
      ...SAVED,
      newRepoEnabled: true,
      reviewTriggerMode: 'manual',
      reviewBranchMode: 'custom',
      reviewBranchPatterns: ['release/*', 'develop'],
    });
  });

  it('refuses a PR budget outside 1–1000', () => {
    render(<RepoDefaultsSettings />);
    fireEvent.change(screen.getByLabelText('Merged pull requests to mine'), {
      target: { value: '0' },
    });
    expect(screen.getByText('Enter a number from 1 to 1000.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Save defaults' })).toHaveProperty('disabled', true);
  });

  it('applies the settings (not "start on") to every repository after a confirm', () => {
    render(<RepoDefaultsSettings />);
    fireEvent.click(screen.getByRole('radio', { name: /Blocking/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Apply to all 2 repositories' }));
    fireEvent.click(screen.getByRole('button', { name: 'Apply to all' }));
    expect(applyAll).toHaveBeenCalledWith({
      settings: {
        reviewTriggerMode: 'on_open_and_commit',
        reviewCheckMode: 'blocking',
        reviewDependencyPrs: false,
        reviewBranchMode: 'default_only',
        reviewBranchPatterns: [],
        prMiningLimit: 100,
      },
    });
  });

  it('is read-only for someone who cannot manage repositories', () => {
    canManage = false;
    render(<RepoDefaultsSettings />);
    expect(screen.queryByRole('button', { name: 'Save defaults' })).toBeNull();
    // Disabled through its fieldset.
    expect(screen.getByRole('radio', { name: /Manual only/ }).matches(':disabled')).toBe(true);
  });
});
