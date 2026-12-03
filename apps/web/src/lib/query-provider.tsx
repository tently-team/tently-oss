'use client';

import { ApiError } from '@/lib/api';
import { useOptionalAuth } from '@/lib/auth';
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { toast } from 'sonner';

/**
 * One QueryClient for the console. Created in state (not module scope) so a
 * future move to SSR/streaming can't share a client across requests.
 *
 * Global policies:
 *  - 4xx responses never retry (they won't heal); everything else retries twice
 *    with backoff.
 *  - A 401 from any query or mutation means the session cookie died mid-use —
 *    expire the session once (AuthGate redirects) instead of letting every
 *    widget error separately.
 *  - Queries refetch on window focus (staleTime 30s), so returning to the tab
 *    picks up curation/feedback done elsewhere (e.g. `/tently` PR commands).
 */

function shouldRetry(failureCount: number, error: unknown): boolean {
  if (error instanceof ApiError && error.status >= 400 && error.status < 500) return false;
  return failureCount < 2;
}

export function QueryProvider({ children }: { children: React.ReactNode }) {
  const auth = useOptionalAuth();
  // Read through a ref: the client is built once, the auth value changes.
  const expireRef = useRef(auth?.expireSession);
  expireRef.current = auth?.expireSession;
  const [client] = useState(() => {
    const onAuthError = (error: unknown) => {
      if (!(error instanceof ApiError) || error.status !== 401) return;
      // Drop the session; AuthGate then sends the user to /login with the
      // page (and its query string) as `next`. Redirecting from here instead
      // left the session `authed`, so /login bounced straight back — a loop.
      toast.error('Session expired', {
        id: 'session-expired',
        description: 'Please sign in again.',
      });
      expireRef.current?.();
    };
    return new QueryClient({
      queryCache: new QueryCache({ onError: onAuthError }),
      mutationCache: new MutationCache({ onError: onAuthError }),
      defaultOptions: {
        queries: {
          staleTime: 30_000,
          retry: shouldRetry,
          refetchOnWindowFocus: true,
        },
        mutations: {
          retry: false,
        },
      },
    });
  });

  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
