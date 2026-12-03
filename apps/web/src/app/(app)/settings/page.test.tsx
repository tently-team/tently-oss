import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SettingsPage from './page';

let search = '';
let role: 'owner' | 'viewer' = 'owner';
const router = { replace: vi.fn() };
const update = { mutate: vi.fn(), isPending: false };
const remove = { mutate: vi.fn(), isPending: false };
const refreshSession = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => router,
  usePathname: () => '/settings',
  useSearchParams: () => new URLSearchParams(search),
}));
vi.mock('@/lib/auth', () => ({
  useAuth: () => ({
    session: { orgId: 'org-1', orgName: 'Acme', orgLogin: null, role },
    refreshSession,
  }),
}));
vi.mock('@/lib/queries/workspaces', () => ({
  useUpdateWorkspace: () => update,
  useDeleteWorkspace: () => remove,
}));
vi.mock('@/components/workspace/member-list', () => ({ MemberList: () => <p>member list</p> }));
vi.mock('@/components/workspace/invite-list', () => ({ InviteList: () => null }));
vi.mock('@/components/workspace/create-invite', () => ({ CreateInvite: () => null }));
vi.mock('@/components/workspace/received-invites', () => ({ ReceivedInvites: () => null }));
vi.mock('@/components/workspace/llm-key-settings', () => ({
  LlmKeySettings: () => <p>llm key settings</p>,
}));
vi.mock('@/components/workspace/repo-defaults-settings', () => ({
  RepoDefaultsSettings: () => null,
}));

beforeEach(() => {
  vi.clearAllMocks();
  search = '';
  role = 'owner';
});
afterEach(cleanup);

describe('Workspace settings', () => {
  it('opens the tab the URL names, and keeps the tab in the URL', () => {
    search = 'tab=ai';
    render(<SettingsPage />);
    expect(screen.getByText('llm key settings')).toBeTruthy();
    fireEvent.mouseDown(screen.getByRole('tab', { name: /Members/ }));
    expect(router.replace).toHaveBeenCalledWith('/settings?tab=members', { scroll: false });
    fireEvent.mouseDown(screen.getByRole('tab', { name: /General/ }));
    expect(router.replace).toHaveBeenLastCalledWith('/settings', { scroll: false });
  });

  it('falls back to General for an unknown tab', () => {
    search = 'tab=nope';
    render(<SettingsPage />);
    expect(screen.getByLabelText('Workspace name')).toBeTruthy();
  });

  it('re-reads the session after a rename', () => {
    render(<SettingsPage />);
    fireEvent.change(screen.getByLabelText('Workspace name'), { target: { value: 'Acme Labs' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const [name, opts] = update.mutate.mock.calls[0]!;
    expect(name).toBe('Acme Labs');
    opts.onSuccess();
    expect(refreshSession).toHaveBeenCalled();
  });

  it('has no plan, billing or subscription to speak of', () => {
    render(<SettingsPage />);
    expect(screen.queryByText(/plan|billing|subscription/i)).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('a workspace can be deleted, by name', () => {
    render(<SettingsPage />);
    fireEvent.click(screen.getByRole('button', { name: /Delete/ }));
    const dialog = screen.getByRole('dialog');
    const confirm = within(dialog).getByRole('button', { name: /Delete this workspace/ });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText('Workspace name, to confirm'), {
      target: { value: 'Acme' },
    });
    fireEvent.click(confirm);
    expect(remove.mutate).toHaveBeenCalled();
  });
});
