'use client';

import {
  type InfiniteData,
  type QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { createElement, useEffect } from 'react';
import { toast } from 'sonner';
import * as api from '../api';
import { useOptionalAuth } from '../auth';
import { demoDataFor } from '../demo-data';
import { indexFailedDescription } from '../errors';
import type { Repo, RepoService, ReviewTriggerMode } from '../types';
import { type DataMode, qk } from './keys';
import { useDataMode } from './mode';
import { mapPages } from './pages';

/**
 * Refetch everything derived from a repository's index, or from it existing:
 * the repo list, decisions and their counts (and each repo's
 * active decisions), findings and their counts, PR lists, counts and pages, and
 * usage. Called when an index becomes READY or FAILED, a repo is deleted, or a
 * re-index starts. Live only: a demo refetch would resurrect the seed.
 */
export function invalidateRepoData(
  queryClient: QueryClient,
  mode: DataMode,
  orgId: string | undefined,
): void {
  if (mode !== 'live') return;
  for (const queryKey of [
    qk.repos(mode, orgId),
    qk.decisionLists(mode),
    qk.decisionCountLists(mode),
    qk.repoActiveDecisionLists(mode),
    qk.findingLists(mode),
    qk.findingCountLists(mode),
    qk.prLists(mode),
    qk.prCountLists(mode),
    qk.prDetails(mode),
    qk.usageLists(mode),
    qk.usagePrLists(mode),
  ]) {
    void queryClient.invalidateQueries({ queryKey });
  }
}

/**
 * Repos deleted in this tab. The delete navigates away and then drops the repo
 * from the cache; a page of it still on screen for that moment renders nothing
 * instead of "Repository not found".
 */
const deletedRepoIds = new Set<string>();

export function wasDeleted(repoId: string): boolean {
  return deletedRepoIds.has(repoId);
}

/**
 * The toast's "Manage on GitHub" control, rendered as a real anchor rather than
 * an `{ label, onClick }` action. Sonner dismisses the toast on action-button
 * click, which races with (and cancels) a programmatic `window.open`, so the
 * tab never opened. A native `<a target="_blank">` is a genuine browser
 * navigation — nothing to block or interrupt — styled to match the action button.
 */
function manageOnGithubAction(url: string) {
  return createElement(
    'a',
    {
      href: url,
      target: '_blank',
      rel: 'noopener noreferrer',
      className:
        'ml-auto shrink-0 rounded-md bg-foreground px-3 py-1.5 text-xs font-medium text-background whitespace-nowrap',
    },
    'Manage on GitHub',
  );
}

/**
 * Repos: the root query of the console (everything else scopes to it), its
 * mutations (add / reindex / disconnect), and the real-time index-status
 * bridge that keeps the cache in sync with the server's SSE stream.
 */

/** Canonical repo order shared by every list (switcher, overview, add dialog):
 * alphabetical by `fullName` (owner/name), case-insensitive. Applied as a query
 * `select` so it survives optimistic inserts (which append to the raw cache) and
 * demo seeds, keeping the display order stable and matching the API's own sort. */
function sortReposByFullName(repos: Repo[]): Repo[] {
  return [...repos].sort((a, b) =>
    a.fullName.localeCompare(b.fullName, undefined, { sensitivity: 'base' }),
  );
}

/** The org's connected repos. Demo serves the active workspace's seeded set
 * (Acme vs External Audits) and never refetches. */
export function useRepos() {
  const mode = useDataMode();
  const session = useOptionalAuth()?.session;
  const orgId = session?.orgId;
  return useQuery({
    queryKey: qk.repos(mode, orgId),
    queryFn: mode === 'live' ? api.listRepos : async () => demoDataFor(orgId).repos,
    select: sortReposByFullName,
    staleTime: mode === 'live' ? 30_000 : Number.POSITIVE_INFINITY,
    gcTime: mode === 'live' ? undefined : Number.POSITIVE_INFINITY,
  });
}

/** What turning repos on did, for the toast: how many came on, and why the rest didn't. */
export function activationSummary(
  results: api.RepoActivation[],
  enabled: boolean,
  /** Bulk Index (`useIndexRepos`): said as indexing rather than turning on. */
  opts: { indexing?: boolean } = {},
): {
  title: string;
  description?: string;
  ok: boolean;
} {
  const plural = (n: number) => (n === 1 ? 'repository' : 'repositories');
  const changed = results.filter((r) => r.enabled === enabled && !r.skipped).length;
  if (!enabled) return { title: `Turned off ${changed} ${plural(changed)}`, ok: true };
  const unconnected = results.filter((r) => r.skipped === 'not_connected').length;
  const unindexed = results.filter((r) => r.skipped === 'not_indexed').length;
  const indexing = results.filter((r) => r.indexing).length;
  const notes = [
    indexing > 0 && !opts.indexing ? `${indexing} indexing in the background` : null,
    unconnected > 0 ? `${unconnected} left off: not connected through the GitHub app` : null,
    unindexed > 0
      ? `${unindexed} left off: not indexed yet — index ${unindexed === 1 ? 'it' : 'them'} first`
      : null,
  ].filter((n): n is string => n !== null);
  return {
    title: opts.indexing
      ? `Indexing ${changed} ${plural(changed)}`
      : `Turned on ${changed} ${plural(changed)}`,
    ...(notes.length > 0 ? { description: `${notes.join('. ')}.` } : {}),
    ok: unconnected === 0 && unindexed === 0,
  };
}

/**
 * Turn repos on or off. Optimistic for "off" (always succeeds); "on" waits for
 * the server, which refuses a repo never indexed or no longer connected.
 * Refreshes the list after.
 */
export function useSetReposEnabled() {
  const mode = useDataMode();
  const queryClient = useQueryClient();
  const orgId = useOptionalAuth()?.session?.orgId;
  return useMutation({
    mutationFn: ({ repoIds, enabled }: { repoIds: string[]; enabled: boolean }) =>
      mode === 'live'
        ? api.setReposEnabled(repoIds, enabled)
        : Promise.resolve({
            results: repoIds.map((id) => ({ id, enabled, indexing: false })),
          }),
    onMutate: async ({ repoIds, enabled }) => {
      await queryClient.cancelQueries({ queryKey: qk.repos(mode, orgId) });
      const previous = queryClient.getQueryData<Repo[]>(qk.repos(mode, orgId));
      if (!enabled || mode !== 'live') {
        const ids = new Set(repoIds);
        queryClient.setQueryData<Repo[]>(qk.repos(mode, orgId), (prev) =>
          prev?.map((r) => (ids.has(r.id) ? { ...r, enabled } : r)),
        );
      }
      return { previous };
    },
    onError: (error, _vars, context) => {
      if (context?.previous) queryClient.setQueryData(qk.repos(mode, orgId), context.previous);
      toast.error('Could not change your repositories', { description: error.message });
    },
    onSuccess: ({ results }, { enabled }) => {
      if (results.length === 0) return;
      const summary = activationSummary(results, enabled);
      const show = summary.ok ? toast.success : toast.warning;
      show(summary.title, summary.description ? { description: summary.description } : undefined);
    },
    onSettled: () => {
      if (mode === 'live')
        void queryClient.invalidateQueries({ queryKey: qk.repos('live', orgId) });
    },
  });
}

/**
 * Index never-indexed repos at once with one review mode and PR budget — the
 * Repositories page's bulk Index (`POST /v1/repos/index`). Waits for the
 * server; the toast says what started and what was left off.
 */
export function useIndexRepos() {
  const mode = useDataMode();
  const queryClient = useQueryClient();
  const orgId = useOptionalAuth()?.session?.orgId;
  return useMutation({
    mutationFn: ({
      repoIds,
      ...input
    }: {
      repoIds: string[];
      reviewTriggerMode: ReviewTriggerMode;
      prMiningLimit?: number;
    }) =>
      mode === 'live'
        ? api.indexRepos(repoIds, input)
        : Promise.resolve({
            results: repoIds.map((id) => ({ id, enabled: true, indexing: true })),
          }),
    onError: (error) => {
      toast.error('Could not index the repositories', { description: error.message });
    },
    onSuccess: ({ results }, { reviewTriggerMode, prMiningLimit }) => {
      if (mode === 'demo') {
        const started = new Set(results.filter((r) => r.indexing).map((r) => r.id));
        queryClient.setQueryData<Repo[]>(qk.repos(mode, orgId), (prev) =>
          prev?.map((r) =>
            started.has(r.id)
              ? {
                  ...r,
                  enabled: true,
                  indexState: 'PENDING',
                  reviewTriggerMode,
                  ...(prMiningLimit === undefined ? {} : { prMiningLimit }),
                }
              : r,
          ),
        );
        for (const id of started) simulateDemoIndexing(queryClient, id, orgId);
      }
      if (results.length === 0) return;
      const summary = activationSummary(results, true, { indexing: true });
      const show = summary.ok ? toast.success : toast.warning;
      show(summary.title, {
        description:
          summary.description ?? 'Mining their docs and merged pull requests for decisions.',
      });
    },
    onSettled: () => {
      if (mode === 'live')
        void queryClient.invalidateQueries({ queryKey: qk.repos('live', orgId) });
    },
  });
}

/** `repoId → short name` for the list adapters. Stable-ish; not a query key. */
export function repoNamesById(repos: Repo[] | undefined): Map<string, string> {
  return new Map((repos ?? []).map((r) => [r.id, r.name]));
}

/** Shared empty manifest — a fresh `[]` per render would break downstream memos. */
const NO_SERVICES: RepoService[] = [];

/** A repo's detected services (empty until indexed). Drives Service view + the editor picker. */
export function useRepoServices(repoId: string): RepoService[] {
  const repos = useRepos();
  return repos.data?.find((r) => r.id === repoId)?.services ?? NO_SERVICES;
}

/** A repo's branch names, for the "Specific branches" picker. Only fetched when
 * `enabled` (the custom-mode editor is showing). Demo mode serves a small fixed
 * set so the picker is explorable without a backend. */
export function useRepoBranches(repoId: string, enabled: boolean) {
  const mode = useDataMode();
  return useQuery({
    queryKey: qk.repoBranches(mode, repoId),
    queryFn:
      mode === 'live'
        ? () => api.listRepoBranches(repoId)
        : async () => ['main', 'develop', 'staging', 'release/1.4', 'release/1.5'],
    enabled,
    staleTime: 5 * 60_000,
  });
}

/** Resolve a commit sha to its subject line, for the "last indexed commit" link.
 * Best-effort — null when the App can't reach the commit; the UI then shows the
 * short sha alone. Demo mode returns a plausible message. */
export function useRepoCommit(repoId: string, sha: string | undefined) {
  const mode = useDataMode();
  return useQuery({
    queryKey: qk.repoCommit(mode, repoId, sha ?? ''),
    queryFn:
      mode === 'live'
        ? () => api.getRepoCommit(repoId, sha!)
        : async () => ({ sha: sha!, message: 'feat: seed the demo dataset', htmlUrl: '#' }),
    enabled: Boolean(sha),
    staleTime: 5 * 60_000,
  });
}

// ── Real-time index status ───────────────────────────────────────────────────

/** What an `index-status` frame means for the cached repo list. Pure — the
 * events bridge and its tests share it. */
export interface IndexEventOutcome {
  /** Updated list, or null when the repo isn't in the cache (e.g. it was added
   * from another tab) — the caller should refetch the list instead. */
  next: Repo[] | null;
  /** The repo just finished indexing — decisions/findings lists are stale. */
  becameReady: boolean;
  /** The repo just failed indexing — surface the error. */
  becameFailed: boolean;
}

export function applyIndexEvent(
  repos: Repo[] | undefined,
  event: api.RepoIndexStatusEvent,
): IndexEventOutcome {
  const current = repos?.find((r) => r.id === event.repoId);
  if (!repos || !current) return { next: null, becameReady: false, becameFailed: false };
  const changed = current.indexState !== event.status;
  const next = repos.map((r) =>
    r.id === event.repoId
      ? {
          ...r,
          indexState: event.status,
          lastIndexedSha: event.lastIndexedSha ?? r.lastIndexedSha,
          progress: event.progress,
        }
      : r,
  );
  return {
    next,
    becameReady: changed && event.status === 'READY',
    becameFailed: changed && event.status === 'FAILED',
  };
}

/** How long the poll fallback waits between refetches when SSE is down. */
const SSE_FALLBACK_POLL_MS = 30_000;
/** Consecutive EventSource errors before the poll fallback arms. */
const SSE_FAILURES_BEFORE_POLL = 3;

/**
 * Mount once inside the console (live mode only): subscribes to the server's
 * index-status SSE stream and folds each frame into the repos cache, so status
 * dots advance PENDING → INDEXING → READY/FAILED without a refresh.
 *
 * The invalidation story the rest of the app relies on lives here: when a repo
 * transitions to READY (first index or reindex), its freshly mined decisions,
 * review findings and detected service manifest exist server-side but not in any
 * cache — so the repo list and both list families are invalidated and React Query
 * refetches whatever is on screen. FAILED surfaces the server's error as a toast.
 *
 * EventSource auto-reconnects on drop; only after repeated failures do we arm
 * a slow invalidate-poll as a fallback, torn down on the first healthy frame.
 */
export function RepoEventsBridge() {
  const mode = useDataMode();
  const queryClient = useQueryClient();
  const orgId = useOptionalAuth()?.session?.orgId;

  useEffect(() => {
    if (mode !== 'live') return;
    let failures = 0;
    let fallbackTimer: ReturnType<typeof setInterval> | null = null;
    const stopFallback = () => {
      if (fallbackTimer) {
        clearInterval(fallbackTimer);
        fallbackTimer = null;
      }
    };

    const source = api.openRepoEvents(
      (event) => {
        failures = 0;
        stopFallback();
        const outcome = applyIndexEvent(
          queryClient.getQueryData<Repo[]>(qk.repos('live', orgId)),
          event,
        );
        if (outcome.next === null) {
          // Unknown repo (added elsewhere) — pull the authoritative list.
          void queryClient.invalidateQueries({ queryKey: qk.repos('live', orgId) });
          return;
        }
        queryClient.setQueryData<Repo[]>(qk.repos('live', orgId), outcome.next);
        const repo = outcome.next.find((r) => r.id === event.repoId);
        if (outcome.becameReady) {
          // The frame carries only status/sha/progress, but indexing also writes
          // the service manifest (right before READY) and mines decisions, which
          // move every count. Nothing else ever refreshes `services`, so without
          // this the Decisions page keeps the pre-index empty manifest until a
          // hard refresh.
          invalidateRepoData(queryClient, 'live', orgId);
          toast.success('Indexing complete', {
            description: repo ? `${repo.fullName} is ready.` : undefined,
          });
        } else if (outcome.becameFailed) {
          // The list carries the failure's reason (the frame doesn't); counts
          // may have moved with it.
          invalidateRepoData(queryClient, 'live', orgId);
          toast.error('Indexing failed', {
            description: indexFailedDescription(repo?.fullName),
          });
        }
      },
      () => {
        failures += 1;
        if (failures >= SSE_FAILURES_BEFORE_POLL && !fallbackTimer) {
          fallbackTimer = setInterval(() => {
            void queryClient.invalidateQueries({ queryKey: qk.repos('live', orgId) });
          }, SSE_FALLBACK_POLL_MS);
        }
      },
    );

    return () => {
      source?.close();
      stopFallback();
    };
  }, [mode, queryClient, orgId]);

  return null;
}

// ── Mutations ────────────────────────────────────────────────────────────────

function demoRepoFromGithub(gh: api.GithubRepo, prMiningLimit: number): Repo {
  return {
    id: `demo-${gh.githubRepoId}`,
    name: gh.fullName.split('/')[1] ?? gh.fullName,
    fullName: gh.fullName,
    defaultBranch: gh.defaultBranch,
    indexState: 'NOT_INDEXED',
    enabled: false,
    prMiningLimit,
    reviewBranchMode: 'default_only',
    reviewBranchPatterns: [],
    reviewTriggerMode: 'on_open_and_commit',
    reviewCheckMode: 'advisory',
    reviewDependencyPrs: false,
    services: [],
  };
}

/** What a first index sends: the repo (or the GitHub repo to add first), its review mode and PR budget. */
export interface IndexRepoInput {
  /** The repo, once it is in Tently. */
  repo?: Repo;
  /** The GitHub repo to add first (the add dialog's not-yet-added ones). */
  gh?: api.GithubRepo;
  reviewTriggerMode: ReviewTriggerMode;
  prMiningLimit: number;
  /** Open the repo once its index starts (where its progress shows). */
  open?: boolean;
}

/**
 * A repo's first index: adds it if it isn't in Tently yet (`POST /v1/repos`, off),
 * then indexes it with its review mode (`api.indexRepo`). Navigation, cache and toasts live here, not in the caller's
 * `mutate()` callbacks: the dialog that asked may be gone by the time it lands.
 */
export function useIndexRepo() {
  const mode = useDataMode();
  const queryClient = useQueryClient();
  const router = useRouter();
  const orgId = useOptionalAuth()?.session?.orgId;
  return useMutation({
    mutationFn: async (input: IndexRepoInput): Promise<Repo> => {
      const { gh, reviewTriggerMode, prMiningLimit } = input;
      let repo = input.repo ?? null;
      if (!repo && gh) {
        repo =
          mode === 'live'
            ? await api.addRepo({
                githubRepoId: gh.githubRepoId,
                fullName: gh.fullName,
                defaultBranch: gh.defaultBranch,
                installationId: gh.installationId,
                prMiningLimit,
              })
            : demoRepoFromGithub(gh, prMiningLimit);
      }
      if (!repo) throw new Error('Nothing to index.');
      if (mode === 'live') {
        await api.indexRepo(repo.id, { reviewTriggerMode, prMiningLimit });
      }
      return {
        ...repo,
        enabled: true,
        indexState: 'PENDING',
        progress: null,
        reviewTriggerMode,
        prMiningLimit,
      };
    },
    onSuccess: (repo, input) => {
      queryClient.setQueryData<Repo[]>(qk.repos(mode, orgId), (prev) =>
        !prev
          ? [repo]
          : prev.some((r) => r.id === repo.id)
            ? prev.map((r) => (r.id === repo.id ? repo : r))
            : [...prev, repo],
      );
      const gh = input.gh;
      if (gh) {
        queryClient.setQueryData<api.GithubAccess>(qk.githubRepos(), (prev) =>
          prev
            ? {
                ...prev,
                repos: prev.repos.map((g) =>
                  g.githubRepoId === gh.githubRepoId ? { ...g, alreadyAdded: true } : g,
                ),
              }
            : prev,
        );
      }
      if (mode === 'demo') simulateDemoIndexing(queryClient, repo.id, orgId);
      toast.success(`Indexing ${repo.name}`, {
        description: 'Mining its docs and merged pull requests for decisions.',
      });
      if (input.open) router.push(`/repos/${repo.id}`);
    },
    onError: (error) => {
      toast.error('Could not index the repository', { description: error.message });
    },
    onSettled: (_data, _error, input) => {
      if (mode === 'live') {
        void queryClient.invalidateQueries({ queryKey: qk.repos('live', orgId) });
        if (input.gh) void queryClient.invalidateQueries({ queryKey: qk.githubRepos() });
      }
    },
  });
}

/** Demo-mode indexing theater: PENDING → INDEXING (walking the real phases, so
 * the phase label + bar showcase in the demo) → READY over a few seconds, so the
 * retry/reindex flow is explorable without a backend. */
function simulateDemoIndexing(
  queryClient: ReturnType<typeof useQueryClient>,
  id: string,
  orgId: string | undefined,
) {
  const patch = (state: Repo['indexState'], progress: Repo['progress'] = null) => {
    queryClient.setQueryData<Repo[]>(qk.repos('demo', orgId), (prev) =>
      prev?.map((r) => (r.id === id ? { ...r, indexState: state, progress } : r)),
    );
  };
  // A representative phase walk — mirrors the worker's order, incl. a countable
  // mining phase so the determinate bar is visible.
  const steps: { at: number; progress: Repo['progress'] }[] = [
    { at: 600, progress: { phase: 'resolving', current: null, total: null } },
    { at: 1_200, progress: { phase: 'scanning_docs', current: null, total: null } },
    { at: 1_800, progress: { phase: 'mining_docs', current: 4, total: 12 } },
    { at: 2_400, progress: { phase: 'mining_prs', current: 18, total: 30 } },
    { at: 3_000, progress: { phase: 'deduping', current: null, total: null } },
    { at: 3_400, progress: { phase: 'finalizing', current: null, total: null } },
  ];
  for (const s of steps) setTimeout(() => patch('INDEXING', s.progress), s.at);
  setTimeout(() => patch('READY'), 3_900);
}

/** Re-run indexing. Optimistically flips the dot to PENDING and rolls back if
 * the server rejects it; the SSE bridge takes over from there. */
/** Reindex variables: which repo, and an optional new PR budget to remember
 * (omitted → the server reuses the repo's stored value). */
export interface ReindexInput {
  id: string;
  prMiningLimit?: number;
}

export function useReindexRepo() {
  const mode = useDataMode();
  const queryClient = useQueryClient();
  const orgId = useOptionalAuth()?.session?.orgId;
  return useMutation({
    mutationFn: ({ id, prMiningLimit }: ReindexInput) =>
      mode === 'live' ? api.reindexRepo(id, prMiningLimit) : Promise.resolve(),
    onMutate: async ({ id, prMiningLimit }) => {
      await queryClient.cancelQueries({ queryKey: qk.repos(mode, orgId) });
      const previous = queryClient.getQueryData<Repo[]>(qk.repos(mode, orgId));
      queryClient.setQueryData<Repo[]>(qk.repos(mode, orgId), (prev) =>
        prev?.map((r) =>
          r.id === id
            ? {
                ...r,
                indexState: 'PENDING',
                progress: null,
                // Reflect the new budget optimistically so the dialog pre-fills it.
                prMiningLimit: prMiningLimit ?? r.prMiningLimit,
              }
            : r,
        ),
      );
      return { previous };
    },
    onError: (error, _vars, context) => {
      if (context?.previous) queryClient.setQueryData(qk.repos(mode, orgId), context.previous);
      toast.error('Could not re-index', { description: error.message });
    },
    onSuccess: (_data, { id }) => {
      toast.success('Re-indexing started', {
        description: 'Your decisions stay as they are; new ones are added as it finds them.',
      });
      if (mode === 'demo') simulateDemoIndexing(queryClient, id, orgId);
    },
    onSettled: () => {
      // A failed retry may have marked the repo disconnected; either way the
      // list and counts may have moved.
      invalidateRepoData(queryClient, mode, orgId);
    },
  });
}

/** Variables for a review-settings update: which repo, the branch mode, its
 * `custom` glob patterns, and (optionally) the trigger + check modes and the
 * dependency-PR switch. Each is omitted by the cards that don't own it (leaving it untouched) and set by the one
 * that does; the branch fields carry the repo's current config on a mode-only save. */
export interface UpdateRepoSettingsInput {
  id: string;
  mode: Repo['reviewBranchMode'];
  patterns: string[];
  reviewTriggerMode?: Repo['reviewTriggerMode'];
  reviewCheckMode?: Repo['reviewCheckMode'];
  reviewDependencyPrs?: boolean;
}

/** Which setting a save touched — for the toast copy. Most specific wins. */
function settingLabel(vars: UpdateRepoSettingsInput): string {
  if (vars.reviewDependencyPrs !== undefined) return 'dependency PR reviews';
  if (vars.reviewCheckMode !== undefined) return 'review check';
  if (vars.reviewTriggerMode !== undefined) return 'review trigger';
  return 'review branches';
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Update a repo's PR review settings (branch targeting + trigger events + check
 * mode). Optimistic (the settings form reflects the new config immediately) with
 * rollback if the server rejects it. No reindex — review settings only affect
 * future PR webhooks. */
export function useUpdateRepoSettings() {
  const mode = useDataMode();
  const queryClient = useQueryClient();
  const orgId = useOptionalAuth()?.session?.orgId;
  return useMutation({
    mutationFn: ({
      id,
      mode: branchMode,
      patterns,
      reviewTriggerMode,
      reviewCheckMode,
      reviewDependencyPrs,
    }: UpdateRepoSettingsInput) =>
      mode === 'live'
        ? api.updateRepoSettings(id, {
            mode: branchMode,
            patterns,
            reviewTriggerMode,
            reviewCheckMode,
            reviewDependencyPrs,
          })
        : Promise.resolve({
            reviewBranchMode: branchMode,
            reviewBranchPatterns: patterns,
            reviewTriggerMode: reviewTriggerMode ?? 'on_open_and_commit',
            reviewCheckMode: reviewCheckMode ?? 'advisory',
            reviewDependencyPrs: reviewDependencyPrs ?? false,
          }),
    onMutate: async ({
      id,
      mode: branchMode,
      patterns,
      reviewTriggerMode,
      reviewCheckMode,
      reviewDependencyPrs,
    }) => {
      await queryClient.cancelQueries({ queryKey: qk.repos(mode, orgId) });
      const previous = queryClient.getQueryData<Repo[]>(qk.repos(mode, orgId));
      // Mirror the server: patterns only persist in `custom` mode; each mode is
      // left as-is unless the caller supplied it.
      const nextPatterns = branchMode === 'custom' ? patterns : [];
      queryClient.setQueryData<Repo[]>(qk.repos(mode, orgId), (prev) =>
        prev?.map((r) =>
          r.id === id
            ? {
                ...r,
                reviewBranchMode: branchMode,
                reviewBranchPatterns: nextPatterns,
                reviewTriggerMode: reviewTriggerMode ?? r.reviewTriggerMode,
                reviewCheckMode: reviewCheckMode ?? r.reviewCheckMode,
                reviewDependencyPrs: reviewDependencyPrs ?? r.reviewDependencyPrs,
              }
            : r,
        ),
      );
      return { previous };
    },
    onError: (error, vars, context) => {
      if (context?.previous) queryClient.setQueryData(qk.repos(mode, orgId), context.previous);
      const what = settingLabel(vars);
      toast.error(`Could not update ${what}`, { description: error.message });
    },
    onSuccess: (_data, vars) => {
      toast.success(`${capitalize(settingLabel(vars))} updated`);
    },
    onSettled: () => {
      if (mode === 'live')
        void queryClient.invalidateQueries({ queryKey: qk.repos('live', orgId) });
    },
  });
}

/**
 * Set review settings on every repo at once, or on the given ones (the
 * Repositories page's Settings, for all or the selection; Repository defaults'
 * "Apply to all"). Optimistic, rolled back if the server refuses. No reindex,
 * like the per-repo save.
 */
export function useBulkRepoSettings() {
  const mode = useDataMode();
  const queryClient = useQueryClient();
  const orgId = useOptionalAuth()?.session?.orgId;
  return useMutation({
    mutationFn: ({
      settings,
      repoIds = 'all',
    }: {
      settings: api.BulkRepoSettings;
      /** Every repo (default), or these. */
      repoIds?: 'all' | string[];
    }) =>
      mode === 'live'
        ? api.bulkUpdateRepoSettings(repoIds, settings)
        : Promise.resolve({
            updated:
              repoIds === 'all'
                ? (queryClient.getQueryData<Repo[]>(qk.repos(mode, orgId))?.length ?? 0)
                : repoIds.length,
          }),
    onMutate: async ({ settings, repoIds = 'all' }) => {
      await queryClient.cancelQueries({ queryKey: qk.repos(mode, orgId) });
      const previous = queryClient.getQueryData<Repo[]>(qk.repos(mode, orgId));
      const defined = Object.fromEntries(
        Object.entries(settings).filter(([, v]) => v !== undefined),
      ) as Partial<Repo>;
      const ids = repoIds === 'all' ? null : new Set(repoIds);
      queryClient.setQueryData<Repo[]>(qk.repos(mode, orgId), (prev) =>
        prev?.map((r) => (ids === null || ids.has(r.id) ? { ...r, ...defined } : r)),
      );
      return { previous };
    },
    onError: (error, _settings, context) => {
      if (context?.previous) queryClient.setQueryData(qk.repos(mode, orgId), context.previous);
      toast.error('Could not update your repositories', { description: error.message });
    },
    onSuccess: ({ updated }) => {
      toast.success(`Updated ${updated} ${updated === 1 ? 'repository' : 'repositories'}`);
    },
    onSettled: () => {
      if (mode === 'live')
        void queryClient.invalidateQueries({ queryKey: qk.repos('live', orgId) });
    },
  });
}

/**
 * Delete a repo from Tently and purge everything stored for it. Waits for the
 * server (an owner-only action the server may refuse): only then does it go to
 * the Repositories page and drop the repo from the cache — decisions, findings,
 * PRs and counts are refetched (live) or purged of the repo's rows (demo).
 * Delete only removes Tently's data — the GitHub App stays installed — so the
 * success toast carries a "Manage on GitHub" action (`manageUrl`) to revoke
 * access repo-side.
 */
export function useRemoveRepo() {
  const mode = useDataMode();
  const queryClient = useQueryClient();
  const router = useRouter();
  const orgId = useOptionalAuth()?.session?.orgId;
  return useMutation({
    mutationFn: ({ id }: { id: string; manageUrl?: string | null }) =>
      mode === 'live' ? api.removeRepo(id) : Promise.resolve(),
    onError: (error) => {
      toast.error('Could not delete the repository', { description: error.message });
    },
    onSuccess: (_data, { id, manageUrl }) => {
      deletedRepoIds.add(id);
      router.push('/repos');
      queryClient.setQueryData<Repo[]>(qk.repos(mode, orgId), (prev) =>
        prev?.filter((r) => r.id !== id),
      );
      // The repo's decisions/findings went with it. Live refetches the truth;
      // demo purges the rows in-cache (a refetch would resurrect the seed).
      if (mode === 'live') {
        invalidateRepoData(queryClient, mode, orgId);
      } else {
        queryClient.setQueriesData<InfiniteData<api.DecisionPage>>(
          { queryKey: qk.decisionLists('demo') },
          (data) =>
            mapPages(data, (p) => ({
              ...p,
              decisions: p.decisions.filter((d) => d.repoId !== id),
            })),
        );
        queryClient.setQueriesData<InfiniteData<api.FindingPage>>(
          { queryKey: qk.findingLists('demo') },
          (data) =>
            mapPages(data, (p) => ({
              ...p,
              findings: p.findings.filter((f) => f.repoId !== id),
            })),
        );
      }
      toast.success('Repository deleted', {
        description:
          'Its decisions, findings and index were removed from Tently. The GitHub App is still installed for your other repositories — remove it on GitHub if you want.',
        // Delete is Tently-side only; GitHub access lives on GitHub. Offer the
        // configure page so a user who wants a full uninstall can get there.
        // Rendered as a real anchor (not an onClick action) so the click is a
        // genuine browser navigation Sonner's auto-dismiss can't cancel.
        action: manageUrl ? manageOnGithubAction(manageUrl) : undefined,
      });
    },
  });
}
