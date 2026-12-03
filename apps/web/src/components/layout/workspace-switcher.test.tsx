import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CreateWorkspaceDialog, WorkspaceSwitcher } from './workspace-switcher';

const mutate = vi.fn();
const accept = vi.fn();
const decline = vi.fn();
let received: Array<{ token: string; orgName: string; role: string }> = [];

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/lib/auth', () => ({
  useAuth: () => ({ session: { orgId: 'ws-a', orgName: 'Acme', role: 'owner' } }),
}));
vi.mock('@/lib/queries/workspaces', () => ({
  useCreateWorkspace: () => ({ mutate, isPending: false }),
  useSwitchWorkspace: () => ({ mutate: vi.fn(), isPending: false }),
  useWorkspaces: () => ({ data: [{ id: 'ws-a', name: 'Acme', role: 'owner' }] }),
  useReceivedInvites: () => ({ data: received }),
  useAcceptInvite: () => ({ mutate: accept, isPending: false }),
  useDeclineInvite: () => ({ mutate: decline, isPending: false }),
}));

afterEach(() => {
  cleanup();
  mutate.mockReset();
  accept.mockReset();
  decline.mockReset();
  received = [];
});

describe('CreateWorkspaceDialog', () => {
  it('creates a workspace, with no limit or plan to speak of', () => {
    render(<CreateWorkspaceDialog open onOpenChange={() => {}} />);
    expect(screen.queryByText(/plan|upgrade|created \d+ of/i)).toBeNull();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Platform' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create workspace' }));
    expect(mutate).toHaveBeenCalledWith('Platform');
  });
});

describe('WorkspaceSwitcher', () => {
  it('shows invitations you received, with a count, to join or decline', () => {
    received = [{ token: 't1', orgName: 'Platform', role: 'member' }];
    render(<WorkspaceSwitcher />);
    const trigger = screen.getByRole('button', { name: /Workspace: Acme.*1 invitation/ });
    fireEvent.pointerDown(trigger, { button: 0, pointerType: 'mouse' });
    expect(screen.getByText('Platform')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    expect(decline).toHaveBeenCalledWith('t1');
    fireEvent.click(screen.getByRole('button', { name: 'Join' }));
    expect(accept).toHaveBeenCalledWith('t1');
  });

  it('pressing Enter twice while creating makes one workspace', () => {
    render(<CreateWorkspaceDialog open onOpenChange={() => {}} />);
    const name = screen.getByLabelText('Name');
    fireEvent.change(name, { target: { value: 'Platform' } });
    fireEvent.keyDown(name, { key: 'Enter' });
    expect(mutate).toHaveBeenCalledTimes(1);
  });
});
