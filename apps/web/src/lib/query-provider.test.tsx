import { useQuery } from '@tanstack/react-query';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from './api';
import { QueryProvider } from './query-provider';

const expireSession = vi.fn();
vi.mock('./auth', () => ({ useOptionalAuth: () => ({ expireSession }) }));
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));

function Failing({ status }: { status: number }) {
  useQuery({
    queryKey: ['x', status],
    queryFn: async () => {
      throw new ApiError(status, 'nope');
    },
  });
  return null;
}

afterEach(() => {
  cleanup();
  expireSession.mockReset();
});

describe('QueryProvider', () => {
  it('a 401 expires the session (AuthGate then redirects), instead of redirecting itself', async () => {
    render(
      <QueryProvider>
        <Failing status={401} />
      </QueryProvider>,
    );
    await waitFor(() => expect(expireSession).toHaveBeenCalledOnce());
  });

  it('other errors leave the session alone', async () => {
    render(
      <QueryProvider>
        <Failing status={403} />
      </QueryProvider>,
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(expireSession).not.toHaveBeenCalled();
  });
});
