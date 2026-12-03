import { TooltipProvider } from '@/components/ui/tooltip';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountMenu } from './account-menu';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/overview',
}));
vi.mock('@/lib/auth', () => ({
  useAuth: () => ({
    session: { login: 'octo', mode: 'live', orgName: 'Acme', role: 'owner' },
    signOut: vi.fn(),
  }),
}));
vi.mock('@/components/gh-avatar', () => ({ GhAvatar: () => null }));
vi.mock('./command-palette', () => ({ openCommandPalette: vi.fn() }));

afterEach(cleanup);

function openMenu() {
  fireEvent.pointerDown(screen.getByRole('button', { name: 'Account menu' }), {
    button: 0,
    pointerType: 'mouse',
  });
}

describe('AccountMenu', () => {
  it('has search, docs and sign out — no hosted support inbox, billing or admin view', () => {
    render(
      <TooltipProvider>
        <AccountMenu />
      </TooltipProvider>,
    );
    openMenu();
    expect(screen.getByRole('menuitem', { name: /Search and shortcuts/ })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: /Docs/ })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: /Sign out/ })).toBeTruthy();
    expect(
      screen.queryByRole('menuitem', { name: /support|feedback|Notifications|admin/i }),
    ).toBeNull();
    for (const link of screen.queryAllByRole('menuitem')) {
      expect(link.getAttribute('href') ?? '').not.toMatch(/^mailto:/);
    }
  });
});
