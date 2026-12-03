import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CommandPalette, openCommandPalette } from './command-palette';

const push = vi.fn();
const setTheme = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
vi.mock('next-themes', () => ({ useTheme: () => ({ setTheme }) }));
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ signOut: vi.fn(async () => {}) }) }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ can: () => true }) }));
vi.mock('@/lib/scope', () => ({ useScope: () => ({ activeRepoId: 'all' }) }));
vi.mock('@/lib/queries/repos', () => ({
  useRepos: () => ({
    data: [{ id: 'r1', name: 'web-platform', fullName: 'acme/web-platform' }],
  }),
}));
vi.mock('@/lib/queries/decisions', () => ({
  useDecisions: ({ query }: { query: string }) => ({
    isLoading: false,
    decisions: query.includes('queue')
      ? [
          {
            id: 'd1',
            repoId: 'r1',
            repo: 'web-platform',
            title: 'Background work goes through the JobQueue port',
            enforcement: 'BLOCKING',
          },
        ]
      : [],
  }),
}));
vi.mock('@/components/repos/repo-avatar', () => ({ RepoAvatar: () => null }));

afterEach(() => {
  cleanup();
  push.mockReset();
  setTheme.mockReset();
});

describe('CommandPalette', () => {
  it('⌘K opens it; typing filters pages and Enter goes there', () => {
    render(<CommandPalette />);
    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    const input = screen.getByLabelText(/Search pages, repositories, decisions/);
    fireEvent.change(input, { target: { value: 'usage' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(push).toHaveBeenCalledWith('/usage');
  });

  it('finds repositories and decisions, and runs actions', () => {
    render(<CommandPalette />);
    act(() => openCommandPalette());
    const input = screen.getByLabelText(/Search pages, repositories, decisions/);
    fireEvent.change(input, { target: { value: 'queue' } });
    fireEvent.click(screen.getByText('Background work goes through the JobQueue port'));
    expect(push).toHaveBeenCalledWith('/repos/r1/decisions?d=d1');

    act(() => openCommandPalette());
    fireEvent.change(screen.getByLabelText(/Search pages, repositories, decisions/), {
      target: { value: 'web-plat' },
    });
    fireEvent.click(screen.getByText('web-platform'));
    expect(push).toHaveBeenCalledWith('/repos/r1');

    act(() => openCommandPalette());
    fireEvent.change(screen.getByLabelText(/Search pages, repositories, decisions/), {
      target: { value: 'theme: dark' },
    });
    fireEvent.keyDown(screen.getByLabelText(/Search pages, repositories, decisions/), {
      key: 'Enter',
    });
    expect(setTheme).toHaveBeenCalledWith('dark');
  });

  it('lists the keyboard shortcuts', () => {
    render(<CommandPalette />);
    act(() => openCommandPalette());
    expect(screen.getByText('Keyboard shortcuts')).toBeTruthy();
    expect(screen.getByText('Previous / next decision')).toBeTruthy();
  });
});
