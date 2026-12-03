'use client';

import {
  type InfiniteData,
  type QueryClient,
  type QueryKey,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useMemo } from 'react';
import { toast } from 'sonner';
import * as api from '../api';
import { useOptionalAuth } from '../auth';
import { demoDataFor } from '../demo-data';
import { severityMeta } from '../domain';
import { useScope } from '../scope';
import type {
  FeedbackSignal,
  Finding,
  FindingCategory,
  FindingSeverity,
  FindingState,
  PrSummary,
} from '../types';
import { type DataMode, type FilterKey, type RepoScope, qk } from './keys';
import { useDataMode } from './mode';
import { mapPages } from './pages';
import { repoNamesById, useRepos } from './repos';

/** How many findings to pull per page (first load + each "load more"). */
const FINDINGS_PAGE_SIZE = 50;

/** Every state bucket at zero — the shape the counts query always returns. */
const ZERO_STATE_COUNTS: Record<FindingState, number> = {
  POSTED: 0,
  RESOLVED: 0,
  DISMISSED: 0,
};

/** The filters a findings list/count can carry (repo scope is separate). */
export interface FindingFilterOptions {
  states?: FindingState[];
  categories?: FindingCategory[];
  severities?: FindingSeverity[];
  /** Restrict to findings citing this decision (deep link from a decision). */
  decisionId?: string;
  query?: string;
}

/** A stable, sorted cache-key signature so equal filters share a cache entry. */
function findingFilterKey(opts: FindingFilterOptions): FilterKey {
  const key: FilterKey = {};
  if (opts.states?.length) key.states = [...opts.states].sort();
  if (opts.categories?.length) key.categories = [...opts.categories].sort();
  if (opts.severities?.length) key.severities = [...opts.severities].sort();
  if (opts.decisionId) key.decisionId = opts.decisionId;
  const q = opts.query?.trim().toLowerCase();
  if (q) key.query = q;
  return key;
}

/** The same predicate the server applies — used to filter the demo seed locally. */
function matchesFinding(
  f: Finding,
  opts: FindingFilterOptions,
  activeRepoId: string | 'all',
): boolean {
  if (activeRepoId !== 'all' && f.repoId !== activeRepoId) return false;
  if (opts.states?.length && !opts.states.includes(f.state)) return false;
  if (opts.categories?.length && !opts.categories.includes(f.category)) return false;
  if (opts.severities?.length && !opts.severities.includes(f.severity)) return false;
  if (opts.decisionId && f.decisionId !== opts.decisionId) return false;
  const q = opts.query?.trim().toLowerCase();
  if (q && !f.title.toLowerCase().includes(q) && !f.body.toLowerCase().includes(q)) return false;
  return true;
}

/** The demo finding store: per-workspace seed shared by list + counts. */
function useDemoFindingStore(mode: DataMode) {
  const session = useOptionalAuth()?.session;
  const orgId = session?.orgId;
  return useInfiniteQuery({
    // Keyed by the active workspace; the list-prefix (['demo','findings']) the
    // feedback mutation patches still matches.
    queryKey: [...qk.findings('demo', 'all'), orgId ?? ''] as const,
    queryFn: async (): Promise<api.FindingPage> => ({ findings: demoDataFor(orgId).findings }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: () => undefined,
    enabled: mode === 'demo',
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
  });
}

/**
 * Every finding in the demo store (empty outside demo) — what the demo PR views
 * derive from, so a finding's resolve / dismiss shows on its PR at once.
 */
export function useDemoFindings(): Finding[] {
  const mode = useDataMode();
  const store = useDemoFindingStore(mode);
  return useMemo(
    () => (mode === 'demo' ? (store.data?.pages.flatMap((p) => p.findings) ?? []) : []),
    [mode, store.data],
  );
}

/**
 * The findings list for the active repo scope + filters, as an infinite query.
 * Same live/demo seam as `useDecisions`: live pushes state/category/text filters
 * to the server so pagination is exact; demo filters the shared seed locally.
 */
export function useFindings(opts: FindingFilterOptions = {}) {
  const mode = useDataMode();
  const { activeRepoId } = useScope();
  const scope: RepoScope = activeRepoId;
  const repos = useRepos();
  const repoNames = repos.data;
  const filterKey = findingFilterKey(opts);

  const demoStore = useDemoFindingStore(mode);
  const liveQuery = useInfiniteQuery({
    queryKey: qk.findings('live', scope, filterKey),
    queryFn: async ({ pageParam }): Promise<api.FindingPage> =>
      api.listFindings(repoNamesById(repoNames), {
        limit: FINDINGS_PAGE_SIZE,
        cursor: pageParam,
        repoId: scope === 'all' ? undefined : scope,
        states: opts.states,
        categories: opts.categories,
        severities: opts.severities,
        decisionId: opts.decisionId,
        query: opts.query,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor,
    enabled: mode === 'live' && repos.isSuccess,
    staleTime: 30_000,
  });

  const query = mode === 'demo' ? demoStore : liveQuery;

  const findings = useMemo(() => {
    const all = query.data?.pages.flatMap((p) => p.findings) ?? [];
    return mode === 'demo' ? all.filter((f) => matchesFinding(f, opts, activeRepoId)) : all;
  }, [query.data, mode, activeRepoId, opts]);

  return {
    findings,
    isLoading: query.isPending,
    isError: query.isError,
    error: query.error,
    refetch: query.refetch,
    hasMore: query.hasNextPage,
    loadMore: () => {
      if (!query.isFetchingNextPage) void query.fetchNextPage();
    },
    isLoadingMore: query.isFetchingNextPage,
  };
}

/**
 * Finding counts per state for the current repo scope + category/text filters —
 * the source of truth for the tab badges, over the whole filtered set. Live hits
 * the count endpoint; demo derives from the shared seed store.
 */
export function useFindingCounts(
  opts: Omit<FindingFilterOptions, 'states'> = {},
): Record<FindingState, number> {
  const mode = useDataMode();
  const { activeRepoId } = useScope();
  const scope: RepoScope = activeRepoId;
  const repos = useRepos();
  const filterKey = findingFilterKey(opts);

  const demoStore = useDemoFindingStore(mode);
  const live = useQuery({
    queryKey: qk.findingCounts('live', scope, filterKey),
    queryFn: () =>
      api.getFindingCounts({
        repoId: scope === 'all' ? undefined : scope,
        categories: opts.categories,
        severities: opts.severities,
        decisionId: opts.decisionId,
        query: opts.query,
      }),
    enabled: mode === 'live' && repos.isSuccess,
    staleTime: 30_000,
  });

  return useMemo(() => {
    if (mode === 'demo') {
      const all = demoStore.data?.pages.flatMap((p) => p.findings) ?? [];
      const counts = { ...ZERO_STATE_COUNTS };
      for (const f of all) if (matchesFinding(f, opts, activeRepoId)) counts[f.state]++;
      return counts;
    }
    return live.data ?? ZERO_STATE_COUNTS;
  }, [mode, demoStore.data, live.data, activeRepoId, opts]);
}

/**
 * One finding by id — the `/findings?finding=<id>` deep-link fallback for
 * findings that aren't in the loaded list pages (old PR links, other scopes).
 * Live-only; the demo seed list is complete.
 */
export function useFinding(id: string | null | undefined, enabled = true) {
  const mode = useDataMode();
  const repos = useRepos();
  const repoNames = repos.data;
  return useQuery({
    queryKey: qk.finding(mode, id ?? 'none'),
    queryFn: () => api.getFinding(id as string, repoNamesById(repoNames)),
    enabled: enabled && !!id && mode === 'live' && repos.isSuccess,
  });
}

// ── Mutations ────────────────────────────────────────────────────────────────

/** Apply an optimistic patch to findings across an infinite list's pages.
 * Pure — exported for tests. */
export function patchFindingPages(
  data: InfiniteData<api.FindingPage> | undefined,
  ids: string | ReadonlySet<string>,
  patch: Partial<Finding>,
): InfiniteData<api.FindingPage> | undefined {
  const has = typeof ids === 'string' ? (id: string) => id === ids : (id: string) => ids.has(id);
  return mapPages(data, (page) => ({
    ...page,
    findings: page.findings.map((f) => (has(f.id) ? { ...f, ...patch } : f)),
  }));
}

/** A cached PR page: its summary and every finding on it. */
type PrDetailData = { summary: PrSummary; findings: Finding[] };

/** A PR's open tally and worst open severity, recounted from its findings. */
function recountPr(summary: PrSummary, findings: Finding[]): PrSummary {
  const counts = { POSTED: 0, RESOLVED: 0, DISMISSED: 0 };
  let worst: FindingSeverity | null = null;
  for (const f of findings) {
    counts[f.state] += 1;
    if (
      f.state === 'POSTED' &&
      (!worst || severityMeta[f.severity].rank > severityMeta[worst].rank)
    )
      worst = f.severity;
  }
  return {
    ...summary,
    counts,
    total: findings.length,
    maxOpenSeverity: worst,
    needsAttention: counts.POSTED > 0 || summary.lastReview?.status === 'failed',
  };
}

/** Patch the findings on a cached PR page, and recount its summary. Pure — exported for tests. */
export function patchPrDetail(
  data: PrDetailData | null | undefined,
  ids: ReadonlySet<string>,
  patch: Partial<Finding>,
): PrDetailData | null | undefined {
  if (!data || !data.findings.some((f) => ids.has(f.id))) return data;
  const findings = data.findings.map((f) => (ids.has(f.id) ? { ...f, ...patch } : f));
  return { findings, summary: recountPr(data.summary, findings) };
}

/** A finding that moves from one lifecycle state to another on its PR. */
export interface FindingMove {
  repoId: string;
  prNumber: number;
  from: FindingState;
  to: FindingState;
}

/**
 * Move each finding's tally from its old state to its new one on the PR rows of
 * a cached PR list. The worst open severity can only be recounted from all of
 * a PR's findings, so it's cleared once nothing is open and otherwise left for
 * the refetch. Pure — exported for tests.
 */
export function patchPrPages(
  data: InfiniteData<api.PrPage> | undefined,
  moves: readonly FindingMove[],
): InfiniteData<api.PrPage> | undefined {
  if (moves.length === 0) return data;
  return mapPages(data, (page) => ({
    ...page,
    prs: page.prs.map((pr) => {
      const mine = moves.filter((m) => m.repoId === pr.repoId && m.prNumber === pr.prNumber);
      if (mine.length === 0) return pr;
      const counts = { ...pr.counts };
      for (const m of mine) {
        counts[m.from] = Math.max(0, counts[m.from] - 1);
        counts[m.to] += 1;
      }
      return {
        ...pr,
        counts,
        maxOpenSeverity: counts.POSTED > 0 ? pr.maxOpenSeverity : null,
        needsAttention: counts.POSTED > 0 || pr.lastReview?.status === 'failed',
      };
    }),
  }));
}

/** The cached copy of each finding, from any list, single entry or PR page. */
function cachedFindings(
  queryClient: QueryClient,
  mode: DataMode,
  ids: ReadonlySet<string>,
): Map<string, Finding> {
  const found = new Map<string, Finding>();
  const take = (f: Finding) => {
    if (ids.has(f.id) && !found.has(f.id)) found.set(f.id, f);
  };
  for (const [, data] of queryClient.getQueriesData<InfiniteData<api.FindingPage>>({
    queryKey: qk.findingLists(mode),
  })) {
    for (const page of data?.pages ?? []) page.findings.forEach(take);
  }
  for (const [, data] of queryClient.getQueriesData<PrDetailData | null>({
    queryKey: qk.prDetails(mode),
  })) {
    data?.findings.forEach(take);
  }
  for (const id of ids) {
    const single = queryClient.getQueryData<Finding>(qk.finding(mode, id));
    if (single) take(single);
  }
  return found;
}

interface FindingMutationInput {
  ids: string[];
  /** Optimistic patch applied to every cached list, PR and single-item entry. */
  local: Partial<Finding>;
  /** The live API call; null = local-only. */
  send: (() => Promise<unknown>) | null;
}

/**
 * Shared optimistic core for the finding verbs (state, feedback, bulk state):
 * patches the finding everywhere it's cached — the findings lists, its own
 * entry, the PR pages showing it and the PR lists tallying it (and the
 * unfiltered PR counts, whose needs-attention split it can move) — rolls all of
 * it back on failure, and refetches the lot once the last write settles.
 */
function useFindingMutation() {
  const mode = useDataMode();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ send }: FindingMutationInput) =>
      mode === 'live' && send ? send() : Promise.resolve(),
    onMutate: async ({ ids, local }) => {
      const prefixes = [
        qk.findingLists(mode),
        qk.prLists(mode),
        qk.prCountLists(mode),
        qk.prDetails(mode),
      ];
      await Promise.all(prefixes.map((queryKey) => queryClient.cancelQueries({ queryKey })));
      const idSet = new Set(ids);
      const before = cachedFindings(queryClient, mode, idSet);
      const snapshot: Array<[QueryKey, unknown]> = prefixes.flatMap((queryKey) =>
        queryClient.getQueriesData({ queryKey }),
      );
      for (const id of ids)
        snapshot.push([qk.finding(mode, id), queryClient.getQueryData(qk.finding(mode, id))]);

      queryClient.setQueriesData<InfiniteData<api.FindingPage>>(
        { queryKey: qk.findingLists(mode) },
        (data) => patchFindingPages(data, idSet, local),
      );
      for (const id of ids) {
        const single = queryClient.getQueryData<Finding>(qk.finding(mode, id));
        if (single)
          queryClient.setQueryData<Finding>(qk.finding(mode, id), { ...single, ...local });
      }
      queryClient.setQueriesData<PrDetailData | null>({ queryKey: qk.prDetails(mode) }, (data) =>
        patchPrDetail(data, idSet, local),
      );
      const to = local.state;
      const moves: FindingMove[] = to
        ? [...before.values()]
            .filter((f) => f.state !== to)
            .map((f) => ({ repoId: f.repoId, prNumber: f.prNumber, from: f.state, to }))
        : [];
      if (moves.length > 0) {
        // Which PRs flip between needing attention and clear, read off the PR
        // lists before they're patched (a PR shows the same in every one).
        const flips = prAttentionFlips(queryClient, mode, moves);
        queryClient.setQueriesData<InfiniteData<api.PrPage>>(
          { queryKey: qk.prLists(mode) },
          (data) => patchPrPages(data, moves),
        );
        patchPrCounts(queryClient, mode, flips);
      }
      return { snapshot };
    },
    onError: (error, _input, context) => {
      for (const [key, data] of context?.snapshot ?? []) queryClient.setQueryData(key, data);
      toast.error('Couldn’t save to the API', { description: error.message });
    },
    onSettled: () => {
      if (mode === 'live' && queryClient.isMutating() === 1) {
        for (const queryKey of [
          qk.findingLists('live'),
          qk.findingCountLists('live'),
          qk.prLists('live'),
          qk.prCountLists('live'),
          qk.prDetails('live'),
          // Overview's accept rate and resolved count.
          ['live', 'finding-outcomes'] as const,
        ]) {
          void queryClient.invalidateQueries({ queryKey });
        }
      }
    },
  });
}

/** Each moved PR whose needs-attention flips, as +1 (now needs it) or −1 (now clear). */
function prAttentionFlips(
  queryClient: QueryClient,
  mode: DataMode,
  moves: readonly FindingMove[],
): Array<{ repoId: string; delta: 1 | -1 }> {
  const prs = new Map<string, PrSummary>();
  for (const [, data] of queryClient.getQueriesData<InfiniteData<api.PrPage>>({
    queryKey: qk.prLists(mode),
  })) {
    for (const page of data?.pages ?? []) {
      for (const pr of page.prs) prs.set(`${pr.repoId}:${pr.prNumber}`, pr);
    }
  }
  const flips: Array<{ repoId: string; delta: 1 | -1 }> = [];
  for (const [key, pr] of prs) {
    const mine = moves.filter((m) => `${m.repoId}:${m.prNumber}` === key);
    if (mine.length === 0) continue;
    const [next] = patchPrPages({ pages: [{ prs: [pr] }], pageParams: [undefined] }, mine)?.pages[0]
      ?.prs ?? [pr];
    if (next && next.needsAttention !== pr.needsAttention) {
      flips.push({ repoId: pr.repoId, delta: next.needsAttention ? 1 : -1 });
    }
  }
  return flips;
}

/** Shift the unfiltered PR counts (org-wide, and the PR's repo) by the flips. */
function patchPrCounts(
  queryClient: QueryClient,
  mode: DataMode,
  flips: ReadonlyArray<{ repoId: string; delta: 1 | -1 }>,
): void {
  if (flips.length === 0) return;
  for (const [key, counts] of queryClient.getQueriesData<{
    open: number;
    clear: number;
    all: number;
  }>({ queryKey: qk.prCountLists(mode) })) {
    const [, , scope, filters] = key as readonly [DataMode, string, string, FilterKey];
    // A filtered count may not include the PR at all: left to the refetch.
    if (!counts || (filters && Object.keys(filters).length > 0)) continue;
    let open = counts.open;
    for (const f of flips) if (scope === 'all' || scope === f.repoId) open += f.delta;
    open = Math.min(counts.all, Math.max(0, open));
    queryClient.setQueryData(key, { ...counts, open, clear: counts.all - open });
  }
}

/** The finding verbs: lifecycle state (one or many) + 👍/👎 feedback. */
export function useFindingActions() {
  const mutation = useFindingMutation();
  return {
    setState: (id: string, state: FindingState) =>
      mutation.mutate({
        ids: [id],
        local: { state },
        send: () => api.setFindingStateApi(id, state),
      }),
    /**
     * Resolve, dismiss or reopen many at once (the Findings list's selection).
     * `onSuccess` runs once the server has them all — the place for a toast.
     */
    setStateMany: (ids: string[], state: FindingState, opts: { onSuccess?: () => void } = {}) => {
      if (ids.length === 0) return;
      mutation.mutate(
        { ids, local: { state }, send: () => api.setFindingsStateApi(ids, state) },
        { onSuccess: opts.onSuccess },
      );
    },
    /** Feeds per-org calibration; null takes the vote back (recorded server-side). */
    setFeedback: (id: string, signal: FeedbackSignal) =>
      mutation.mutate({
        ids: [id],
        local: { feedback: signal },
        send: () => api.sendFindingFeedback(id, signal),
      }),
  };
}
