import type { Repo } from '@/lib/types';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeferredNote, RepoOffBanner, RepoPowerCard } from './repo-power';

let canManage = true;
const start = vi.fn();
const turn = vi.fn();
const INSTALL_URL = 'https://github.com/apps/tently/installations/new';
const SETTINGS_URL = 'https://github.com/organizations/acme/settings/installations/42';

vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ role: canManage ? 'owner' : 'member', can: () => canManage }),
}));
vi.mock('@/lib/queries/mode', () => ({ useDataMode: () => 'live' }));
vi.mock('@/lib/queries/github', () => ({
  useGithubAccess: () => ({
    data: {
      repos: [],
      installations: [
        {
          id: 42,
          login: 'acme',
          accountType: 'Organization',
          repositorySelection: 'all',
          settingsUrl: SETTINGS_URL,
        },
      ],
    },
  }),
  useGithubAppInfo: () => ({ data: { configured: true, installUrl: INSTALL_URL } }),
}));
vi.mock('@/lib/queries/repos', () => ({
  useSetReposEnabled: () => ({ mutate: turn, isPending: false }),
  useReindexRepo: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock('@/components/repos/index-repo-dialog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/repos/index-repo-dialog')>()),
  useIndexFlow: () => ({ start, startingId: null, dialog: null }),
}));
vi.mock('@/components/repos/reindex-dialog', () => ({
  ReindexDialog: ({ open }: { open: boolean }) => (open ? <div>reindex dialog</div> : null),
}));
vi.mock('@/components/ui/switch', () => ({
  Switch: (p: { checked: boolean; disabled?: boolean; 'aria-label'?: string }) => (
    <input
      type="checkbox"
      readOnly
      checked={p.checked}
      disabled={p.disabled}
      aria-label={p['aria-label']}
    />
  ),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const repo = (over: Partial<Repo> = {}): Repo => ({
  id: 'r1',
  name: 'web',
  fullName: 'acme/web',
  defaultBranch: 'main',
  indexState: 'READY',
  enabled: true,
  lastIndexedSha: 'abc1234',
  installationId: 42,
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
  start.mockReset();
  turn.mockReset();
});

describe('RepoOffBanner', () => {
  it('says nothing for a repository that is working', () => {
    const { container } = render(<RepoOffBanner repo={repo()} />);
    expect(container.textContent).toBe('');
  });

  it('a failed index says why and offers Retry', () => {
    render(
      <RepoOffBanner
        repo={repo({
          indexState: 'FAILED',
          indexError: 'Indexing took longer than its time budget.',
        })}
      />,
    );
    expect(screen.getByText('Indexing failed.')).toBeTruthy();
    expect(screen.getByText('Indexing took longer than its time budget.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Retry/ }));
    expect(screen.getByText('reindex dialog')).toBeTruthy();
  });

  it('a first index that failed retries through the first-index flow', () => {
    const r = repo({
      indexState: 'FAILED',
      enabled: false,
      lastIndexedSha: undefined,
    });
    render(<RepoOffBanner repo={r} />);
    fireEvent.click(screen.getByRole('button', { name: /Retry/ }));
    expect(start).toHaveBeenCalledWith({ repo: r });
  });

  it('a disconnected repo links to its installation’s settings on GitHub', () => {
    render(<RepoOffBanner repo={repo({ indexState: 'DISCONNECTED' })} />);
    const link = screen.getByRole('link', { name: /Reconnect on GitHub/ });
    expect(link.getAttribute('href')).toBe(SETTINGS_URL);
    expect(screen.getByRole('button', { name: /Retry/ })).toBeTruthy();
  });

  it('falls back to the install page when the installation is gone', () => {
    render(<RepoOffBanner repo={repo({ indexState: 'DISCONNECTED', installationId: 7 })} />);
    expect(screen.getByRole('link', { name: /Reconnect on GitHub/ }).getAttribute('href')).toBe(
      INSTALL_URL,
    );
  });

  it('anyone but an owner is told to ask one, with no buttons', () => {
    canManage = false;
    render(<RepoOffBanner repo={repo({ indexState: 'FAILED' })} />);
    expect(screen.getByText(/Ask an owner to retry it/)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('RepoPowerCard', () => {
  it('never says an off or failed repository is on and reviewing', () => {
    render(<RepoPowerCard repo={repo({ enabled: false })} />);
    expect(screen.getAllByText('Off').length).toBeGreaterThan(0);
    expect(screen.queryByText(/reviewing/i)).toBeNull();
    cleanup();
    render(<RepoPowerCard repo={repo({ indexState: 'FAILED', indexError: 'Boom, in words.' })} />);
    expect(screen.getByText('Failed')).toBeTruthy();
    expect(screen.getByText('Boom, in words.')).toBeTruthy();
  });

  it('a non-owner sees the switch, disabled, and why', () => {
    canManage = false;
    render(<RepoPowerCard repo={repo()} />);
    expect(
      (screen.getByRole('checkbox', { name: /Turn acme\/web off/ }) as HTMLInputElement).disabled,
    ).toBe(true);
    expect(screen.getByText('Only owners can turn a repository on or off.')).toBeTruthy();
  });
});

describe('DeferredNote', () => {
  it('says when a rate-limited index resumes, or how long a long one has been queued', () => {
    render(
      <DeferredNote
        repo={repo({ indexState: 'PENDING', indexDeferredUntil: '2026-07-01T15:40:00Z' })}
      />,
    );
    expect(screen.getByText(/rate limit ran out/)).toBeTruthy();
    cleanup();
    const longAgo = new Date(Date.now() - 30 * 60_000).toISOString();
    render(<DeferredNote repo={repo({ indexState: 'PENDING', indexUpdatedAt: longAgo })} />);
    expect(screen.getByText(/indexes run a few at a time/)).toBeTruthy();
    cleanup();
    const { container } = render(
      <DeferredNote
        repo={repo({ indexState: 'PENDING', indexUpdatedAt: new Date().toISOString() })}
      />,
    );
    expect(container.textContent).toBe('');
  });
});
