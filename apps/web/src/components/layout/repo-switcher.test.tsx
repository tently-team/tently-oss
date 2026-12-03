import type { Repo } from '@/lib/types';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RepoSwitcher } from './repo-switcher';

let repos: Repo[];
let canManage = true;
let retryFor: string | null = null;

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/repos',
}));
vi.mock('@/lib/scope', () => ({ useScope: () => ({ activeRepoId: 'all' }) }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ role: canManage ? 'owner' : 'viewer', can: () => canManage }),
}));
vi.mock('@/lib/queries/repos', () => ({
  useRepos: () => ({ data: repos }),
  useReindexRepo: () => ({ mutate: vi.fn(), isPending: false, variables: undefined }),
}));
vi.mock('@/components/repos/index-repo-dialog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/repos/index-repo-dialog')>()),
  useIndexFlow: () => ({ start: vi.fn(), startingId: null, dialog: null }),
}));
vi.mock('@/components/repos/reindex-dialog', () => ({
  ReindexDialog: ({ repo }: { repo: Repo | null }) => {
    retryFor = repo?.id ?? null;
    return null;
  },
}));
vi.mock('./add-repo-dialog', () => ({ AddRepoDialog: () => null }));
vi.mock('@/components/repos/repo-avatar', () => ({ RepoAvatar: () => null }));
// The menu rendered inline: what it offers is what's under test, not Radix.
vi.mock('@/components/ui/dropdown-menu', () => {
  const Pass = ({ children }: { children?: ReactNode }) => <>{children}</>;
  return {
    DropdownMenu: Pass,
    DropdownMenuTrigger: Pass,
    DropdownMenuContent: ({ children }: { children?: ReactNode }) => (
      <div role="menu">{children}</div>
    ),
    DropdownMenuItem: ({
      children,
      onSelect,
      onClick,
      'aria-label': label,
    }: {
      children?: ReactNode;
      onSelect?: () => void;
      onClick?: () => void;
      'aria-label'?: string;
    }) => (
      <div
        role="menuitem"
        tabIndex={-1}
        aria-label={label}
        onClick={onSelect ?? onClick}
        onKeyDown={() => {}}
      >
        {children}
      </div>
    ),
    DropdownMenuLabel: Pass,
    DropdownMenuSeparator: () => null,
  };
});

const repo = (name: string, over: Partial<Repo> = {}): Repo => ({
  id: name,
  name,
  fullName: `acme/${name}`,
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

afterEach(() => {
  cleanup();
  canManage = true;
  retryFor = null;
});

describe('RepoSwitcher', () => {
  it('says each repo’s status in words, and Retry is a menu item of its own', () => {
    repos = [repo('web'), repo('api', { indexState: 'FAILED' })];
    render(<RepoSwitcher />);
    const menu = screen.getByRole('menu');
    expect(within(menu).getByText('Failed')).toBeTruthy();
    // Ready isn't shouted, but it's there for a screen reader.
    expect(within(menu).getByText('Ready').className).toContain('sr-only');

    const retry = screen.getByRole('menuitem', { name: 'Retry indexing acme/api' });
    expect(within(retry).queryByRole('button')).toBeNull();
    fireEvent.click(retry);
    expect(retryFor).toBe('api');
  });

  it('anyone but an owner gets no Retry, settings or Add — and who to ask', () => {
    canManage = false;
    repos = [repo('web'), repo('api', { indexState: 'FAILED' })];
    render(<RepoSwitcher />);
    expect(screen.queryByRole('menuitem', { name: /Retry indexing/ })).toBeNull();
    expect(screen.queryByText(/Add repository/)).toBeNull();
    expect(screen.queryByText(/Repository settings|Manage repositories/)).toBeNull();
    expect(screen.getByText(/Ask an owner to add, index or change repositories/)).toBeTruthy();
  });
});
