import type { Repo } from '@/lib/types';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SettingsPage from './page';

let repos: Repo[];
let canManage = true;
const removeMutate = vi.fn();
let removePending = false;

vi.mock('next/navigation', () => ({ useParams: () => ({ repoId: 'r1' }) }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ role: canManage ? 'owner' : 'member', can: () => canManage }),
}));
vi.mock('@/lib/queries/github', () => ({
  useGithubAccess: () => ({ data: undefined }),
  useGithubAppInfo: () => ({ data: undefined }),
}));
vi.mock('@/lib/queries/repos', () => ({
  useRepos: () => ({ data: repos }),
  useRepoBranches: () => ({ data: [], isLoading: false }),
  useRepoCommit: () => ({ data: null }),
  useUpdateRepoSettings: () => ({ mutate: vi.fn(), isPending: false }),
  useRemoveRepo: () => ({ mutate: removeMutate, isPending: removePending }),
}));
vi.mock('@/components/repos/repo-power', () => ({
  RepoPowerCard: () => null,
  LastIndexed: () => null,
  DeferredNote: () => null,
}));
vi.mock('@/components/layout/document-title', () => ({ DocumentTitle: () => null }));
vi.mock('@/components/connect/copy-block', () => ({ CopyButton: () => null }));
vi.mock('@/components/ui/tooltip', () => ({
  IconTooltip: ({ children }: { children: ReactNode }) => children,
}));

const repo = (over: Partial<Repo> = {}): Repo => ({
  id: 'r1',
  name: 'web',
  fullName: 'acme/web',
  defaultBranch: 'main',
  indexState: 'READY',
  enabled: true,
  lastIndexedSha: 'abc1234',
  prMiningLimit: 100,
  reviewBranchMode: 'default_only',
  reviewBranchPatterns: [],
  reviewTriggerMode: 'on_open_and_commit',
  reviewCheckMode: 'advisory',
  reviewDependencyPrs: false,
  services: [],
  ...over,
});

beforeEach(() => {
  repos = [repo()];
});

afterEach(() => {
  cleanup();
  canManage = true;
  removePending = false;
  removeMutate.mockReset();
});

describe('Repository settings', () => {
  it('is read-only for anyone but an owner: no save bar, no danger zone, and a note', () => {
    canManage = false;
    render(<SettingsPage />);
    expect(screen.getByText('Only owners can change these settings.')).toBeTruthy();
    expect(screen.queryByText('Danger zone')).toBeNull();
    expect(screen.queryByRole('button', { name: /Save changes/ })).toBeNull();
    const radios = screen.getAllByRole('radio') as HTMLInputElement[];
    expect(radios.every((r) => r.closest('fieldset')?.disabled)).toBe(true);
  });

  it('takes the server’s values when the repo changes and nothing is edited', () => {
    const { rerender } = render(<SettingsPage />);
    expect(screen.getByText('All changes saved')).toBeTruthy();
    repos = [repo({ reviewCheckMode: 'blocking' })];
    rerender(<SettingsPage />);
    // Still nothing to save: the form moved with the server.
    expect(screen.getByText('All changes saved')).toBeTruthy();
    expect(
      (screen.getAllByRole('radio') as HTMLInputElement[]).find((r) => r.value === 'blocking')
        ?.checked,
    ).toBe(true);
  });

  it('keeps an edit when the repo changes underneath, and asks before leaving it', () => {
    const { rerender } = render(<SettingsPage />);
    const manual = (screen.getAllByRole('radio') as HTMLInputElement[]).find(
      (r) => r.value === 'manual',
    );
    fireEvent.click(manual!);
    expect(screen.getByText('Unsaved changes')).toBeTruthy();
    repos = [repo({ reviewCheckMode: 'blocking' })];
    rerender(<SettingsPage />);
    expect(screen.getByText('Unsaved changes')).toBeTruthy();
    expect(manual?.checked).toBe(true);

    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);

    // An in-app link asks first; cancelling stays put.
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const link = document.createElement('a');
    link.href = '/repos';
    document.body.appendChild(link);
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    act(() => {
      link.dispatchEvent(click);
    });
    expect(confirm).toHaveBeenCalled();
    expect(click.defaultPrevented).toBe(true);
    link.remove();
    confirm.mockRestore();
  });

  it('delete waits for the server: the dialog stays until it answers', () => {
    render(<SettingsPage />);
    fireEvent.click(screen.getByRole('button', { name: /^Delete$/ }));
    fireEvent.change(screen.getByLabelText(/to confirm/), { target: { value: 'acme/web' } });
    fireEvent.click(screen.getByRole('button', { name: /Delete this repository/ }));
    expect(removeMutate).toHaveBeenCalledWith({ id: 'r1', manageUrl: null });
    // Still open (the mutation navigates once the server confirms).
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
});
