'use client';

import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import * as api from '../api';
import { useAuth } from '../auth';
import { demoDataFor } from '../demo-data';
import { type UsageWindowDays, demoUsage } from '../usage';
import { qk } from './keys';
import { useDataMode } from './mode';

/**
 * Review usage for the active workspace or one of its repos (the Usage pages).
 * Live reads `/v1/usage`; demo derives a stable, plausible
 * series from the demo workspace's repos, filtered to the repo when scoped.
 */

function useDemoUsage(days: UsageWindowDays, repoId?: string) {
  const { session } = useAuth();
  const orgId = session?.orgId;
  return useMemo(() => {
    const { repos } = demoDataFor(orgId);
    return demoUsage(repos, days, { costVisible: true, repoId });
  }, [orgId, days, repoId]);
}

/** `repoId` narrows every number to that repository; omitted = the workspace. */
export function useUsage(days: UsageWindowDays, repoId?: string) {
  const mode = useDataMode();
  const { session } = useAuth();
  const demo = useDemoUsage(days, repoId);
  return useQuery({
    queryKey: qk.usage(mode, session?.orgId, days, repoId ?? 'all'),
    queryFn: mode === 'live' ? () => api.getUsage(days, repoId) : async () => demo.summary,
    // Switching windows keeps the previous numbers on screen until the next arrive.
    placeholderData: keepPreviousData,
    staleTime: mode === 'demo' ? Number.POSITIVE_INFINITY : 30_000,
    gcTime: mode === 'demo' ? Number.POSITIVE_INFINITY : undefined,
  });
}

const DEMO_PAGE = 25;

export function useUsagePrs(days: UsageWindowDays, repoId?: string) {
  const mode = useDataMode();
  const { session } = useAuth();
  const demo = useDemoUsage(days, repoId);
  return useInfiniteQuery({
    queryKey: qk.usagePrs(mode, session?.orgId, days, repoId ?? 'all'),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => {
      if (mode === 'live') return api.listUsagePrs(days, pageParam, repoId);
      const offset = Number(pageParam ?? 0);
      const items = demo.prs.slice(offset, offset + DEMO_PAGE);
      const next = offset + DEMO_PAGE;
      return Promise.resolve({
        items,
        nextCursor: next < demo.prs.length ? String(next) : undefined,
      });
    },
    getNextPageParam: (last) => last.nextCursor,
    staleTime: mode === 'demo' ? Number.POSITIVE_INFINITY : 30_000,
    gcTime: mode === 'demo' ? Number.POSITIVE_INFINITY : undefined,
  });
}
