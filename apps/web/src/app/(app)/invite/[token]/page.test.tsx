import type { InvitePreview } from '@/lib/types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AcceptInvitePage from './page';

let preview: InvitePreview;
vi.mock('next/navigation', () => ({ useParams: () => ({ token: 'tok' }) }));
vi.mock('@/lib/api', () => ({
  previewInvite: async () => preview,
  acceptInvite: vi.fn(),
}));
vi.mock('@/lib/auth', () => ({ useAuth: () => ({ session: { login: 'octo' } }) }));
vi.mock('@/lib/queries/workspaces', () => ({
  useDeclineInvite: () => ({ mutate: vi.fn(), isPending: false }),
  useSwitchWorkspace: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock('@/components/layout/document-title', () => ({ DocumentTitle: () => null }));

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <AcceptInvitePage />
    </QueryClientProvider>,
  );
}

afterEach(cleanup);

const base: InvitePreview = { orgId: 'o', orgName: 'Platform', role: 'member', kind: 'email' };

describe('AcceptInvitePage', () => {
  it('says who invited you, and that joining switches workspace', async () => {
    preview = { ...base, invitedBy: 'alice', alreadyMember: false, emailMismatch: false };
    renderPage();
    expect(await screen.findByText('alice')).toBeTruthy();
    expect(screen.getByText(/Joining switches you to Platform/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Decline' })).toBeTruthy();
  });

  it('an invite for another address can’t be joined from this account, and says why', async () => {
    preview = { ...base, invitedBy: 'alice', emailMismatch: true };
    renderPage();
    expect(await screen.findByText(/isn’t verified on the GitHub account/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Join Platform' })).toHaveProperty('disabled', true);
  });

  it('already a member: offers to open it instead', async () => {
    preview = { ...base, alreadyMember: true };
    renderPage();
    expect(await screen.findByRole('button', { name: 'Open Platform' })).toBeTruthy();
  });
});
