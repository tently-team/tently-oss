import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemberList } from './member-list';

const updateRole = vi.fn();
let members = [
  { githubUserId: 1, githubLogin: 'me', role: 'owner', email: null },
  { githubUserId: 2, githubLogin: 'alice', role: 'member', email: null },
];
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ session: { login: 'me', mode: 'demo' } }) }));
vi.mock('@/lib/queries/workspaces', () => ({
  useMembers: () => ({ data: members, isPending: false }),
  useUpdateMemberRole: () => ({ mutate: updateRole, isPending: false }),
  useRemoveMember: () => ({ mutate: vi.fn(), isPending: false }),
}));

afterEach(() => {
  cleanup();
  updateRole.mockReset();
  members = [
    { githubUserId: 1, githubLogin: 'me', role: 'owner', email: null },
    { githubUserId: 2, githubLogin: 'alice', role: 'member', email: null },
  ];
});

/** Open a member's role menu and pick a role (Radix opens on pointerdown). */
function pick(login: string, role: RegExp) {
  const trigger = screen.getByRole('button', { name: new RegExp(`Role of ${login}`) });
  fireEvent.pointerDown(trigger, { button: 0, pointerType: 'mouse' });
  fireEvent.click(screen.getByRole('menuitem', { name: role }));
}

describe('MemberList', () => {
  it('the only owner can’t leave, and is told why', () => {
    members = [{ githubUserId: 1, githubLogin: 'me', role: 'owner', email: null }];
    render(<MemberList isOwner />);
    expect(screen.queryByRole('button', { name: 'Leave' })).toBeNull();
    expect(screen.getByText(/make someone else an owner to leave/)).toBeTruthy();
  });

  it('making someone an owner asks first', () => {
    render(<MemberList isOwner />);
    pick('alice', /^owner/i);
    expect(updateRole).not.toHaveBeenCalled();
    expect(screen.getByText('Make alice an owner?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Make owner' }));
    expect(updateRole).toHaveBeenCalledWith(
      expect.objectContaining({ githubUserId: 2, role: 'owner', self: false }),
    );
  });

  it('other changes apply at once', () => {
    render(<MemberList isOwner />);
    pick('alice', /^viewer/i);
    expect(updateRole).toHaveBeenCalledWith(
      expect.objectContaining({ githubUserId: 2, role: 'viewer', login: 'alice' }),
    );
  });
});
