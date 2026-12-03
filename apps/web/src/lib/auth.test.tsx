import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionProbe } from './api';
import { AuthGate, AuthProvider, useAuth } from './auth';

const replace = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace, push: vi.fn() }),
  usePathname: () => '/repos/r1/findings',
}));
vi.mock('@/components/layout/dashboard-skeleton', () => ({
  DashboardSkeleton: () => <p>loading</p>,
}));

let probes: SessionProbe[] = [];
vi.mock('./api', () => ({
  probeSession: vi.fn(async () => probes.shift() ?? { kind: 'signed-out', reason: null }),
  logout: vi.fn(),
}));

const user = (orgName: string): SessionProbe => ({
  kind: 'user',
  user: {
    userId: 'u',
    orgId: 'o',
    githubUserId: 1,
    githubLogin: 'octo',
    orgName,
    orgLogin: null,
    role: 'owner',
  },
});

let auth: ReturnType<typeof useAuth> | null = null;
function Probe() {
  auth = useAuth();
  return <p>{auth.session?.orgName ?? 'none'}</p>;
}

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/repos/r1/findings?finding=f1');
});
afterEach(() => {
  cleanup();
  replace.mockReset();
  probes = [];
  auth = null;
});

describe('AuthProvider', () => {
  it('an API that can’t answer is not “signed out”: it shows a retry, not /login', async () => {
    probes = [{ kind: 'unreachable' }];
    render(
      <AuthProvider>
        <AuthGate>
          <Probe />
        </AuthGate>
      </AuthProvider>,
    );
    expect(await screen.findByText('Can’t reach Tently right now')).toBeTruthy();
    expect(replace).not.toHaveBeenCalled();
  });

  it('expiring the session sends AuthGate to /login with the page and its query', async () => {
    probes = [user('Acme')];
    render(
      <AuthProvider>
        <AuthGate>
          <Probe />
        </AuthGate>
      </AuthProvider>,
    );
    expect(await screen.findByText('Acme')).toBeTruthy();
    act(() => auth?.expireSession());
    await waitFor(() =>
      expect(replace).toHaveBeenCalledWith(
        `/login?next=${encodeURIComponent('/repos/r1/findings?finding=f1')}`,
      ),
    );
  });

  it('refreshSession picks up a renamed workspace', async () => {
    probes = [user('Acme'), user('Acme Labs')];
    render(
      <AuthProvider>
        <Probe />
      </AuthProvider>,
    );
    expect(await screen.findByText('Acme')).toBeTruthy();
    await act(async () => {
      await auth?.refreshSession();
    });
    expect(screen.getByText('Acme Labs')).toBeTruthy();
  });
});
