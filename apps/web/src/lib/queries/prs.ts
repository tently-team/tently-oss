'use client';

import { severityMeta } from '@/lib/domain';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import * as api from '../api';
import { useScope } from '../scope';
import type {
  Finding,
  FindingCategory,
  FindingSeverity,
  PrAttention,
  PrDiff,
  PrLastReview,
  PrSummary,
} from '../types';
import { useDemoFindings } from './findings';
import { type FilterKey, type RepoScope, qk } from './keys';
import { useDataMode } from './mode';
import { repoNamesById, useRepos } from './repos';

/** How many PRs to pull per page (first load + each "load more"). */
const PRS_PAGE_SIZE = 50;

const ZERO_ATTENTION_COUNTS = { open: 0, clear: 0, all: 0 };

/** The filters a PR list/count can carry (repo scope is separate). */
export interface PrFilterOptions {
  attention?: PrAttention;
  categories?: FindingCategory[];
  query?: string;
}

/** A stable, sorted cache-key signature so equal filters share a cache entry. */
function prFilterKey(opts: PrFilterOptions): FilterKey {
  const key: FilterKey = {};
  if (opts.attention && opts.attention !== 'all') key.attention = opts.attention;
  if (opts.categories?.length) key.categories = [...opts.categories].sort();
  const q = opts.query?.trim().toLowerCase();
  if (q) key.query = q;
  return key;
}

/** How long a failed last review keeps a PR in "Needs attention" (core's `FAILED_REVIEW_ATTENTION_DAYS`). */
const FAILED_REVIEW_ATTENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** The derived headline status (mirrors core's `prNeedsAttention`). */
export function prNeedsAttention(
  open: number,
  lastReview: PrLastReview | null | undefined,
  now: Date = new Date(),
): boolean {
  if (open > 0) return true;
  if (lastReview?.status !== 'failed') return false;
  return now.getTime() - new Date(lastReview.finishedAt).getTime() < FAILED_REVIEW_ATTENTION_MS;
}

// ── Demo derivation ──────────────────────────────────────────────────────────
// The demo has no backend, so PR summaries are derived the way the server
// aggregates them (see `prRowsSql` / `summarizePr` in @repo/db): the demo
// findings grouped by (repoId, prNumber), full-joined to each PR's last review
// — a seeded run, or (for a PR with findings) a completed review of its latest
// commit. A PR needs attention while it has open findings or its last review
// failed.

/** A demo review run: the last review of a PR that has no findings to show for it. */
export interface DemoReviewRun {
  repoId: string;
  prNumber: number;
  prTitle: string;
  author: string;
  lastReview: PrLastReview;
}

/** PRs reviewed clean or whose review failed — the ones a findings-only view lost. */
export const DEMO_REVIEW_RUNS: DemoReviewRun[] = [
  {
    repoId: 'repo_webplat',
    prNumber: 216,
    prTitle: 'Bump the shared tsconfig to ES2023',
    author: 'alice',
    lastReview: {
      status: 'completed',
      headSha: 'f41c9e7a2b',
      finishedAt: '2026-07-12T07:40:00.000Z',
      findingsCount: 0,
    },
  },
  {
    repoId: 'repo_webplat',
    prNumber: 215,
    prTitle: 'Move session storage to the edge cache',
    author: 'bob',
    lastReview: {
      status: 'failed',
      headSha: '0be55d3c1f',
      // Recent, so the demo shows a failed review that still needs attention.
      finishedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      findingsCount: null,
    },
  },
  {
    repoId: 'ea_payments',
    prNumber: 433,
    prTitle: 'Pin the card-vault SDK',
    author: 'contractor-27',
    lastReview: {
      status: 'completed',
      headSha: '6ad0f12b9c',
      finishedAt: '2026-07-11T18:20:00.000Z',
      findingsCount: 0,
    },
  },
];

/** Does a finding pass the pre-group filters (repo scope, category)? */
function prFindingMatches(
  f: Finding,
  opts: PrFilterOptions,
  activeRepoId: string | 'all',
): boolean {
  if (activeRepoId !== 'all' && f.repoId !== activeRepoId) return false;
  if (opts.categories?.length && !opts.categories.includes(f.category)) return false;
  return true;
}

/** The PR-altitude text match (title / author), on the merged row. */
function prTextMatches(pr: Pick<PrSummary, 'prTitle' | 'author'>, query: string | undefined) {
  const q = query?.trim().toLowerCase();
  if (!q) return true;
  return (
    (pr.prTitle ?? '').toLowerCase().includes(q) || (pr.author ?? '').toLowerCase().includes(q)
  );
}

function worseSeverity(a: FindingSeverity | null, b: FindingSeverity): FindingSeverity {
  if (a === null) return b;
  return severityMeta[b].rank > severityMeta[a].rank ? b : a;
}

/** One PR's summary from its findings and (when seeded) its last review run. */
function summarize(
  repoId: string,
  prNumber: number,
  fs: Finding[],
  run: DemoReviewRun | undefined,
): PrSummary {
  const counts = { POSTED: 0, RESOLVED: 0, DISMISSED: 0 };
  let maxOpenSeverity: FindingSeverity | null = null;
  let latest: Finding | undefined = fs[0];
  for (const f of fs) {
    counts[f.state] += 1;
    if (f.state === 'POSTED') maxOpenSeverity = worseSeverity(maxOpenSeverity, f.severity);
    if (latest && f.createdAt > latest.createdAt) latest = f;
  }
  const lastReview: PrLastReview | null =
    run?.lastReview ??
    (latest
      ? {
          status: 'completed',
          headSha: latest.commitSha,
          finishedAt: latest.createdAt,
          findingsCount: fs.length,
        }
      : null);
  const activity = [latest?.createdAt, lastReview?.finishedAt]
    .filter((x): x is string => Boolean(x))
    .sort()
    .at(-1);
  return {
    repoId,
    repo: latest?.repo ?? '',
    prNumber,
    prTitle: run?.prTitle ?? fs.find((f) => f.prTitle)?.prTitle ?? null,
    author: run?.author ?? fs.find((f) => f.author)?.author ?? null,
    headSha: lastReview?.headSha ?? latest?.commitSha ?? '',
    counts,
    total: fs.length,
    maxOpenSeverity,
    needsAttention: prNeedsAttention(counts.POSTED, lastReview),
    latestActivityAt: activity ?? '',
    lastReview,
  };
}

/** Group findings (and the seeded review runs) into PR summaries, newest activity first. */
export function derivePrs(
  findings: Finding[],
  opts: PrFilterOptions,
  activeRepoId: string | 'all',
  runs: readonly DemoReviewRun[] = [],
): PrSummary[] {
  const groups = new Map<string, Finding[]>();
  for (const f of findings) {
    if (!prFindingMatches(f, opts, activeRepoId)) continue;
    const key = `${f.repoId}:${f.prNumber}`;
    const arr = groups.get(key) ?? [];
    arr.push(f);
    groups.set(key, arr);
  }
  const runByPr = new Map(runs.map((r) => [`${r.repoId}:${r.prNumber}`, r]));
  // A category filter keeps only PRs with a finding in it (no run-only PRs).
  const keys = new Set([
    ...groups.keys(),
    ...(opts.categories?.length
      ? []
      : runs
          .filter((r) => activeRepoId === 'all' || r.repoId === activeRepoId)
          .map((r) => `${r.repoId}:${r.prNumber}`)),
  ]);

  let summaries = [...keys].map((key) => {
    const fs = groups.get(key) ?? [];
    const run = runByPr.get(key);
    const repoId = fs[0]?.repoId ?? run?.repoId ?? '';
    const prNumber = fs[0]?.prNumber ?? run?.prNumber ?? 0;
    return summarize(repoId, prNumber, fs, run);
  });
  summaries = summaries.filter((p) => prTextMatches(p, opts.query));

  if (opts.attention === 'open') summaries = summaries.filter((p) => p.needsAttention);
  else if (opts.attention === 'clear') summaries = summaries.filter((p) => !p.needsAttention);

  return summaries.sort(
    (a, b) =>
      new Date(b.latestActivityAt).getTime() - new Date(a.latestActivityAt).getTime() ||
      b.prNumber - a.prNumber,
  );
}

/** The demo workspace's findings and review runs, with display repo names filled in. */
function useDemoPrSources() {
  const findings = useDemoFindings();
  const repos = useRepos().data;
  return useMemo(() => {
    const names = repoNamesById(repos);
    const runs = DEMO_REVIEW_RUNS.filter((r) => names.has(r.repoId));
    return { findings, runs, names };
  }, [findings, repos]);
}

/** Fill the display repo name the demo derivation can't know for run-only PRs. */
function withRepoName(pr: PrSummary, names: Map<string, string>): PrSummary {
  return pr.repo ? pr : { ...pr, repo: names.get(pr.repoId) ?? 'unknown' };
}

// ── Hooks ──────────────────────────────────────────────────────────────────

/**
 * The PR list for the active repo scope + filters, as an infinite query. Same
 * live/demo seam as `useFindings`: live pushes filters to the server so
 * pagination is exact; demo derives PRs from the demo findings and review runs.
 */
export function usePrs(opts: PrFilterOptions = {}) {
  const mode = useDataMode();
  const { activeRepoId } = useScope();
  const scope: RepoScope = activeRepoId;
  const repos = useRepos();
  const repoNames = repos.data;
  const filterKey = prFilterKey(opts);
  const demo = useDemoPrSources();

  const liveQuery = useInfiniteQuery({
    queryKey: qk.prs('live', scope, filterKey),
    queryFn: async ({ pageParam }): Promise<api.PrPage> =>
      api.listPrs(repoNamesById(repoNames), {
        limit: PRS_PAGE_SIZE,
        cursor: pageParam,
        repoId: scope === 'all' ? undefined : scope,
        attention: opts.attention,
        categories: opts.categories,
        query: opts.query,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor,
    enabled: mode === 'live' && repos.isSuccess,
    staleTime: 30_000,
  });

  const demoPrs = useMemo(
    () =>
      mode === 'demo'
        ? derivePrs(demo.findings, opts, activeRepoId, demo.runs).map((p) =>
            withRepoName(p, demo.names),
          )
        : [],
    [mode, demo, opts, activeRepoId],
  );

  const prs = useMemo(
    () => (mode === 'demo' ? demoPrs : (liveQuery.data?.pages.flatMap((p) => p.prs) ?? [])),
    [mode, demoPrs, liveQuery.data],
  );

  return {
    prs,
    isLoading: mode === 'live' && liveQuery.isPending,
    isError: liveQuery.isError,
    error: liveQuery.error,
    refetch: liveQuery.refetch,
    hasMore: mode === 'live' && (liveQuery.hasNextPage ?? false),
    loadMore: () => {
      if (mode === 'live' && !liveQuery.isFetchingNextPage) void liveQuery.fetchNextPage();
    },
    isLoadingMore: liveQuery.isFetchingNextPage,
  };
}

/**
 * PR counts by derived status for the current scope + category/text filters —
 * the source of truth for the tab badges, over the whole filtered set.
 */
export function usePrCounts(opts: Omit<PrFilterOptions, 'attention'> = {}): {
  open: number;
  clear: number;
  all: number;
} {
  const mode = useDataMode();
  const { activeRepoId } = useScope();
  const scope: RepoScope = activeRepoId;
  const repos = useRepos();
  const filterKey = prFilterKey(opts);
  const demo = useDemoPrSources();

  const live = useQuery({
    queryKey: qk.prCounts('live', scope, filterKey),
    queryFn: () =>
      api.getPrCounts({
        repoId: scope === 'all' ? undefined : scope,
        categories: opts.categories,
        query: opts.query,
      }),
    enabled: mode === 'live' && repos.isSuccess,
    staleTime: 30_000,
  });

  return useMemo(() => {
    if (mode === 'demo') {
      const all = derivePrs(demo.findings, opts, activeRepoId, demo.runs);
      const open = all.filter((p) => p.needsAttention).length;
      return { all: all.length, open, clear: all.length - open };
    }
    return live.data ?? ZERO_ATTENTION_COUNTS;
  }, [mode, live.data, activeRepoId, opts, demo]);
}

/** One PR (summary + all its findings) — the detail view. */
export function usePr(repoId: string, prNumber: number) {
  const mode = useDataMode();
  const repos = useRepos();
  const repoNames = repos.data;
  const demoSources = useDemoPrSources();

  const live = useQuery({
    queryKey: qk.pr('live', repoId, prNumber),
    queryFn: () => api.getPr(repoId, prNumber, repoNamesById(repoNames)),
    enabled: mode === 'live' && repos.isSuccess,
    staleTime: 30_000,
  });

  const demo = useMemo(() => {
    if (mode !== 'demo') return null;
    const findings = demoSources.findings.filter(
      (f) => f.repoId === repoId && f.prNumber === prNumber,
    );
    const runs = demoSources.runs.filter((r) => r.repoId === repoId && r.prNumber === prNumber);
    const [summary] = derivePrs(findings, {}, repoId, runs);
    return summary ? { summary: withRepoName(summary, demoSources.names), findings } : null;
  }, [mode, repoId, prNumber, demoSources]);

  return {
    data: mode === 'demo' ? demo : (live.data ?? null),
    isLoading: mode === 'live' && live.isPending,
    isError: mode === 'live' && live.isError,
    error: live.error,
  };
}

/**
 * Synthesize a small unified diff from a PR's findings, so demo mode shows a
 * plausible file-by-file view (there's no GitHub behind the demo). One hunk per
 * distinct finding file, with the changed line placed at the finding's line so
 * the inline anchoring lands.
 */
function synthDiff(findings: Finding[]): PrDiff {
  const byPath = new Map<string, Finding[]>();
  for (const f of findings) {
    const arr = byPath.get(f.location.path) ?? [];
    arr.push(f);
    byPath.set(f.location.path, arr);
  }
  const files = [...byPath.entries()].map(([path, fs]) => {
    const line = fs[0]?.location.line ?? 3;
    const start = Math.max(1, line - 2);
    const patch = [
      `@@ -${start},4 +${start},5 @@`,
      ' // …',
      ' function nearby() {',
      '-  const previous = legacyPath();',
      '+  const updated = newPath(); // flagged by Tently',
      '   return updated;',
    ].join('\n');
    return {
      path,
      status: 'modified',
      additions: 1,
      deletions: 1,
      patch,
      previousPath: null,
    };
  });
  return { files, truncated: false, maxFiles: 300 };
}

/** A PR's changed files + hunks, fetched live from GitHub (demo synthesizes one). */
export function usePrDiff(repoId: string, prNumber: number) {
  const mode = useDataMode();

  const live = useQuery({
    queryKey: qk.prDiff('live', repoId, prNumber),
    queryFn: () => api.getPrDiff(repoId, prNumber),
    enabled: mode === 'live',
    // Diffs are fetched live and never persisted; keep them briefly to avoid a
    // refetch on every tab focus, but don't hold source in memory for long.
    staleTime: 60_000,
    retry: 1,
  });

  const demoFindings = useDemoFindings();
  const demo = useMemo(() => {
    if (mode !== 'demo') return null;
    const findings = demoFindings.filter((f) => f.repoId === repoId && f.prNumber === prNumber);
    return synthDiff(findings);
  }, [mode, repoId, prNumber, demoFindings]);

  return {
    data: mode === 'demo' ? demo : (live.data ?? null),
    isLoading: mode === 'live' && live.isPending,
    isError: mode === 'live' && live.isError,
    error: live.error,
  };
}
