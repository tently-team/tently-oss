import type { OnboardingSync } from '@/lib/api';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import OnboardingPage from './page';

const mutate = vi.fn();
const replace = vi.fn();
const switchTo = vi.fn();
let data: OnboardingSync;
let owned: Array<{ id: string; name: string; role: 'owner' | 'member' }> = [];

// Stable, like Next's: the page's effect depends on it.
const router = { replace };
vi.mock('next/navigation', () => ({ useRouter: () => router }));
vi.mock('@/lib/auth', () => {
  const auth = { session: { orgId: 'ws-acme', orgName: 'Acme Inc' } };
  return { useAuth: () => auth, useOptionalAuth: () => auth };
});
vi.mock('@/lib/queries/workspaces', () => ({
  useWorkspaces: () => ({ data: owned }),
  useSwitchWorkspace: (opts: { stay?: boolean }) => ({
    mutate: (id: string) => switchTo(id, opts),
    isPending: false,
  }),
}));
vi.mock('@/lib/queries/onboarding', () => ({
  useOnboardingSync: (installationId: number | null) => ({
    data: installationId === null ? undefined : data,
    isError: false,
  }),
  useStartOnboarding: () => ({ mutate, isPending: false }),
}));

const repo = (fullName: string, over: Partial<OnboardingSync['repos'][number]> = {}) => ({
  id: `id-${fullName}`,
  fullName,
  enabled: false,
  isNew: true,
  reviewTriggerMode: 'on_open_and_commit' as const,
  indexStatus: null,
  ...over,
});

beforeEach(() => {
  window.history.replaceState(null, '', '/onboarding?installation_id=5&state=s1');
  data = {
    installationId: 5,
    repos: [
      repo('acme/api'),
      repo('acme/web'),
      repo('acme/old', { isNew: false }),
      repo('acme/live', { enabled: true, isNew: false }),
    ],
    inaccessible: 0,
    newRepoEnabled: false,
    suggestion: { reviewTriggerMode: 'on_open' },
  };
});

afterEach(() => {
  cleanup();
  mutate.mockReset();
  replace.mockReset();
  switchTo.mockReset();
  owned = [];
});

describe('OnboardingPage', () => {
  it('pre-selects the new repos, with the suggested mode; already-on ones are not offered', () => {
    render(<OnboardingPage />);
    expect(screen.getByRole('checkbox', { name: 'Index acme/api' })).toHaveProperty(
      'checked',
      true,
    );
    expect(screen.getByRole('checkbox', { name: 'Index acme/old' })).toHaveProperty(
      'checked',
      false,
    );
    expect(screen.queryByRole('checkbox', { name: 'Index acme/live' })).toBeNull();
    expect(screen.getByRole('radio', { name: /On open only/ })).toHaveProperty('checked', true);
    expect(screen.getByText(/1 already on/)).toBeTruthy();
    expect(screen.getByText('Acme Inc')).toBeTruthy();
  });

  it('indexes every pick, with no plan or slot to warn about', () => {
    render(<OnboardingPage />);
    expect(screen.getByText(/Each repository is indexed now/)).toBeTruthy();
    expect(screen.queryByText(/slot|plan|upgrade/i)).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: /Manual only/ }));
    expect(screen.getByText(/reviewed only when someone comments/)).toBeTruthy();
  });

  it('starts with the picked repos, mode and choices for later', () => {
    render(<OnboardingPage />);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Index acme/web' }));
    fireEvent.click(screen.getByRole('radio', { name: /Manual only/ }));
    fireEvent.click(screen.getByRole('switch', { name: /granted on GitHub later/ }));
    expect(screen.queryByText(/Use this review mode for repositories added later/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Index 1 repository' }));
    expect(mutate).toHaveBeenCalledWith(
      {
        installationId: 5,
        repoIds: ['id-acme/api'],
        reviewTriggerMode: 'manual',
        newRepoEnabled: true,
      },
      expect.anything(),
    );
  });

  it('sends a visit without an installation to the repositories page', () => {
    window.history.replaceState(null, '', '/onboarding');
    render(<OnboardingPage />);
    expect(replace).toHaveBeenCalledWith('/repos');
  });

  it('changes the target workspace right here, staying on this page', () => {
    owned = [
      { id: 'ws-acme', name: 'Acme Inc', role: 'owner' },
      { id: 'ws-me', name: 'octocat', role: 'owner' },
      { id: 'ws-team', name: 'Team', role: 'member' },
    ];
    render(<OnboardingPage />);
    const picker = screen.getByRole('button', { name: 'Workspace to add the repositories to' });
    expect(picker.textContent).toContain('Acme Inc');
    expect(screen.queryByText(/switch workspaces from the top bar/)).toBeNull();
  });

  it('says why nothing is offered when the repos belong to another workspace', () => {
    data = { ...data, repos: [], claimedElsewhere: 3 };
    render(<OnboardingPage />);
    expect(
      screen.getByText(
        /3 repositories on this installation are already connected to another workspace/,
      ),
    ).toBeTruthy();
  });
});
