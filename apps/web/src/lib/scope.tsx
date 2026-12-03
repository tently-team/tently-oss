'use client';

import { ConsoleError } from '@/components/layout/console-error';
import { DashboardSkeleton } from '@/components/layout/dashboard-skeleton';
import { usePathname, useRouter } from 'next/navigation';
import { createContext, useCallback, useContext, useMemo } from 'react';
import { useAuth } from './auth';
import { org as seedOrg } from './mock-data';
import type { DataMode } from './queries/keys';
import { useDataMode } from './queries/mode';
import { useRepos } from './queries/repos';
import type { Org } from './types';

/**
 * Console-wide view state that isn't server data: the active repo scope and the
 * org identity. Server data itself lives in the React Query cache — see
 * `lib/queries/*`.
 *
 * Scope is derived from the URL, not a hidden toggle: a repo-scoped route is
 * `/repos/<id>/…`, and everything else is org-wide ('all'). That keeps the
 * active scope visible (breadcrumb + contextual sidebar) instead of remembered.
 */

/** Pull the repo id out of a `/repos/<id>/…` path; 'all' anywhere else. */
export function repoIdFromPath(pathname: string): string | 'all' {
  return pathname.match(/^\/repos\/([^/]+)/)?.[1] ?? 'all';
}

interface ScopeValue {
  /** The repo the lists are scoped to, or 'all' for org-wide. Read from the URL. */
  activeRepoId: string | 'all';
  /** Navigate to a scope. 'all' → the repositories hub; an id → that repo. */
  setActiveRepoId: (id: string | 'all') => void;
  org: Org;
  dataMode: DataMode;
}

const ScopeContext = createContext<ScopeValue | null>(null);

export function ScopeProvider({ children }: { children: React.ReactNode }) {
  const { session } = useAuth();
  const dataMode = useDataMode();
  const pathname = usePathname();
  const router = useRouter();

  const activeRepoId = useMemo(() => repoIdFromPath(pathname), [pathname]);

  // Switching scope is navigation: into a repo, or back to the hub. The URL is
  // the single source of truth, so there is no state to persist or reconcile.
  const setActiveRepoId = useCallback(
    (id: string | 'all') => {
      router.push(id === 'all' ? '/repos' : `/repos/${id}`);
    },
    [router],
  );

  // Live org identity comes from the session (GET /v1/auth/me); demo uses the
  // seeded org.
  const org = useMemo<Org>(() => {
    if (dataMode === 'live' && session) {
      return {
        id: 'org-live',
        name: session.orgName,
        login: session.orgLogin ?? seedOrg.login,
      };
    }
    return seedOrg;
  }, [dataMode, session]);

  const value = useMemo<ScopeValue>(
    () => ({
      activeRepoId,
      setActiveRepoId,
      org,
      dataMode,
    }),
    [activeRepoId, setActiveRepoId, org, dataMode],
  );

  return <ScopeContext.Provider value={value}>{children}</ScopeContext.Provider>;
}

export function useScope(): ScopeValue {
  const ctx = useContext(ScopeContext);
  if (!ctx) throw new Error('useScope must be used within <ScopeProvider>');
  return ctx;
}

/**
 * Holds the console back until the root repos query resolves, so a live
 * refresh shows a loader and then real data in one paint. A failure gets an
 * explicit screen (`ConsoleError`: retry when the API is down, other
 * workspaces when access is gone) — never silently swapped-in demo data.
 */
export function ConsoleGate({ children }: { children: React.ReactNode }) {
  const repos = useRepos();

  if (repos.isPending) return <DashboardSkeleton />;

  if (repos.isError) {
    return <ConsoleError error={repos.error} onRetry={() => void repos.refetch()} />;
  }

  return children;
}
