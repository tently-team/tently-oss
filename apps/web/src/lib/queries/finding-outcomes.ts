'use client';

import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import * as api from '../api';
import { useOptionalAuth } from '../auth';
import type { Finding } from '../types';
import { useFindings } from './findings';
import { qk } from './keys';
import { useDataMode } from './mode';

/**
 * What became of the workspace's findings — raised, resolved, and the reviewers'
 * 👍/👎 — over every finding, not a loaded page (the Overview's accept rate and
 * its "last 7 days" strip). Live reads `/v1/findings/outcomes`; demo tallies the
 * demo findings store, so a local vote moves the numbers at once.
 */
export function useFindingOutcomes(days?: number) {
  const mode = useDataMode();
  const orgId = useOptionalAuth()?.session?.orgId;
  const live = useQuery({
    queryKey: qk.findingOutcomes('live', orgId, days ?? 'all'),
    queryFn: () => api.getFindingOutcomes(days),
    enabled: mode === 'live',
    // Votes happen on other pages; coming back here should show them.
    staleTime: 10_000,
  });

  // Demo: the store holds every demo finding, so tallying it is exact.
  const { findings } = useFindings();
  const demo = useMemo(
    () => (mode === 'demo' ? tallyOutcomes(findings, days) : undefined),
    [mode, findings, days],
  );

  return mode === 'demo'
    ? { data: demo, isPending: false, isError: false }
    : { data: live.data, isPending: live.isPending, isError: live.isError };
}

/** The server's tally over a list of findings (demo). Pure — exported for tests. */
export function tallyOutcomes(
  findings: Finding[],
  days?: number,
  now: Date = new Date(),
): api.FindingOutcomes {
  const since = days ? now.getTime() - days * 86_400_000 : null;
  const inWindow =
    since === null ? findings : findings.filter((f) => Date.parse(f.createdAt) >= since);
  return {
    total: inWindow.length,
    resolved: inWindow.filter((f) => f.state === 'RESOLVED').length,
    helpful: inWindow.filter((f) => f.feedback === 'THUMBS_UP').length,
    notHelpful: inWindow.filter((f) => f.feedback === 'THUMBS_DOWN').length,
  };
}

/** 👍 share of the voted findings, as a whole percent; null until someone votes. */
export function acceptRate(outcomes: Pick<api.FindingOutcomes, 'helpful' | 'notHelpful'>) {
  const voted = outcomes.helpful + outcomes.notHelpful;
  return voted === 0 ? null : Math.round((outcomes.helpful / voted) * 100);
}
