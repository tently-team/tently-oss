'use client';

import { DashboardSkeleton } from '@/components/layout/dashboard-skeleton';
import * as api from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

/** The URL without `ws`, for `history.replaceState` / a reload. */
function withoutWs(): string {
  const url = new URL(window.location.href);
  url.searchParams.delete('ws');
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * Links Tently posts on GitHub carry the workspace they're about (`?ws=<id>`).
 * Opened while another workspace is active, switch to it first (when the
 * signed-in account is a member) and reload the same page there; otherwise say
 * why and stay. The param is dropped from the address either way.
 */
export function WorkspaceParamGate({ children }: { children: React.ReactNode }) {
  const { session } = useAuth();
  const [switching, setSwitching] = useState(false);

  useEffect(() => {
    const ws = new URLSearchParams(window.location.search).get('ws');
    if (!ws || !session) return;
    const clean = withoutWs();
    if (session.mode !== 'live' || ws === session.orgId) {
      window.history.replaceState(window.history.state, '', clean);
      return;
    }
    setSwitching(true);
    api
      .switchWorkspace(ws)
      .then(() => window.location.replace(clean))
      .catch(() => {
        window.history.replaceState(window.history.state, '', clean);
        setSwitching(false);
        toast.error('That link is for another workspace', {
          description: 'You’re not a member of it. Ask one of its owners for an invite.',
        });
      });
  }, [session]);

  if (switching) return <DashboardSkeleton />;
  return children;
}
