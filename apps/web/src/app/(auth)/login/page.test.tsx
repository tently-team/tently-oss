import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import LoginPage from './page';

let search = '';
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(search),
}));
vi.mock('@/lib/auth', () => ({
  DEMO_ENABLED: false,
  useAuth: () => ({ status: 'unauthed', signInDemo: vi.fn() }),
}));
vi.mock('@/components/brand/logo', () => ({ Wordmark: () => null }));

afterEach(() => {
  cleanup();
  search = '';
  vi.unstubAllGlobals();
});

describe('LoginPage', () => {
  it('explains a cancelled GitHub sign-in instead of an error page', () => {
    search = 'error=oauth_cancelled';
    render(<LoginPage />);
    expect(screen.getByRole('alert').textContent).toMatch(/GitHub sign-in was cancelled/);
  });

  it('has no waitlist, referral or hosted-site copy', () => {
    search = 'error=waitlist&ref=abcdefghij';
    render(<LoginPage />);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/waitlist|referred|early-access/i)).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('starts OAuth with only `next`', async () => {
    search = 'next=/repos&ref=abcdefghij';
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ type: 'opaqueredirect', status: 0 })),
    );
    render(<LoginPage />);
    fireEvent.click(screen.getByRole('button', { name: /Continue with GitHub/ }));
    await vi.waitFor(() => expect(assign).toHaveBeenCalled());
    const url = new URL(assign.mock.calls[0]?.[0] as string);
    expect(url.pathname).toBe('/v1/auth/github');
    expect([...url.searchParams.keys()]).toEqual(['next']);
  });

  it('without the demo (production), no demo button, and a failed probe is a retryable error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );
    render(<LoginPage />);
    expect(screen.queryByRole('button', { name: /Explore the demo/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Continue with GitHub/ }));
    expect(await screen.findByText(/can’t be reached right now\. Try again/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Continue with GitHub/ })).toHaveProperty(
      'disabled',
      false,
    );
  });

  it('too many attempts gets its own message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ type: 'basic', status: 429 })),
    );
    render(<LoginPage />);
    fireEvent.click(screen.getByRole('button', { name: /Continue with GitHub/ }));
    expect(await screen.findByText(/Too many sign-in attempts/)).toBeTruthy();
  });
});
