import type { GithubAccess, GithubRepo } from '@/lib/api';
import type { Repo } from '@/lib/types';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AddRepoDialog } from './add-repo-dialog';

let access: GithubAccess;
let known: Repo[] = [];
let canManage = true;
const refetch = vi.fn();
const start = vi.fn();
const INSTALL_URL = 'https://github.com/apps/tently-review/installations/new';

vi.mock('@/lib/queries/github', () => ({
  useGithubAccess: () => ({
    data: access,
    isPending: false,
    isError: false,
    isFetching: false,
    refetch,
  }),
  useGithubAppInfo: () => ({ data: { configured: true, installUrl: INSTALL_URL } }),
}));
vi.mock('@/lib/queries/mode', () => ({ useDataMode: () => 'live' }));
vi.mock('@/lib/queries/repos', () => ({ useRepos: () => ({ data: known }) }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ role: canManage ? 'owner' : 'member', can: () => canManage }),
}));
vi.mock('@/components/repos/index-repo-dialog', () => ({
  // Never indexed: no index state, no index.
  needsFirstIndex: (r: Repo) => r.indexState === 'NOT_INDEXED' && !r.lastIndexedSha,
  useIndexFlow: () => ({ start, startingId: null, dialog: null }),
}));
vi.mock('@/components/repos/repo-avatar', () => ({ RepoAvatar: () => null }));

const ghRepo = (githubRepoId: number, fullName: string, installationId: number): GithubRepo => ({
  githubRepoId,
  fullName,
  defaultBranch: 'main',
  installationId,
  alreadyAdded: false,
  claimedElsewhere: false,
});

const personal = {
  id: 11,
  login: 'octocat',
  accountType: 'User' as const,
  repositorySelection: 'selected' as const,
  settingsUrl: 'https://github.com/settings/installations/11',
};
const org = {
  id: 22,
  login: 'acme',
  accountType: 'Organization' as const,
  repositorySelection: 'all' as const,
  settingsUrl: 'https://github.com/organizations/acme/settings/installations/22',
};

afterEach(() => {
  cleanup();
  refetch.mockReset();
  start.mockReset();
  known = [];
  canManage = true;
});

const inTently = (fullName: string, over: Partial<Repo>): Repo => ({
  id: fullName,
  name: fullName.split('/')[1] ?? fullName,
  fullName,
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

describe('AddRepoDialog', () => {
  it('links each account straight to where its repositories are picked, in a new tab', () => {
    access = {
      repos: [ghRepo(1, 'octocat/app', 11), ghRepo(2, 'octocat/lib', 11)],
      installations: [org, personal],
    };
    render(<AddRepoDialog open onOpenChange={() => {}} />);

    const choose = screen.getByRole('link', { name: /Choose repositories for octocat/ });
    expect(choose.getAttribute('href')).toBe(personal.settingsUrl);
    expect(choose.getAttribute('target')).toBe('_blank');
    expect(screen.getByText('Personal · 2 repositories selected')).toBeTruthy();

    const manage = screen.getByRole('link', { name: /Manage for acme/ });
    expect(manage.getAttribute('href')).toBe(org.settingsUrl);
    expect(screen.getByText('Organization · All repositories')).toBeTruthy();

    const install = screen.getByRole('link', { name: /Install on another account/ });
    expect(install.getAttribute('href')).toBe(INSTALL_URL);
    expect(install.getAttribute('target')).toBe('_blank');
  });

  it('after GitHub opens, says to come back, and marks the repos granted there as new', () => {
    access = { repos: [ghRepo(1, 'octocat/app', 11)], installations: [personal] };
    const { rerender } = render(<AddRepoDialog open onOpenChange={() => {}} />);
    expect(screen.queryByRole('status')).toBeNull();

    fireEvent.click(screen.getByRole('link', { name: /Choose repositories for octocat/ }));
    expect(screen.getByRole('status').textContent).toContain('come back to this tab');
    fireEvent.click(screen.getByRole('button', { name: /Refresh the repositories/ }));
    expect(refetch).toHaveBeenCalledTimes(1);

    // Back from GitHub: the list refetched with the repo granted there.
    access = {
      repos: [ghRepo(1, 'octocat/app', 11), ghRepo(3, 'octocat/new-one', 11)],
      installations: [personal],
    };
    rerender(<AddRepoDialog open onOpenChange={() => {}} />);
    expect(screen.getByRole('status').textContent).toContain('1 new repository from GitHub');
    const row = screen.getByText('octocat/new-one').closest('li');
    expect(row?.textContent).toContain('New');
    expect(screen.getByText('octocat/app').closest('li')?.textContent).not.toContain('New');
  });

  it('a slim Index on each row hands the repo to the index flow and closes the dialog', () => {
    access = { repos: [ghRepo(1, 'octocat/app', 11)], installations: [personal] };
    const onOpenChange = vi.fn();
    render(<AddRepoDialog open onOpenChange={onOpenChange} />);
    const index = screen.getByRole('button', { name: 'Index octocat/app' });
    expect(index.className).toContain('h-5');
    fireEvent.click(index);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(start).toHaveBeenCalledWith({ gh: access.repos[0] });
  });

  it('with the App installed nowhere, offers the install as the one action', () => {
    access = { repos: [], installations: [] };
    render(<AddRepoDialog open onOpenChange={() => {}} />);
    expect(
      screen.getByText('The Tently App isn’t installed on any repositories yet.'),
    ).toBeTruthy();
    const install = screen.getByRole('link', { name: /Install the Tently app on GitHub/ });
    expect(install.getAttribute('href')).toBe(INSTALL_URL);
    // A first install stays in this tab: GitHub's setup callback lands on /onboarding.
    expect(install.getAttribute('target')).toBeNull();
    fireEvent.click(install);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByText(/Choose which repositories/)).toBeNull();
  });

  it('says where each repo in Tently stands — a failed or disconnected one isn’t “Indexed”', () => {
    access = {
      repos: [
        ghRepo(1, 'octocat/app', 11),
        ghRepo(2, 'octocat/lib', 11),
        ghRepo(3, 'octocat/web', 11),
      ],
      installations: [personal],
    };
    known = [
      inTently('octocat/app', {}),
      inTently('octocat/lib', { indexState: 'FAILED' }),
      inTently('octocat/web', { indexState: 'DISCONNECTED' }),
    ];
    render(<AddRepoDialog open onOpenChange={() => {}} />);
    expect(screen.getByText('octocat/app').closest('li')?.textContent).toContain('Ready');
    expect(screen.getByText('octocat/lib').closest('li')?.textContent).toContain('Failed');
    expect(screen.getByText('octocat/web').closest('li')?.textContent).toContain('Disconnected');
    expect(screen.queryByText('Indexed')).toBeNull();
  });

  it('anyone but an owner sees the list, no Index or install, and who to ask', () => {
    canManage = false;
    access = { repos: [ghRepo(1, 'octocat/app', 11)], installations: [personal] };
    render(<AddRepoDialog open onOpenChange={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Index octocat/app' })).toBeNull();
    expect(screen.queryByRole('link', { name: /Choose repositories/ })).toBeNull();
    expect(screen.getByText(/Ask an owner of this workspace/)).toBeTruthy();
  });
});
