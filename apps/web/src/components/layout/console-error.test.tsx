import { ApiError } from '@/lib/api';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConsoleError } from './console-error';

const switchTo = vi.fn();
const signOut = vi.fn();
vi.mock('@/lib/auth', () => ({
  useAuth: () => ({ session: { orgId: 'gone', orgName: 'Old team' }, signOut }),
}));
vi.mock('@/lib/queries/workspaces', () => ({
  useWorkspaces: () => ({
    data: [
      { id: 'gone', name: 'Old team', role: 'member' },
      { id: 'mine', name: 'octocat', role: 'owner' },
    ],
  }),
  useSwitchWorkspace: () => ({ mutate: switchTo, isPending: false }),
}));

afterEach(() => {
  cleanup();
  switchTo.mockReset();
  signOut.mockReset();
});

describe('ConsoleError', () => {
  it('lost access (403): no retry, the other workspaces and sign-out instead', () => {
    const retry = vi.fn();
    render(
      <ConsoleError error={new ApiError(403, 'Not a member of this workspace.')} onRetry={retry} />,
    );
    expect(screen.getByText('You no longer have access to this workspace')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Try again/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /octocat/ }));
    expect(switchTo).toHaveBeenCalledWith('mine');
    fireEvent.click(screen.getByRole('button', { name: /Sign out/ }));
    expect(signOut).toHaveBeenCalled();
  });

  it('the API down: a retry', () => {
    const retry = vi.fn();
    render(<ConsoleError error={new ApiError(502, 'Couldn’t reach Tently.')} onRetry={retry} />);
    expect(screen.getByText('Couldn’t reach the Tently API')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Try again/ }));
    expect(retry).toHaveBeenCalled();
  });
});
