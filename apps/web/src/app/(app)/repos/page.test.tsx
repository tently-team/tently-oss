import type { Repo } from '@/lib/types';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ReposPage from './page';

let repos: Repo[];
const setEnabled = vi.fn();
const router = { replace: vi.fn() };
// What the bulk dialogs were opened with.
let bulkIndex: { open: boolean; ids: string[] } = { open: false, ids: [] };
let bulkSettings: { open: boolean; ids: string[]; selection: boolean } = {
  open: false,
  ids: [],
  selection: false,
};

vi.mock('next/navigation', () => ({ useRouter: () => router }));
vi.mock('@/lib/permissions', () => ({
  Can: ({ children }: { children: ReactNode }) => children,
  usePermissions: () => ({ role: 'owner', can: () => true }),
}));
vi.mock('@/lib/queries/repos', () => ({
  useRepos: () => ({ data: repos }),
  useSetReposEnabled: () => ({ mutate: setEnabled, isPending: false }),
  useReindexRepo: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock('@/components/ui/tooltip', () => ({
  IconTooltip: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/components/repos/index-repo-dialog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/repos/index-repo-dialog')>()),
  useIndexFlow: () => ({ start: vi.fn(), startingId: null, dialog: null }),
}));
vi.mock('@/components/repos/bulk-index-dialog', () => ({
  BulkIndexDialog: (p: { open: boolean; repos: Repo[] }) => {
    bulkIndex = { open: p.open, ids: p.repos.map((r) => r.id) };
    return null;
  },
}));
vi.mock('@/components/repos/bulk-repo-settings-dialog', () => ({
  BulkRepoSettingsDialog: (p: { open: boolean; repos: Repo[]; selection?: boolean }) => {
    bulkSettings = { open: p.open, ids: p.repos.map((r) => r.id), selection: !!p.selection };
    return null;
  },
}));
vi.mock('@/components/layout/add-repo-dialog', () => ({ AddRepoDialog: () => null }));
vi.mock('@/components/repos/reindex-dialog', () => ({ ReindexDialog: () => null }));
vi.mock('@/components/repos/repo-avatar', () => ({ RepoAvatar: () => null }));
vi.mock('@/components/repos/repo-status', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/repos/repo-status')>()),
  RepoStatus: () => null,
  notIndexedHint: () => '',
}));

const repo = (name: string, over: Partial<Repo> = {}): Repo => ({
  id: name,
  name,
  fullName: `acme/${name}`,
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
const fresh = (name: string): Repo => repo(name, { enabled: false, indexState: 'NOT_INDEXED' });

/** The repo names in the order the list shows them. */
const rowNames = () =>
  screen
    .getAllByRole('checkbox', { name: /^Select acme\// })
    .map((c) => c.getAttribute('aria-label')?.replace('Select acme/', ''));
const check = (name: string, init: MouseEventInit = {}) =>
  fireEvent.click(screen.getByRole('checkbox', { name: `Select acme/${name}` }), init);

beforeEach(() => {
  repos = [
    fresh('alpha'),
    repo('beta', { enabled: false }), // paused: off, keeps its index
    fresh('gamma'),
    repo('delta'), // active
    repo('epsilon', { indexState: 'FAILED' }), // needs attention
    fresh('zeta'),
  ];
});

afterEach(() => {
  cleanup();
  setEnabled.mockReset();
});

describe('ReposPage', () => {
  it('sorts by status — needs attention, active, paused, not indexed — and counts each', () => {
    render(<ReposPage />);
    expect(rowNames()).toEqual(['epsilon', 'delta', 'beta', 'alpha', 'gamma', 'zeta']);
    const tabs = screen.getByRole('tablist');
    expect(within(tabs).getByRole('tab', { name: /Active/ }).textContent).toContain('1');
    expect(within(tabs).getByRole('tab', { name: /Not indexed/ }).textContent).toContain('3');
    expect(within(tabs).getByRole('tab', { name: /Needs attention/ })).toBeTruthy();
  });

  it('filters to a status', () => {
    render(<ReposPage />);
    fireEvent.mouseDown(screen.getByRole('tab', { name: /Not indexed/ }));
    expect(rowNames()).toEqual(['alpha', 'gamma', 'zeta']);
    expect(screen.getByText('3 of 6 repositories')).toBeTruthy();
  });

  it('offers what fits the selection, each action counting the repos it applies to', () => {
    render(<ReposPage />);
    check('alpha');
    check('beta');
    expect(screen.getByText('2 selected')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Turn off/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Turn on 1' }));
    expect(setEnabled).toHaveBeenCalledWith(
      { repoIds: ['beta'], enabled: true },
      expect.anything(),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Index 1' }));
    expect(bulkIndex).toEqual({ open: true, ids: ['alpha'] });

    fireEvent.click(screen.getByRole('button', { name: 'Settings for the 2 selected' }));
    expect(bulkSettings).toEqual({ open: true, ids: ['beta', 'alpha'], selection: true });
  });

  it('shift-click selects the rows in between; the header box selects all, or clears', () => {
    render(<ReposPage />);
    check('delta');
    check('gamma', { shiftKey: true });
    // delta, beta, alpha, gamma in the list's order.
    expect(screen.getByText('4 selected')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Index 2' })).toBeTruthy();

    const header = screen.getByRole('checkbox', { name: 'Select all 6 shown' }) as HTMLInputElement;
    expect(header.indeterminate).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Select all 6' }));
    expect(screen.getByText('6 selected')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Clear the selection' }));
    expect(screen.queryByText(/selected$/)).toBeNull();
  });

  it('drops what a filter hides from the selection', () => {
    render(<ReposPage />);
    check('alpha');
    check('delta');
    fireEvent.mouseDown(screen.getByRole('tab', { name: /Not indexed/ }));
    expect(screen.getByText('1 selected')).toBeTruthy();
    fireEvent.mouseDown(screen.getByRole('tab', { name: /All/ }));
    expect(screen.getByText('1 selected')).toBeTruthy();
  });

  it('searches, with a way to clear it when nothing matches', () => {
    render(<ReposPage />);
    fireEvent.change(screen.getByRole('textbox', { name: 'Search repositories' }), {
      target: { value: 'nope' },
    });
    expect(screen.getByText('No repositories match.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(rowNames()).toHaveLength(6);
  });

  it('keeps an install request waiting for approval up until repositories arrive', () => {
    window.localStorage.clear();
    window.history.replaceState(null, '', '/repos?install=requested');
    const { unmount } = render(<ReposPage />);
    expect(screen.getByText('Install requested')).toBeTruthy();
    expect(router.replace).toHaveBeenCalledWith('/repos');
    unmount();

    // Back later, same repositories: still waiting.
    window.history.replaceState(null, '', '/repos');
    const again = render(<ReposPage />);
    expect(screen.getByText('Install requested')).toBeTruthy();
    again.unmount();

    // An owner approved it and a repository arrived: gone for good.
    repos = [...repos, repo('eta')];
    render(<ReposPage />);
    expect(screen.queryByText('Install requested')).toBeNull();
  });

  it('can dismiss the install request notice', () => {
    window.localStorage.clear();
    window.history.replaceState(null, '', '/repos?install=requested');
    render(<ReposPage />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss the install request notice' }));
    expect(screen.queryByText('Install requested')).toBeNull();
    expect(window.localStorage.getItem('tently:install-requested')).toBeNull();
  });

  it('shows a short sha with the full one on hover, and a disconnected repo needs attention', () => {
    repos = [
      repo('delta', {
        lastIndexedSha: '86fd0b0c1f2e3d4c5b6a',
        indexUpdatedAt: '2026-07-01T00:00:00Z',
      }),
      repo('omega', { indexState: 'DISCONNECTED' }),
    ];
    render(<ReposPage />);
    const sha = screen.getByText('86fd0b0');
    expect(sha.getAttribute('title')).toBe('86fd0b0c1f2e3d4c5b6a');
    fireEvent.mouseDown(screen.getByRole('tab', { name: /Needs attention/ }));
    expect(rowNames()).toEqual(['omega']);
  });
});
