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
import { useCallback, useMemo } from 'react';
import { toast } from 'sonner';
import * as api from '../api';
import { useOptionalAuth } from '../auth';
import { pageFor, sharedPage } from '../decisions';
import { demoDataFor } from '../demo-data';
import { restoredStatus, tierOnApproval } from '../domain';
import { useScope } from '../scope';
import type { Decision, DecisionEnforcement, DecisionStatus } from '../types';
import { type DataMode, type FilterKey, type RepoScope, qk } from './keys';
import { useDataMode } from './mode';
import { mapPages } from './pages';
import { repoNamesById, useRepos } from './repos';

/**
 * Page size for the org-wide (`all` repos) decisions list, which is unbounded and
 * so stays paginated.
 */
const DECISIONS_PAGE_SIZE = 50;

/**
 * A single repo's decisions are bounded (~500 max), so we pull them in one page.
 * This keeps the grouped tree stable — it builds once instead of reshuffling
 * services as pages stream in — and matches MAX_DECISION_LIST_LIMIT on the server.
 * It is also why the Queue's sort and source/service filters run client-side:
 * over a repo's whole set, not a page of it.
 */
const REPO_DECISIONS_PAGE_SIZE = 500;

/** Every status bucket at zero — the shape the counts query always returns. */
const ZERO_STATUS_COUNTS: Record<DecisionStatus, number> = {
  ACTIVE: 0,
  PROPOSED: 0,
  SUPERSEDED: 0,
  REJECTED: 0,
  ARCHIVED: 0,
};

/** The filters a decisions list/count can carry (repo scope is separate). */
export interface DecisionFilterOptions {
  statuses?: DecisionStatus[];
  enforcements?: DecisionEnforcement[];
  query?: string;
}

/** A stable, sorted cache-key signature so equal filters share a cache entry. */
function decisionFilterKey(opts: DecisionFilterOptions): FilterKey {
  const key: FilterKey = {};
  if (opts.statuses?.length) key.statuses = [...opts.statuses].sort();
  if (opts.enforcements?.length) key.enforcements = [...opts.enforcements].sort();
  const q = opts.query?.trim().toLowerCase();
  if (q) key.query = q;
  return key;
}

/**
 * True when two list/count keys differ at most in their search text. Powers
 * `placeholderData`: while you type, the previous result stays on screen (no
 * skeleton per keystroke, and the tab counts never dip to 0 mid-search), but a
 * tab or repo change — a different set — still loads fresh. Pure — exported for
 * tests.
 */
export function differsOnlyInQuery(a: QueryKey, b: QueryKey): boolean {
  if (a.length !== b.length) return false;
  const strip = (key: QueryKey) =>
    key.map((part) => {
      if (part && typeof part === 'object' && !Array.isArray(part)) {
        const { query: _query, ...rest } = part as Record<string, unknown>;
        return rest;
      }
      return part;
    });
  return JSON.stringify(strip(a)) === JSON.stringify(strip(b));
}

/** The same predicate the server applies — used to filter the demo seed locally. */
function matchesDecision(
  d: Decision,
  opts: DecisionFilterOptions,
  activeRepoId: string | 'all',
): boolean {
  if (activeRepoId !== 'all' && d.repoId !== activeRepoId) return false;
  if (opts.statuses?.length && !opts.statuses.includes(d.status)) return false;
  if (opts.enforcements?.length && !opts.enforcements.includes(d.enforcement)) return false;
  const q = opts.query?.trim().toLowerCase();
  if (q && !decisionMatchesQuery(d, q)) return false;
  return true;
}

/**
 * Free-text match over a decision's title, rationale, scope paths and provenance
 * refs/labels. Path matching is a plain substring test (leading slashes ignored)
 * so typing part of a path — `src/core`, `/src`, or a single segment — surfaces
 * every decision that governs it. Provenance is searched because it is the path
 * the UI *shows* for a repo-wide decision, which has no include path of its own.
 * Only include/exclude paths are searched from the scope (matching the server:
 * `modules` isn't a denormalized column there, so it isn't queryable in prod).
 *
 * Exported for its own unit test — it has to stay in step with
 * `decisionFilterConds` in `@repo/db`, and a drift between the two shows up as
 * demo mode disagreeing with production over the same query.
 */
export function decisionMatchesQuery(d: Decision, q: string): boolean {
  if (d.title.toLowerCase().includes(q)) return true;
  if (d.rationale.toLowerCase().includes(q)) return true;
  const needle = q.replace(/^\/+/, '');
  if (needle === '') return false;
  const paths = [...d.scope.includePaths, ...d.scope.excludePaths];
  if (paths.some((p) => p.toLowerCase().includes(needle))) return true;
  return d.provenance.some(
    (p) =>
      (p.ref ?? '').toLowerCase().includes(needle) ||
      (p.label ?? '').toLowerCase().includes(needle),
  );
}

/** The demo store's cache key — one seeded entry per demo workspace. */
const demoStoreKey = (orgId: string | undefined) =>
  [...qk.decisions('demo', 'all'), orgId ?? ''] as const;

/**
 * The demo decision store: one seeded cache entry, keyed identically for every
 * caller so useDecisions and useDecisionCounts read the same rows and both
 * reflect local curation (mutations patch this entry). Live never enables it.
 */
function useDemoDecisionStore(mode: DataMode) {
  const session = useOptionalAuth()?.session;
  const orgId = session?.orgId;
  return useInfiniteQuery({
    // Keyed by the active workspace so each demo workspace has its own decisions;
    // the list-prefix the mutation patches (['demo','decisions']) still matches.
    queryKey: demoStoreKey(orgId),
    queryFn: async (): Promise<api.DecisionPage> => ({ decisions: demoDataFor(orgId).decisions }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: () => undefined,
    enabled: mode === 'demo',
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
  });
}

/**
 * The decisions list for the active repo scope + filters, as an infinite query.
 *
 * Live: one cache entry per (scope, filters) — the status/enforcement/text filters are
 * pushed to the server, so pagination and the tab's rows are exact (no
 * client-side splitting of a partial page). Demo: a single seeded entry filtered
 * locally with the same predicate.
 */
export function useDecisions(opts: DecisionFilterOptions = {}) {
  const mode = useDataMode();
  const { activeRepoId } = useScope();
  const scope: RepoScope = activeRepoId;
  const repos = useRepos();
  const repoNames = repos.data;
  const filterKey = decisionFilterKey(opts);
  const liveKey = qk.decisions('live', scope, filterKey);

  const demoStore = useDemoDecisionStore(mode);
  const liveQuery = useInfiniteQuery({
    queryKey: liveKey,
    queryFn: async ({ pageParam }): Promise<api.DecisionPage> =>
      api.listDecisions(repoNamesById(repoNames), {
        limit: scope === 'all' ? DECISIONS_PAGE_SIZE : REPO_DECISIONS_PAGE_SIZE,
        cursor: pageParam,
        repoId: scope === 'all' ? undefined : scope,
        statuses: opts.statuses,
        enforcements: opts.enforcements,
        query: opts.query,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor,
    // Searching keeps the rows on screen until the new matches arrive.
    placeholderData: (previous, previousQuery) =>
      previousQuery && differsOnlyInQuery(previousQuery.queryKey, liveKey) ? previous : undefined,
    // The adapters need repo names; wait for the root repos query in live.
    enabled: mode === 'live' && repos.isSuccess,
    staleTime: 30_000,
  });

  const query = mode === 'demo' ? demoStore : liveQuery;

  const decisions = useMemo(() => {
    const all = query.data?.pages.flatMap((p) => p.decisions) ?? [];
    // Live already filtered server-side; demo filters the shared seed here.
    return mode === 'demo' ? all.filter((d) => matchesDecision(d, opts, activeRepoId)) : all;
  }, [query.data, mode, activeRepoId, opts]);

  return {
    decisions,
    /** First load and each scope/tab change (new cache entry) — show skeletons. */
    isLoading: query.isPending,
    /** A refetch or a new search is in flight while the previous rows stay up. */
    isFetching: query.isFetching,
    /** The rows on screen are the previous search's, kept while the new one loads. */
    isPlaceholderData: query.isPlaceholderData,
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
 * All ACTIVE decisions for one repo, in a single (non-paginated) fetch. Powers
 * the PR "decisions in scope" panel and cited-decision provenance, where we need
 * the whole active set to match against the PR's changed paths — not a page of
 * it. Per-repo active decisions are bounded, so one 200-row fetch is enough.
 * Curation refreshes it (live) and the demo reads the curated demo store.
 */
export function useRepoActiveDecisions(repoId: string): Decision[] {
  const mode = useDataMode();
  const repos = useRepos();
  const repoNames = repos.data;
  const demoStore = useDemoDecisionStore(mode);

  const live = useQuery({
    queryKey: qk.repoActiveDecisions('live', repoId),
    queryFn: async () => {
      const { decisions } = await api.listDecisions(repoNamesById(repoNames), {
        repoId,
        statuses: ['ACTIVE'],
        limit: 200,
      });
      return decisions;
    },
    enabled: mode === 'live' && repos.isSuccess,
    staleTime: 60_000,
  });

  const demo = useMemo(
    () =>
      mode === 'demo'
        ? (demoStore.data?.pages.flatMap((p) => p.decisions) ?? []).filter(
            (d) => d.repoId === repoId && d.status === 'ACTIVE',
          )
        : [],
    [mode, demoStore.data, repoId],
  );

  return mode === 'demo' ? demo : (live.data ?? []);
}

/**
 * Decision counts per status for the current repo scope + enforcement/text filters —
 * the source of truth for the tab badges. Counts describe the whole filtered
 * set, not the loaded page, so a tab never undercounts. Live hits the count
 * endpoint (and keeps the previous counts while only the search changes); demo
 * derives from the shared seed store (so local curation moves the numbers
 * immediately).
 */
export function useDecisionCountsQuery(opts: Omit<DecisionFilterOptions, 'statuses'> = {}): {
  counts: Record<DecisionStatus, number>;
  /** Fresh counts are loading (a search, or a refetch after curation). */
  isFetching: boolean;
  /** The counts shown are the previous search's, kept while the new ones load. */
  isPlaceholderData: boolean;
} {
  const mode = useDataMode();
  const { activeRepoId } = useScope();
  const scope: RepoScope = activeRepoId;
  const repos = useRepos();
  const filterKey = decisionFilterKey(opts);
  const liveKey = qk.decisionCounts('live', scope, filterKey);

  const demoStore = useDemoDecisionStore(mode);
  const live = useQuery({
    queryKey: liveKey,
    queryFn: () =>
      api.getDecisionCounts({
        repoId: scope === 'all' ? undefined : scope,
        enforcements: opts.enforcements,
        query: opts.query,
      }),
    placeholderData: (previous, previousQuery) =>
      previousQuery && differsOnlyInQuery(previousQuery.queryKey, liveKey) ? previous : undefined,
    enabled: mode === 'live' && repos.isSuccess,
    staleTime: 30_000,
  });

  const counts = useMemo(() => {
    if (mode === 'demo') {
      const all = demoStore.data?.pages.flatMap((p) => p.decisions) ?? [];
      const counts = { ...ZERO_STATUS_COUNTS };
      for (const d of all) if (matchesDecision(d, opts, activeRepoId)) counts[d.status]++;
      return counts;
    }
    return live.data ?? ZERO_STATUS_COUNTS;
  }, [mode, demoStore.data, live.data, activeRepoId, opts]);

  return {
    counts,
    isFetching: mode === 'live' && live.isFetching,
    isPlaceholderData: mode === 'live' && live.isPlaceholderData,
  };
}

/** {@link useDecisionCountsQuery}'s counts alone — the tab badges and nav counts. */
export function useDecisionCounts(
  opts: Omit<DecisionFilterOptions, 'statuses'> = {},
): Record<DecisionStatus, number> {
  return useDecisionCountsQuery(opts).counts;
}

/**
 * A decision's enforcement impact — how many findings cite it and when it was
 * last cited. Live hits the impact endpoint; demo derives it from the shared
 * findings seed so the panel still reads meaningfully offline.
 */
export function useDecisionImpact(id: string | null | undefined): api.DecisionImpact | undefined {
  const mode = useDataMode();
  const orgId = useOptionalAuth()?.session?.orgId;

  const live = useQuery({
    queryKey: qk.decisionImpact('live', id ?? 'none'),
    queryFn: () => api.getDecisionImpact(id as string),
    enabled: !!id && mode === 'live',
    staleTime: 60_000,
  });

  const demo = useMemo<api.DecisionImpact | undefined>(() => {
    if (mode !== 'demo' || !id) return undefined;
    const cited = demoDataFor(orgId).findings.filter((f) => f.decisionId === id);
    const last =
      cited
        .map((f) => f.createdAt)
        .sort()
        .at(-1) ?? null;
    return { findings: cited.length, lastCitedAt: last };
  }, [mode, orgId, id]);

  return mode === 'demo' ? demo : live.data;
}

/**
 * One decision by id, fetched directly — the fallback when a link or a finding
 * cites a decision that isn't in the loaded list pages. Demo never needs it
 * (the seed list is complete), so it only runs live. A 404 isn't retried, so a
 * bad `?d=` reads as "not found" at once.
 */
export function useDecision(id: string | null | undefined, enabled = true) {
  const mode = useDataMode();
  const repos = useRepos();
  const repoNames = repos.data;
  return useQuery({
    queryKey: qk.decision(mode, id ?? 'none'),
    queryFn: () => api.getDecision(id as string, repoNamesById(repoNames)),
    enabled: enabled && !!id && mode === 'live' && repos.isSuccess,
  });
}

// ── History ──────────────────────────────────────────────────────────────────

/** The actions a decision's history can hold (core's audit/schema.ts). */
export type DecisionHistoryAction =
  | 'decision.created'
  | 'decision.imported'
  | 'decision.edited'
  | 'decision.approved'
  | 'decision.rejected'
  | 'decision.archived'
  | 'decision.restored'
  | 'decision.deleted';

/**
 * A plausible history for a demo decision that hasn't been curated this
 * session: how it entered the store, and how it left the queue if it did.
 * Tently (actor null) mined or proposed it; anything typed in or imported was
 * the demo user. Pure — exported for tests.
 */
export function seedDemoHistory(d: Decision, login: string): api.DecisionHistoryEvent[] {
  const byTently = d.tier === 'MINED' || d.tier === 'PROPOSED';
  const imported = d.tier === 'MANUAL' && d.provenance.some((p) => p.kind === 'DOC');
  const you = { githubUserId: 0, login };
  const events: api.DecisionHistoryEvent[] = [
    {
      id: `${d.id}:created`,
      actor: byTently ? null : you,
      action: imported ? 'decision.imported' : 'decision.created',
      subjectLabel: d.title,
      data: { tier: d.tier },
      createdAt: d.createdAt,
    },
  ];
  const left: Partial<Record<DecisionStatus, DecisionHistoryAction>> = {
    REJECTED: 'decision.rejected',
    ARCHIVED: 'decision.archived',
  };
  const action = left[d.status];
  if (action && d.updatedAt !== d.createdAt) {
    events.unshift({
      id: `${d.id}:${d.status}`,
      actor: you,
      action,
      subjectLabel: d.title,
      data: { to: d.status },
      createdAt: d.updatedAt,
    });
  }
  return events;
}

/** Prepend an event to a demo decision's history (seeding it first if unopened). */
function appendDemoHistory(
  queryClient: QueryClient,
  decision: Decision,
  login: string,
  event: { action: DecisionHistoryAction; data?: Record<string, unknown> },
) {
  queryClient.setQueryData<api.DecisionHistoryEvent[]>(
    qk.decisionHistory('demo', decision.id),
    (prev) => [
      {
        id: crypto.randomUUID(),
        actor: { githubUserId: 0, login },
        action: event.action,
        subjectLabel: decision.title,
        data: event.data ?? {},
        createdAt: new Date().toISOString(),
      },
      ...(prev ?? seedDemoHistory(decision, login)),
    ],
  );
}

/**
 * A decision's history, newest first — who created, edited, approved,
 * rejected, archived or restored it, and when. Live reads the workspace audit
 * log (any member may read one decision's); demo seeds a plausible start and
 * records the session's own curation on top.
 */
export function useDecisionHistory(decision: Decision | null) {
  const mode = useDataMode();
  const login = useOptionalAuth()?.session?.login ?? 'you';
  const id = decision?.id ?? 'none';

  const live = useInfiniteQuery({
    queryKey: qk.decisionHistory('live', id),
    queryFn: ({ pageParam }) => api.listDecisionHistory(id, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: mode === 'live' && decision !== null,
    staleTime: 30_000,
  });

  const demo = useQuery({
    queryKey: qk.decisionHistory('demo', id),
    queryFn: () => (decision ? seedDemoHistory(decision, login) : []),
    enabled: mode === 'demo' && decision !== null,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
  });

  if (mode === 'demo') {
    return {
      events: demo.data ?? [],
      isLoading: demo.isPending && decision !== null,
      isError: false,
      hasMore: false,
      loadMore: () => {},
    };
  }
  return {
    events: live.data?.pages.flatMap((p) => p.events) ?? [],
    isLoading: live.isPending && decision !== null,
    isError: live.isError,
    hasMore: live.hasNextPage,
    loadMore: () => {
      if (!live.isFetchingNextPage) void live.fetchNextPage();
    },
  };
}

// ── Mutations ────────────────────────────────────────────────────────────────

/** Apply an optimistic patch to a decision across an infinite list's pages.
 * Pure — exported for tests. */
export function patchDecisionPages(
  data: InfiniteData<api.DecisionPage> | undefined,
  id: string,
  patch: Partial<Decision>,
  updatedAt: string,
): InfiniteData<api.DecisionPage> | undefined {
  return mapPages(data, (page) => ({
    ...page,
    decisions: page.decisions.map((d) => (d.id === id ? { ...d, ...patch, updatedAt } : d)),
  }));
}

/**
 * Whether a cached list still holds a row, judged by the filter its cache key
 * carries: a status- or enforcement-filtered list (a tab) drops a row that no
 * longer matches, so an approved proposal leaves the queue at once and can't be
 * clicked twice. Anything that isn't a filter object (the demo store's key)
 * holds every row — its readers filter. Pure — exported for tests.
 */
export function listHolds(filters: unknown, d: Pick<Decision, 'status' | 'enforcement'>): boolean {
  if (!filters || typeof filters !== 'object' || Array.isArray(filters)) return true;
  const { statuses, enforcements } = filters as FilterKey;
  if (Array.isArray(statuses) && !statuses.includes(d.status)) return false;
  if (Array.isArray(enforcements) && !enforcements.includes(d.enforcement)) return false;
  return true;
}

/** {@link patchDecisionPages}, then drop the row if this list no longer holds it. */
export function applyDecisionPatch(
  data: InfiniteData<api.DecisionPage> | undefined,
  id: string,
  patch: Partial<Decision>,
  updatedAt: string,
  filters: unknown,
): InfiniteData<api.DecisionPage> | undefined {
  return mapPages(data, (page) => ({
    ...page,
    decisions: page.decisions.flatMap((d) => {
      if (d.id !== id) return [d];
      const next = { ...d, ...patch, updatedAt };
      return listHolds(filters, next) ? [next] : [];
    }),
  }));
}

/**
 * Move one decision between status buckets of a cached counts entry, when it
 * counts there (same repo scope and filters) — so the tab badges and the nav
 * move with the click, not a refetch later. Pure — exported for tests.
 */
export function shiftCounts(
  counts: Record<DecisionStatus, number>,
  filters: unknown,
  scope: unknown,
  before: Decision,
  after: Decision,
): Record<DecisionStatus, number> {
  const f = (filters && typeof filters === 'object' ? filters : {}) as FilterKey;
  const opts: DecisionFilterOptions = {
    enforcements: f.enforcements as DecisionEnforcement[] | undefined,
    query: typeof f.query === 'string' ? f.query : undefined,
  };
  const repoScope = typeof scope === 'string' ? scope : 'all';
  const next = { ...counts };
  if (matchesDecision(before, opts, repoScope))
    next[before.status] = Math.max(0, next[before.status] - 1);
  if (matchesDecision(after, opts, repoScope)) next[after.status] += 1;
  return next;
}

/** A decision from any cache that holds it — the single entry, a list, an active set. */
function cachedDecision(
  queryClient: QueryClient,
  mode: DataMode,
  id: string,
): Decision | undefined {
  const single = queryClient.getQueryData<Decision>(qk.decision(mode, id));
  if (single) return single;
  for (const [, data] of queryClient.getQueriesData<InfiniteData<api.DecisionPage>>({
    queryKey: qk.decisionLists(mode),
  })) {
    for (const page of data?.pages ?? []) {
      const hit = page.decisions.find((d) => d.id === id);
      if (hit) return hit;
    }
  }
  for (const [, data] of queryClient.getQueriesData<Decision[]>({
    queryKey: qk.repoActiveDecisionLists(mode),
  })) {
    const hit = data?.find((d) => d.id === id);
    if (hit) return hit;
  }
  return undefined;
}

/** A toast shown once the server accepted a mutation — never before. */
export interface MutationToast {
  title: string;
  description?: string;
  tone?: 'success' | 'neutral';
  action?: { label: string; onClick: () => void };
}

/** Long enough to reach an Undo after reading the toast. */
const UNDO_TOAST_MS = 8000;

function showToast(t: MutationToast) {
  const options = {
    description: t.description,
    ...(t.action ? { action: t.action, duration: UNDO_TOAST_MS } : {}),
  };
  if (t.tone === 'neutral') toast(t.title, options);
  else toast.success(t.title, options);
}

interface DecisionMutationInput {
  id: string;
  /** Optimistic patch applied to every cached list + the single-item entry. */
  local: Partial<Decision>;
  /** PATCH body sent in live mode; null = local-only. */
  server: Parameters<typeof api.patchDecision>[1] | null;
  /**
   * Part of a bulk burst: suppresses the per-item refetch (so a mid-burst
   * invalidation can't clobber another item's still-in-flight optimistic patch)
   * and the per-item error toast. The bulk caller settles and summarizes once.
   */
  bulk?: boolean;
  /** Shown when the server accepts. */
  toast?: MutationToast;
  /** The history event this is — the demo store records it; live re-reads the server's. */
  history?: { action: DecisionHistoryAction; data?: Record<string, unknown> };
  /**
   * Part of a bulk curation: this item's share of one batched call
   * (`batchCuration`), awaited instead of its own PATCH.
   */
  batched?: Promise<void>;
}

/**
 * Send a bulk curation as one `PATCH /v1/decisions` per 200 ids, handing each
 * id a promise that settles with its own outcome — so every row keeps its own
 * optimistic patch and rollback, but the server sees a handful of requests,
 * not one per row.
 */
function batchCuration(verb: CurationVerb, ids: string[]): Map<string, Promise<void>> {
  const settle = new Map<string, { resolve: () => void; reject: (e: Error) => void }>();
  const promises = new Map<string, Promise<void>>();
  for (const id of ids) {
    const p = new Promise<void>((resolve, reject) => settle.set(id, { resolve, reject }));
    // Each is awaited by its mutation; until then, don't report it unhandled.
    p.catch(() => {});
    promises.set(id, p);
  }
  void (async () => {
    for (let i = 0; i < ids.length; i += api.DECISIONS_BULK_MAX) {
      const chunk = ids.slice(i, i + api.DECISIONS_BULK_MAX);
      try {
        const results = new Map((await api.curateDecisions(chunk, verb)).map((r) => [r.id, r]));
        for (const id of chunk) {
          const r = results.get(id);
          if (r?.ok) settle.get(id)?.resolve();
          else settle.get(id)?.reject(new Error(r?.error ?? 'Not updated.'));
        }
      } catch (error) {
        const e = error instanceof Error ? error : new Error('Request failed.');
        for (const id of chunk) settle.get(id)?.reject(e);
      }
    }
  })();
  return promises;
}

/** Re-sync every live decision view from the server once a write settled. */
function invalidateDecisionViews(queryClient: QueryClient, ids: string[] = []) {
  void queryClient.invalidateQueries({ queryKey: qk.decisionLists('live') });
  void queryClient.invalidateQueries({ queryKey: qk.decisionCountLists('live') });
  void queryClient.invalidateQueries({ queryKey: qk.repoActiveDecisionLists('live') });
  for (const id of ids) {
    void queryClient.invalidateQueries({ queryKey: qk.decision('live', id) });
    void queryClient.invalidateQueries({ queryKey: qk.decisionHistory('live', id) });
  }
}

/**
 * The one decision mutation: optimistically patches every cached list (all
 * scopes — dropping the row from tabs it no longer belongs to), the tab counts,
 * the single-item cache and the repo active sets; rolls all of them back if the
 * server rejects the write, and re-syncs live caches once it settles. Demo
 * applies the same optimistic path but never talks to the network and never
 * invalidates (the cache IS the demo store). Toasts are mutation-level, so they
 * still fire after the row that started them has left the screen.
 */
/**
 * The mutation key every curation write carries, so a view can tell "the queue
 * emptied because someone curated it" (`useIsMutating`) from "a search matched
 * nothing".
 */
export const DECISION_CURATION_KEY = ['decision-curation'] as const;

function useDecisionMutation() {
  const mode = useDataMode();
  const queryClient = useQueryClient();
  const login = useOptionalAuth()?.session?.login ?? 'you';
  return useMutation({
    mutationKey: DECISION_CURATION_KEY,
    mutationFn: ({ id, server, batched }: DecisionMutationInput) =>
      mode !== 'live'
        ? Promise.resolve()
        : batched
          ? batched
          : server
            ? api.patchDecision(id, server)
            : Promise.resolve(),
    onMutate: async ({ id, local }) => {
      await Promise.all([
        queryClient.cancelQueries({ queryKey: qk.decisionLists(mode) }),
        queryClient.cancelQueries({ queryKey: qk.decisionCountLists(mode) }),
      ]);
      const before = cachedDecision(queryClient, mode, id);
      const lists = queryClient.getQueriesData<InfiniteData<api.DecisionPage>>({
        queryKey: qk.decisionLists(mode),
      });
      const counts = queryClient.getQueriesData<Record<DecisionStatus, number>>({
        queryKey: qk.decisionCountLists(mode),
      });
      const active = queryClient.getQueriesData<Decision[]>({
        queryKey: qk.repoActiveDecisionLists(mode),
      });
      const single = queryClient.getQueryData<Decision>(qk.decision(mode, id));
      const updatedAt = new Date().toISOString();

      for (const [key, data] of lists) {
        if (data)
          queryClient.setQueryData(key, applyDecisionPatch(data, id, local, updatedAt, key[3]));
      }
      if (before) {
        const after = { ...before, ...local };
        for (const [key, data] of counts) {
          if (data) queryClient.setQueryData(key, shiftCounts(data, key[3], key[2], before, after));
        }
      }
      for (const [key, data] of active) {
        if (!data) continue;
        queryClient.setQueryData<Decision[]>(
          key,
          data.flatMap((d) => {
            if (d.id !== id) return [d];
            const next = { ...d, ...local, updatedAt };
            return next.status === 'ACTIVE' ? [next] : [];
          }),
        );
      }
      if (single) {
        queryClient.setQueryData<Decision>(qk.decision(mode, id), {
          ...single,
          ...local,
          updatedAt,
        });
      }
      return { lists, counts, active, single, before, id };
    },
    onError: (error, variables, context) => {
      for (const [key, data] of [
        ...(context?.lists ?? []),
        ...(context?.counts ?? []),
        ...(context?.active ?? []),
      ]) {
        queryClient.setQueryData(key, data);
      }
      if (context?.single) {
        queryClient.setQueryData(qk.decision(mode, context.id), context.single);
      }
      if (!variables.bulk) toast.error('Couldn’t save to the API', { description: error.message });
    },
    onSuccess: (_data, variables, context) => {
      if (variables.toast) showToast(variables.toast);
      if (mode === 'demo' && variables.history && context?.before) {
        appendDemoHistory(queryClient, context.before, login, variables.history);
      }
    },
    onSettled: (_data, _error, variables) => {
      // Bulk bursts invalidate once, deterministically, after every item
      // settles (see `curateMany`) — a per-item refetch here would race the
      // still-in-flight items and clobber their optimistic patches.
      if (variables.bulk) return;
      if (mode === 'live') invalidateDecisionViews(queryClient, [variables.id]);
    },
  });
}

export interface EditableDecisionFields {
  title: string;
  rationale: string;
  /**
   * Curation's most useful correction: the miner defaults to ADVISORY when it is
   * unsure, so promoting a genuinely breaking rule to BLOCKING is the edit that
   * changes what review does with it.
   */
  enforcement: DecisionEnforcement;
  /** Where it applies — the service picker, paths and exclusions. */
  scope?: Decision['scope'];
  exemplars?: Decision['exemplars'];
}

/** The four status verbs curation offers. */
export type CurationVerb = 'approve' | 'reject' | 'archive' | 'restore';

/**
 * The optimistic patch a verb applies, mirroring the server: approving
 * ratifies a PROPOSED-tier inference as EXPLICIT; restore undoes reject (→
 * PROPOSED) and archive (→ ACTIVE). An unknown starting point patches only what
 * is certain — the refetch brings the rest. Pure — exported for tests.
 */
export function curationPatch(
  verb: CurationVerb,
  d: Pick<Decision, 'status' | 'tier'> | undefined,
): Partial<Decision> {
  switch (verb) {
    case 'approve': {
      const tier = d ? tierOnApproval(d.tier) : undefined;
      return { status: 'ACTIVE', ...(d && tier !== d.tier ? { tier } : {}) };
    }
    case 'reject':
      return { status: 'REJECTED' };
    case 'archive':
      return { status: 'ARCHIVED' };
    case 'restore': {
      const to = d ? restoredStatus(d.status) : null;
      return to ? { status: to } : {};
    }
  }
}

const HISTORY_BY_VERB: Record<CurationVerb, DecisionHistoryAction> = {
  approve: 'decision.approved',
  reject: 'decision.rejected',
  archive: 'decision.archived',
  restore: 'decision.restored',
};

const PAST: Record<CurationVerb, string> = {
  approve: 'Approved',
  reject: 'Rejected',
  archive: 'Archived',
  restore: 'Restored',
};

/** The fields an edit changes — the demo history's `decision.edited` payload. */
function editHistoryData(before: Decision, fields: EditableDecisionFields) {
  const changed: string[] = [];
  const data: Record<string, unknown> = {};
  if (fields.title !== before.title) {
    changed.push('title');
    data.title = { from: before.title, to: fields.title };
  }
  if (fields.rationale !== before.rationale) changed.push('rationale');
  if (fields.enforcement !== before.enforcement) {
    changed.push('enforcement');
    data.enforcement = { from: before.enforcement, to: fields.enforcement };
  }
  if (fields.scope && JSON.stringify(fields.scope) !== JSON.stringify(before.scope)) {
    changed.push('scope');
  }
  if (fields.exemplars && JSON.stringify(fields.exemplars) !== JSON.stringify(before.exemplars)) {
    changed.push('exemplars');
  }
  return changed.length > 0 ? { fields: changed, ...data } : null;
}

type DecisionArg = string | Decision;

/**
 * The curation verbs the queue, tree and detail sheet use. Each patches
 * optimistically and toasts once the server answers; reject and archive offer
 * Undo (a restore), in live and demo alike. Pass the Decision where you have it
 * (its title and tier shape the toast and the patch); an id is looked up in the
 * cache.
 */
export function useCurateDecision() {
  const mode = useDataMode();
  const queryClient = useQueryClient();
  const mutation = useDecisionMutation();
  const { mutate, mutateAsync } = mutation;

  const resolve = (d: DecisionArg): Decision | undefined =>
    typeof d === 'string' ? cachedDecision(queryClient, mode, d) : d;

  const run = (verb: CurationVerb, arg: DecisionArg) => {
    const id = typeof arg === 'string' ? arg : arg.id;
    // The cache is fresher than the row that was clicked: a second click on a
    // row that is already on its way out finds it curated, and sends nothing.
    const d = cachedDecision(queryClient, mode, id) ?? resolve(arg);
    const local = curationPatch(verb, d);
    if (d && (local.status === undefined || local.status === d.status)) return;
    const page = pageFor(d?.enforcement ?? 'ADVISORY');
    const title = d?.title;
    const toastFor = (): MutationToast => {
      switch (verb) {
        case 'approve':
          return { title: `${page.Noun} approved`, description: title };
        case 'reject':
          return { title: 'Proposal rejected', description: title, tone: 'neutral' };
        case 'archive':
          return { title: `${page.Noun} archived`, description: title, tone: 'neutral' };
        case 'restore':
          return {
            title:
              local.status === 'PROPOSED' ? 'Back in the review queue' : `${page.Noun} restored`,
            description: title,
          };
      }
    };
    const t = toastFor();
    // Undo restores from where this leaves it, not from the stale row.
    const undoFrom: Decision | null =
      (verb === 'reject' || verb === 'archive') && d ? { ...d, ...local } : null;
    mutate({
      id,
      local,
      server: { status: verb },
      history: {
        action: HISTORY_BY_VERB[verb],
        data: local.status ? { from: d?.status, to: local.status } : {},
      },
      toast: undoFrom
        ? { ...t, action: { label: 'Undo', onClick: () => run('restore', undoFrom) } }
        : t,
    });
  };

  /**
   * One verb over many rows (Approve all, the selection bar). Every item fires
   * the same optimistic mutation in parallel with `bulk: true`, then — once
   * *all* have settled server-side — the live views are invalidated exactly
   * once and one summary toast reports what happened ("Approved 12 · 1
   * failed"). Resolves with the tally.
   */
  const curateMany = async (verb: CurationVerb, rows: Decision[]) => {
    // Rows already where this verb would take them (curated meanwhile) are skipped.
    const decisions = rows
      .map((row) => cachedDecision(queryClient, mode, row.id) ?? row)
      .filter((d) => {
        const to = curationPatch(verb, d).status;
        return to !== undefined && to !== d.status;
      });
    // Live: one batched call per 200 rows; each row still patches and rolls
    // back on its own.
    const batch =
      mode === 'live'
        ? batchCuration(
            verb,
            decisions.map((d) => d.id),
          )
        : null;
    const results = await Promise.allSettled(
      decisions.map((d) =>
        mutateAsync({
          id: d.id,
          local: curationPatch(verb, d),
          server: { status: verb },
          bulk: true,
          history: { action: HISTORY_BY_VERB[verb] },
          batched: batch?.get(d.id),
        }),
      ),
    );
    if (mode === 'live') {
      invalidateDecisionViews(
        queryClient,
        decisions.map((d) => d.id),
      );
    }
    const failed = results.filter((r) => r.status === 'rejected').length;
    const ok = results.length - failed;
    const shared = sharedPage(decisions.map((d) => d.enforcement));
    const noun = (n: number) => {
      const word = shared ? shared.noun : 'decision';
      return n === 1 ? word : `${word}s`;
    };
    const done = decisions.filter((_, i) => results[i]?.status === 'fulfilled');
    if (ok === 0) {
      toast.error(`Couldn’t update ${failed} ${noun(failed)}`, {
        description: 'Nothing changed. Try again.',
      });
    } else {
      const summary = `${PAST[verb]} ${ok} ${noun(ok)}${failed > 0 ? ` · ${failed} failed` : ''}`;
      const undo =
        verb === 'reject' || verb === 'archive'
          ? {
              duration: UNDO_TOAST_MS,
              action: {
                label: 'Undo',
                onClick: () =>
                  void curateMany(
                    'restore',
                    done.map((d) => ({ ...d, ...curationPatch(verb, d) })),
                  ),
              },
            }
          : {};
      if (failed > 0) toast.warning(summary, undo);
      else toast.success(summary, undo);
    }
    return { ok, failed };
  };

  return {
    /** Ratify a proposal: it becomes active (a PROPOSED-tier inference, EXPLICIT). */
    approve: (d: DecisionArg) => run('approve', d),
    reject: (d: DecisionArg) => run('reject', d),
    /** Archive is the retire path — preserves provenance, no hard delete. */
    archive: (d: DecisionArg) => run('archive', d),
    /** Undo a reject (back to the queue) or an archive (back to active). */
    restore: (d: DecisionArg) => run('restore', d),
    curateMany,
    /** "Approve all": {@link curateMany} with `approve`. */
    approveMany: (decisions: Decision[]) => curateMany('approve', decisions),
    /**
     * Save an edit. `onSuccess` / `onError` tell the editor when the server
     * answered, so it keeps the draft until the save holds — a failed save
     * rolls the view back but must not throw away what was typed.
     */
    edit: (
      d: DecisionArg,
      fields: EditableDecisionFields,
      opts?: { toast?: MutationToast; onSuccess?: () => void; onError?: () => void },
    ) => {
      const before = resolve(d);
      const id = typeof d === 'string' ? d : d.id;
      const history = before ? editHistoryData(before, fields) : null;
      mutate(
        {
          id,
          local: fields,
          server: fields,
          toast: opts?.toast ?? {
            title: `${pageFor(fields.enforcement).Noun} updated`,
            description: fields.title,
          },
          ...(history ? { history: { action: 'decision.edited' as const, data: history } } : {}),
        },
        { onSuccess: opts?.onSuccess, onError: opts?.onError },
      );
    },
    /** True while any curation write from this hook is in flight. */
    isPending: mutation.isPending,
  };
}

/** Drop a decision from every page of an infinite list. Pure — exported for tests. */
export function removeDecisionFromPages(
  data: InfiniteData<api.DecisionPage> | undefined,
  id: string,
): InfiniteData<api.DecisionPage> | undefined {
  return mapPages(data, (page) => ({
    ...page,
    decisions: page.decisions.filter((d) => d.id !== id),
  }));
}

/** What `useDeleteDecision` needs: the row, plus the word for the half it's on. */
export interface DeleteDecisionVars {
  id: string;
  title: string;
  /** Capitalised noun for this decision's page — "Decision" or "Pattern". */
  noun: string;
}

/**
 * Permanent delete. Unlike the curation verbs this evicts rather than patches:
 * the row leaves every cached list and its single-item entry, and is restored on
 * failure. Owner-only server-side (403 otherwise).
 *
 * The row disappears optimistically but the *toast* waits for the server, so a
 * rejected delete never reports success alongside its own error.
 */
export function useDeleteDecision() {
  const mode = useDataMode();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: DeleteDecisionVars) =>
      mode === 'live' ? api.deleteDecision(id) : Promise.resolve(),
    onMutate: async ({ id }) => {
      await queryClient.cancelQueries({ queryKey: qk.decisionLists(mode) });
      const lists = queryClient.getQueriesData<InfiniteData<api.DecisionPage>>({
        queryKey: qk.decisionLists(mode),
      });
      const single = queryClient.getQueryData<Decision>(qk.decision(mode, id));
      queryClient.setQueriesData<InfiniteData<api.DecisionPage>>(
        { queryKey: qk.decisionLists(mode) },
        (data) => removeDecisionFromPages(data, id),
      );
      queryClient.removeQueries({ queryKey: qk.decision(mode, id) });
      return { lists, single, id };
    },
    onSuccess: (_data, { title, noun }) => {
      toast.success(`${noun} deleted`, { description: title });
    },
    onError: (error, _vars, context) => {
      for (const [key, data] of context?.lists ?? []) {
        queryClient.setQueryData(key, data);
      }
      if (context?.single) {
        queryClient.setQueryData(qk.decision(mode, context.id), context.single);
      }
      toast.error('Couldn’t delete', { description: error.message });
    },
    onSettled: () => {
      if (mode === 'live') invalidateDecisionViews(queryClient);
    },
  });
}

// ── Create + import ──────────────────────────────────────────────────────────

/** Synthesize a full view-model Decision from create input (demo mode only). */
function demoDecisionFrom(repoId: string, repo: string, input: api.CreateDecisionInput): Decision {
  const now = new Date().toISOString();
  return {
    id: crypto.randomUUID(),
    repoId,
    repo,
    title: input.title,
    rationale: input.rationale,
    tier: input.tier,
    status: input.status ?? (input.tier === 'PROPOSED' ? 'PROPOSED' : 'ACTIVE'),
    enforcement: input.enforcement,
    scope: input.scope,
    exemplars: input.exemplars,
    provenance: input.provenance,
    signals: {
      confidence: input.signals?.confidence ?? 0.9,
      reinforcement: 0,
      halfLifeDays: 0,
      acceptRate: null,
    },
    version: 1,
    supersedesId: null,
    supersededById: null,
    createdAt: now,
    updatedAt: now,
  };
}

/** Prepend freshly-created decisions to the demo store (which never refetches). */
function insertDemoDecisions(
  queryClient: QueryClient,
  orgId: string | undefined,
  created: Decision[],
) {
  queryClient.setQueryData<InfiniteData<api.DecisionPage>>(demoStoreKey(orgId), (data) => {
    if (!data) return data;
    const [first, ...rest] = data.pages;
    if (!first) return data;
    return { ...data, pages: [{ ...first, decisions: [...created, ...first.decisions] }, ...rest] };
  });
}

/** Refetch live lists + counts, or splice into the demo store. */
function useDecisionSaver(repoId: string, source: 'manual' | 'import') {
  const mode = useDataMode();
  const queryClient = useQueryClient();
  const session = useOptionalAuth()?.session;
  const orgId = session?.orgId;
  const repos = useRepos();
  const repoName = repos.data?.find((r) => r.id === repoId)?.name ?? 'unknown';

  return {
    save: async (inputs: api.CreateDecisionInput[]): Promise<api.BatchCreateResult> => {
      if (mode === 'live') {
        return api.createDecisionsBatch(repoNamesById(repos.data), repoId, inputs, source);
      }
      return { created: inputs.map((i) => demoDecisionFrom(repoId, repoName, i)), skipped: [] };
    },
    settle: (created: Decision[]) => {
      if (mode === 'live') {
        invalidateDecisionViews(queryClient);
        return;
      }
      insertDemoDecisions(queryClient, orgId, created);
      for (const d of created) {
        queryClient.setQueryData<api.DecisionHistoryEvent[]>(qk.decisionHistory('demo', d.id), [
          {
            id: crypto.randomUUID(),
            actor: { githubUserId: 0, login: session?.login ?? 'you' },
            action: source === 'import' ? 'decision.imported' : 'decision.created',
            subjectLabel: d.title,
            data: { status: d.status, tier: d.tier, enforcement: d.enforcement },
            createdAt: d.createdAt,
          },
        ]);
      }
    },
  };
}

/** What a created row's toast says happens next. */
function nextStep(d: Decision): string {
  return d.status === 'ACTIVE'
    ? 'Enforced from the next pull request.'
    : 'Awaiting review in the review queue.';
}

/**
 * Create one decision manually (the "New decision" dialog). The toast waits for
 * the server and offers View (`onView`). A rule the store already states creates
 * nothing and toasts nothing: the dialog says so, with a link to it, and keeps
 * the draft.
 */
export function useCreateDecision(
  repoId: string,
  opts: { onView?: (created: Decision[]) => void } = {},
) {
  const saver = useDecisionSaver(repoId, 'manual');
  const { onView } = opts;
  return useMutation({
    mutationFn: (input: api.CreateDecisionInput) => saver.save([input]),
    onSuccess: ({ created }) => {
      saver.settle(created);
      const d = created[0];
      if (!d) return;
      toast.success(`${pageFor(d.enforcement).Noun} added`, {
        description: `“${d.title}”. ${nextStep(d)}`,
        ...(onView ? { action: { label: 'View', onClick: () => onView(created) } } : {}),
      });
    },
    onError: (error, input) =>
      toast.error(`Could not create ${pageFor(input.enforcement).noun}`, {
        description: error.message,
      }),
  });
}

/** Save the confirmed rows from a doc import in one batch. */
export function useSaveImportedDecisions(
  repoId: string,
  opts: { onView?: (created: Decision[]) => void } = {},
) {
  const saver = useDecisionSaver(repoId, 'import');
  const { onView } = opts;
  return useMutation({
    mutationFn: (inputs: api.CreateDecisionInput[]) => saver.save(inputs),
    onSuccess: ({ created, skipped }) => {
      saver.settle(created);
      const page = sharedPage(created.map((d) => d.enforcement));
      const noun = page ? page.noun : 'decision';
      const added = `${created.length} ${created.length === 1 ? noun : `${noun}s`} added`;
      // Duplicates are dropped server-side, so the count can be lower than what
      // was selected — an unexplained gap reads as data loss.
      const skippedNote =
        skipped.length > 0 ? `${skipped.length} skipped — already in the store.` : undefined;
      const first = created[0];
      if (!first) {
        toast(skippedNote ?? 'Nothing to add');
        return;
      }
      toast.success(added, {
        description: [nextStep(first), skippedNote].filter(Boolean).join(' '),
        ...(onView ? { action: { label: 'View', onClick: () => onView(created) } } : {}),
      });
    },
    onError: (error) => toast.error('Could not save decisions', { description: error.message }),
  });
}

/**
 * Upload a document and extract candidate decisions for review. Live only — demo
 * has no backend to run extraction, so it resolves to an empty list (the dialog
 * shows a connect hint).
 */
export function useImportDecisions() {
  const mode = useDataMode();
  return useMutation({
    mutationFn: ({ repoId, file }: { repoId: string; file: File }) =>
      mode === 'live'
        ? api.importDecisions(repoId, file)
        : Promise.resolve([] as api.ImportedDecision[]),
    onError: (error) => toast.error('Could not read the document', { description: error.message }),
  });
}

/**
 * Every ACTIVE decision and pattern in a repo, for Export — paged through the
 * list API until the last page, so the file is complete however large the repo.
 * Demo reads the curated demo store.
 */
export function useActiveDecisionsLoader(repoId: string): () => Promise<Decision[]> {
  const mode = useDataMode();
  const repos = useRepos();
  const demoStore = useDemoDecisionStore(mode);
  return useCallback(async () => {
    if (mode === 'demo') {
      return (demoStore.data?.pages.flatMap((p) => p.decisions) ?? []).filter(
        (d) => d.repoId === repoId && d.status === 'ACTIVE',
      );
    }
    const names = repoNamesById(repos.data);
    const out: Decision[] = [];
    let cursor: string | undefined;
    do {
      const page = await api.listDecisions(names, {
        repoId,
        statuses: ['ACTIVE'],
        limit: REPO_DECISIONS_PAGE_SIZE,
        cursor,
      });
      out.push(...page.decisions);
      cursor = page.nextCursor;
    } while (cursor);
    return out;
  }, [mode, demoStore.data, repos.data, repoId]);
}
