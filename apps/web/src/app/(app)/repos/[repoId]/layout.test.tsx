import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import RepoLayout from './layout';

const switchTo = vi.fn();
vi.mock('next/navigation', () => ({ useParams: () => ({ repoId: 'r-elsewhere' }) }));
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ session: { orgId: 'ws-a', orgName: 'Acme' } }) }));
vi.mock('@/lib/queries/repos', () => ({
  useRepos: () => ({ data: [] }),
  wasDeleted: () => false,
}));
vi.mock('@/lib/queries/workspaces', () => ({
  useWorkspaces: () => ({
    data: [
      { id: 'ws-a', name: 'Acme', role: 'owner' },
      { id: 'ws-b', name: 'Platform', role: 'member' },
    ],
  }),
  useSwitchWorkspace: (opts: { stay?: boolean }) => ({
    mutate: (id: string) => switchTo(id, opts),
    isPending: false,
  }),
}));
vi.mock('@/components/repos/repo-power', () => ({ RepoOffBanner: () => null }));

afterEach(() => {
  cleanup();
  switchTo.mockReset();
});

describe('RepoLayout', () => {
  it('a repository from another workspace offers to open it there, on this same page', () => {
    render(<RepoLayout>page</RepoLayout>);
    expect(screen.getByText('Repository not found')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open in Platform' }));
    expect(switchTo).toHaveBeenCalledWith('ws-b', { stay: true });
    expect(screen.getByRole('link', { name: 'All repositories' }).getAttribute('href')).toBe(
      '/repos',
    );
  });
});
