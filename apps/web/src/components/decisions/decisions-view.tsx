'use client';

import { Count } from '@/components/count-badge';
import { ApproveAllButton } from '@/components/decisions/approve-all-button';
import { CreateDecisionDialog } from '@/components/decisions/create-decision-dialog';
import { DecisionQueueRow } from '@/components/decisions/decision-card';
import { DecisionDetail } from '@/components/decisions/decision-detail';
import { DecisionTree } from '@/components/decisions/decision-tree';
import { ExportMenu } from '@/components/decisions/export-menu';
import { ImportDecisionsDialog } from '@/components/decisions/import-decisions-dialog';
import { KeyboardShortcuts } from '@/components/decisions/keyboard-shortcuts';
import { CategoryScopeChips } from '@/components/decisions/scope-chips';
import { StatusBadge } from '@/components/domain-badges';
import { EmptyState } from '@/components/empty-state';
import { ListSkeleton } from '@/components/layout/dashboard-skeleton';
import { DocumentTitle } from '@/components/layout/document-title';
import { PageHeader, PageShell } from '@/components/layout/page-header';
import { RelativeTime } from '@/components/relative-time';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { IconTooltip } from '@/components/ui/tooltip';
import { type EnforcementPage, decisionHref, enforcementHref, otherPage } from '@/lib/decisions';
import { restoredStatus, tierMeta } from '@/lib/domain';
import { pct } from '@/lib/format';
import { Can, usePermissions } from '@/lib/permissions';
import {
  type CurationVerb,
  DECISION_CURATION_KEY,
  useCurateDecision,
  useDecision,
  useDecisionCountsQuery,
  useDecisions,
} from '@/lib/queries/decisions';
import { useRepoServices } from '@/lib/queries/repos';
import { isRepoWideScope, serviceKeyForPaths } from '@/lib/services';
import type { Decision, DecisionStatus, DecisionTier, RepoService } from '@/lib/types';
import { cn } from '@/lib/utils';
import { useIsMutating, useQueryClient } from '@tanstack/react-query';
import { AnimatePresence, motion } from 'framer-motion';
import {
  Archive,
  ArchiveRestore,
  ArrowRight,
  Boxes,
  Check,
  FileUp,
  List,
  Loader2,
  Plus,
  RotateCw,
  Search,
  X,
} from 'lucide-react';

import Link from 'next/link';
import { useParams, usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';

/**
 * The shared body of the two decision pages — `/repos/<id>/decisions` and
 * `/repos/<id>/patterns`.
 *
 * They are genuinely separate routes over one store, split on `enforcement`:
 * decisions break something when violated, patterns only cost quality.
 * Everything else — the review queue/active/archive tabs, the service tree,
 * search, curation — is identical, so it lives here once and each route passes
 * its {@link EnforcementPage}. The enforcement and status filters are pushed to
 * the server, so counts describe that page's set exactly; sort and the
 * source/service filters run over the loaded rows (a repo's whole set loads in
 * one page).
 *
 * Splitting the routes splits the review queue too, which is the cost of the
 * split. Two things paper over it: the queue shows a link to the other page's
 * pending count (so clearing one can't hide the other), and re-classifying a
 * decision in the detail sheet toasts a link to where it moved.
 */

type Tab = 'queue' | 'active' | 'archive';
/** `service` groups by the detected manifest; `list` is flat. */
type ViewMode = 'service' | 'list';
const VIEW_MODES: ViewMode[] = ['service', 'list'];

/** Shared across both pages on purpose — tree-vs-list is a personal preference. */
const VIEW_STORAGE_KEY = 'decisions-view';
/** Keyed by page *and* repo: the two pages remember their own tab per repo. */
const TAB_STORAGE_PREFIX = 'decisions-tab';

/** Each tab is a server-side status filter — one query, exact counts. */
const TAB_STATUSES: Record<Tab, DecisionStatus[]> = {
  queue: ['PROPOSED'],
  active: ['ACTIVE'],
  archive: ['REJECTED', 'ARCHIVED', 'SUPERSEDED'],
};

const isTab = (v: string | null): v is Tab => v === 'queue' || v === 'active' || v === 'archive';

/** The tab that holds a status. */
export function tabFor(status: DecisionStatus): Tab {
  if (status === 'PROPOSED') return 'queue';
  if (status === 'ACTIVE') return 'active';
  return 'archive';
}

/** Roll a per-status count map up to the one number a tab shows. */
function bucket(counts: Record<DecisionStatus, number>, tab: Tab): number {
  return TAB_STATUSES[tab].reduce((sum, status) => sum + counts[status], 0);
}

// ── Sort + filter (client-side, over the loaded rows) ─────────────────────────

export type DecisionSort = 'newest' | 'confidence' | 'updated';
const SORTS: { value: DecisionSort; label: string }[] = [
  { value: 'newest', label: 'Newest' },
  { value: 'confidence', label: 'Highest confidence' },
  { value: 'updated', label: 'Recently updated' },
];
const isSort = (v: string | null): v is DecisionSort => SORTS.some((s) => s.value === v);
/** The queue triages newest-first; the other tabs read as "what changed lately". */
const defaultSort = (tab: Tab): DecisionSort => (tab === 'queue' ? 'newest' : 'updated');

/** Service filter values beyond the manifest keys. */
export const WHOLE_REPO = '__repo_wide__';
export const OTHER_PATHS = '__other__';

export interface DecisionRowFilters {
  /** A tier ("source": mined, proposed, written down, added by hand) or 'all'. */
  source: DecisionTier | 'all';
  /** A service key, {@link WHOLE_REPO}, {@link OTHER_PATHS}, or 'all'. */
  service: string;
}

/** Order rows for the list views. Pure — exported for tests. */
export function sortDecisions(rows: Decision[], sort: DecisionSort): Decision[] {
  const by = (a: Decision, b: Decision): number => {
    if (sort === 'confidence') {
      const diff = b.signals.confidence - a.signals.confidence;
      if (diff !== 0) return diff;
    }
    const key = sort === 'updated' ? 'updatedAt' : 'createdAt';
    return b[key].localeCompare(a[key]) || a.id.localeCompare(b.id);
  };
  return [...rows].sort(by);
}

/** Keep the rows a source/service filter allows. Pure — exported for tests. */
export function filterDecisions(
  rows: Decision[],
  filters: DecisionRowFilters,
  services: RepoService[],
): Decision[] {
  return rows.filter((d) => {
    if (filters.source !== 'all' && d.tier !== filters.source) return false;
    if (filters.service === 'all') return true;
    if (isRepoWideScope(d.scope.includePaths)) return filters.service === WHOLE_REPO;
    const key = serviceKeyForPaths(d.scope.includePaths, services);
    return filters.service === OTHER_PATHS ? key === null : key === filters.service;
  });
}

/** The view toggle (service/list), persisted so the choice survives navigation. */
function useViewMode(): [ViewMode, (v: ViewMode) => void] {
  const [view, setView] = useState<ViewMode>('service');
  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(VIEW_STORAGE_KEY);
      if (stored && (VIEW_MODES as string[]).includes(stored)) setView(stored as ViewMode);
    } catch {
      // Storage unavailable — keep the default.
    }
  }, []);
  const set = (v: ViewMode) => {
    setView(v);
    try {
      window.localStorage.setItem(VIEW_STORAGE_KEY, v);
    } catch {
      // Storage unavailable — keep the in-memory choice.
    }
  };
  return [view, set];
}

/** Debounce a fast-changing value (the search box) before it hits the server. */
function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return debounced;
}

/**
 * `useSearchParams` forces the reading subtree to render dynamically, so the page
 * body lives under a Suspense boundary (Next requires one for it at build).
 */
export function DecisionsPage({ page }: { page: EnforcementPage }) {
  return (
    <Suspense
      fallback={
        <PageShell>
          <div className="overflow-hidden rounded-xl border border-border bg-surface">
            <ListSkeleton rows={6} />
          </div>
        </PageShell>
      }
    >
      <DecisionsView page={page} />
    </Suspense>
  );
}

function DecisionsView({ page }: { page: EnforcementPage }) {
  const { repoId } = useParams<{ repoId: string }>();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const other = otherPage(page.enforcement);
  const { can } = usePermissions();

  // Refs so the URL writer keeps a stable identity while always reading the
  // latest URL — no effect churn as search params change.
  const spRef = useRef(searchParams);
  spRef.current = searchParams;
  const pathRef = useRef(pathname);
  pathRef.current = pathname;

  /** Merge a set of query params into the URL. `push` for navigational changes
   *  (tab, opening a decision) so Back works; `replace` for refinements. */
  const setParam = useCallback(
    (updates: Record<string, string | null>, opts?: { push?: boolean }) => {
      const params = new URLSearchParams(spRef.current.toString());
      for (const [key, value] of Object.entries(updates)) {
        if (value == null || value === '') params.delete(key);
        else params.set(key, value);
      }
      const qs = params.toString();
      const url = qs ? `${pathRef.current}?${qs}` : pathRef.current;
      if (opts?.push) router.push(url, { scroll: false });
      else router.replace(url, { scroll: false });
    },
    [router],
  );

  // ── Tab: URL wins, then the per-page/per-repo saved tab, then a smart default ─
  const urlTab = searchParams.get('tab');
  const tabStorageKey = `${TAB_STORAGE_PREFIX}:${page.slug}:${repoId}`;
  // Resolve the saved tab synchronously in the initializer so the correct tab is
  // highlighted on the first render. Reading localStorage here is safe: this
  // subtree only renders on the client (it sits behind a Suspense boundary via
  // useSearchParams), so there's no SSR/hydration mismatch. Doing this in an
  // effect instead would flash 'queue' for a frame before swapping.
  const [tab, setTabState] = useState<Tab>(() => {
    if (isTab(urlTab)) return urlTab;
    try {
      const stored = window.localStorage.getItem(tabStorageKey);
      if (isTab(stored)) return stored;
    } catch {
      // Storage unavailable — fall back to the default.
    }
    return 'queue';
  });

  const setTab = useCallback(
    (t: Tab, opts?: { replace?: boolean }) => {
      setTabState(t);
      try {
        window.localStorage.setItem(tabStorageKey, t);
      } catch {
        // Storage unavailable — keep the in-memory selection, drop persistence.
      }
      setParam({ tab: t }, { push: !opts?.replace });
    },
    [tabStorageKey, setParam],
  );

  // Keep in sync when the URL changes under us (Back/Forward, shared links).
  useEffect(() => {
    if (isTab(urlTab)) setTabState(urlTab);
  }, [urlTab]);

  const [view, setView] = useViewMode();

  // The current repo's detected services drive Service-view grouping. Empty until
  // the repo is indexed — with no manifest there is no service tier to group by,
  // so the page falls back to List and the toggle says why. The saved preference
  // is left untouched, so Service comes back on its own once indexing lands. The
  // review queue is always the flat list: triage wants every proposal in view.
  const repoServices = useRepoServices(repoId);
  const canGroupByService = repoServices.length > 0;
  const effectiveView: ViewMode = canGroupByService && tab !== 'queue' ? view : 'list';

  // Manual-create / doc-import dialogs (member+ only; see the toolbar buttons).
  const [createOpen, setCreateOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  // ── Search lives in the URL, so it's shareable and refresh-proof ─────────────
  const [queryInput, setQueryInput] = useState(() => searchParams.get('q') ?? '');
  const query = useDebounced(queryInput.trim(), 250);
  useEffect(() => {
    if ((spRef.current.get('q') ?? '') !== query) setParam({ q: query || null });
  }, [query, setParam]);

  // ── Sort + source/service filters: refinements, also in the URL ──────────────
  const urlSort = searchParams.get('sort');
  const sort: DecisionSort = isSort(urlSort) ? urlSort : defaultSort(tab);
  const urlSource = searchParams.get('source');
  const source: DecisionRowFilters['source'] =
    urlSource && urlSource in tierMeta ? (urlSource as DecisionTier) : 'all';
  const service = searchParams.get('service') ?? 'all';
  const rowFilters = useMemo<DecisionRowFilters>(() => ({ source, service }), [source, service]);
  const hasRowFilters = source !== 'all' || service !== 'all';

  const enforcements = useMemo(() => [page.enforcement], [page.enforcement]);
  const statuses = TAB_STATUSES[tab];
  const {
    decisions,
    isLoading,
    isFetching,
    isPlaceholderData,
    isError,
    error,
    refetch,
    hasMore,
    isLoadingMore,
    loadMore,
  } = useDecisions({ statuses, enforcements, query });

  const shown = useMemo(
    () => sortDecisions(filterDecisions(decisions, rowFilters, repoServices), sort),
    [decisions, rowFilters, repoServices, sort],
  );

  // Counts describe this page's whole searched set, so a tab badge is exact
  // regardless of how many rows have loaded — and they hold their last value
  // while a new search loads. The second query is the other page's queue — the
  // cross-link that keeps a split queue from hiding work.
  const countsQuery = useDecisionCountsQuery({ enforcements, query });
  const counts = countsQuery.counts;
  const otherCounts = useDecisionCountsQuery({ enforcements: [other.enforcement] }).counts;
  const tabCounts: Record<Tab, number> = {
    queue: bucket(counts, 'queue'),
    active: bucket(counts, 'active'),
    archive: bucket(counts, 'archive'),
  };
  const otherPending = bucket(otherCounts, 'queue');

  // Smart default (first visit only): land on Queue if it has proposals, else
  // Active — so you never open onto an empty queue. Skipped when the URL or a
  // saved tab already decides. Reset per repo.
  const autoDefaulted = useRef(false);
  // On repo (or page) change, resolve the tab from the URL or the saved choice
  // immediately; leave the counts-based smart default to the effect below when
  // neither decides.
  useEffect(() => {
    const urlT = spRef.current.get('tab');
    let stored: string | null = null;
    try {
      stored = window.localStorage.getItem(tabStorageKey);
    } catch {
      // Storage unavailable.
    }
    const resolved = isTab(urlT) ? urlT : isTab(stored) ? stored : null;
    autoDefaulted.current = resolved !== null;
    setTabState(resolved ?? 'queue');
  }, [tabStorageKey]);
  useEffect(() => {
    if (autoDefaulted.current || isTab(urlTab)) return;
    // Wait until counts are known (any decisions exist) before choosing.
    if (tabCounts.queue + tabCounts.active + tabCounts.archive > 0) {
      setTabState(tabCounts.queue > 0 ? 'queue' : 'active');
      autoDefaulted.current = true;
    }
  }, [urlTab, tabCounts.queue, tabCounts.active, tabCounts.archive]);

  // Auto-advance off the review queue once *curation* empties it (the last
  // approve/reject, "Approve all"), so you're not left on an empty state. Never
  // for a search or filter that matches nothing, and only once every write has
  // settled and the counts are settled too — a search can't throw you to Active.
  // A write is noted the moment it starts (the cache event), since a demo write
  // can start and settle within one render and never show in `useIsMutating`.
  const queryClient = useQueryClient();
  const curating = useIsMutating({ mutationKey: DECISION_CURATION_KEY });
  const curated = useRef(false);
  useEffect(
    () =>
      queryClient.getMutationCache().subscribe((event) => {
        const key = event.mutation?.options.mutationKey;
        if (event.type === 'added' && key?.[0] === DECISION_CURATION_KEY[0]) {
          curated.current = true;
        }
      }),
    [queryClient],
  );
  const sawQueue = useRef(false);
  if (tabCounts.queue > 0) sawQueue.current = true;
  useEffect(() => {
    if (tab !== 'queue' || !curated.current || curating > 0) return;
    if (query !== '' || hasRowFilters) return;
    if (countsQuery.isFetching || countsQuery.isPlaceholderData) return;
    if (tabCounts.queue === 0 && sawQueue.current) {
      curated.current = false;
      sawQueue.current = false;
      setTab('active', { replace: true });
    }
  }, [
    tab,
    curating,
    query,
    hasRowFilters,
    countsQuery.isFetching,
    countsQuery.isPlaceholderData,
    tabCounts.queue,
    setTab,
  ]);

  // ── Selected decision lives in the URL (`?d=`), so the detail sheet is
  //    shareable and survives refresh; Back closes it. ─────────────────────────
  const selected = searchParams.get('d');
  const setSelected = useCallback(
    (id: string | null) => setParam({ d: id }, { push: id !== null }),
    [setParam],
  );

  // A link (`?d=`) can name a decision on another tab, or on the other page:
  // once it loads, show it where it lives — once per opened id, so approving it
  // (which moves it to Active) doesn't drag the page along.
  // The repo's whole list is the sheet's own lookup too (shared cache), so this
  // costs no extra request; the direct fetch covers anything beyond it.
  const repoList = useDecisions();
  const inTab = selected !== null && decisions.some((d) => d.id === selected);
  const inRepo = repoList.decisions.find((d) => d.id === selected);
  const linked = useDecision(selected, !inTab && !inRepo && !isLoading && !repoList.isLoading);
  const linkedDecision = inRepo ?? linked.data;
  const placedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!selected || placedFor.current === selected || isLoading) return;
    if (inTab) {
      placedFor.current = selected;
      return;
    }
    const d = linkedDecision;
    if (!d) return;
    placedFor.current = selected;
    if (d.enforcement !== page.enforcement) router.replace(decisionHref(d), { scroll: false });
    else if (tabFor(d.status) !== tab) setTab(tabFor(d.status), { replace: true });
  }, [selected, inTab, isLoading, linkedDecision, page.enforcement, tab, router, setTab]);

  const hasSearch = query !== '';
  const hasFilters = hasSearch || hasRowFilters;

  // ── Multi-select for bulk curation (list views) ──────────────────────────────
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const anchor = useRef<string | null>(null);
  // A selection only ever covers rows in view: a tab, search or filter change
  // drops what it hides.
  useEffect(() => {
    setPicked((prev) => {
      const visible = new Set(shown.map((d) => d.id));
      const next = new Set([...prev].filter((id) => visible.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [shown]);
  const pickedRows = shown.filter((d) => picked.has(d.id));
  const select = (id: string, on: boolean, range: boolean) => {
    const from = range && anchor.current ? shown.findIndex((d) => d.id === anchor.current) : -1;
    const to = shown.findIndex((d) => d.id === id);
    const ids =
      from >= 0 && to >= 0
        ? shown.slice(Math.min(from, to), Math.max(from, to) + 1).map((d) => d.id)
        : [id];
    setPicked((prev) => {
      const next = new Set(prev);
      for (const x of ids) {
        if (on) next.add(x);
        else next.delete(x);
      }
      return next;
    });
    anchor.current = id;
  };
  const clearPicked = () => {
    setPicked(new Set());
    anchor.current = null;
  };
  const curate = useCurateDecision();
  const [bulkBusy, setBulkBusy] = useState(false);
  const runBulk = async (verb: CurationVerb, rows: Decision[]) => {
    if (rows.length === 0) return;
    setBulkBusy(true);
    try {
      await curate.curateMany(verb, rows);
      clearPicked();
    } finally {
      setBulkBusy(false);
    }
  };
  const selectable = effectiveView === 'list' && can('decisions.curate');

  // Prev/next in the detail sheet follows what's on screen: the sorted, filtered
  // list, or the tree's own order.
  const [treeIds, setTreeIds] = useState<string[]>([]);
  const siblings = useMemo(() => {
    if (effectiveView !== 'service') return shown;
    const byId = new Map(shown.map((d) => [d.id, d]));
    return treeIds.flatMap((id) => byId.get(id) ?? []);
  }, [effectiveView, shown, treeIds]);

  // Infinite-scroll safety net (repo decisions load in one page, so usually a
  // no-op): fetch the next page when the sentinel scrolls into view.
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !hasMore) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) loadMore();
      },
      { rootMargin: '240px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasMore, loadMore]);

  // ── Keyboard shortcuts: `/` search · 1/2/3 tabs · `?` the list of them ──────
  // (Esc and ←/→ belong to the open sheet; the page stays put underneath it.)
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const typing =
        !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
      if (typing) {
        if (e.key === 'Escape' && el === searchRef.current) el.blur();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      // A sheet or dialog is open: its own keys apply, not the page's.
      if (selected || createOpen || importOpen || shortcutsOpen) return;
      if (e.key === '/') {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (e.key === '?') setShortcutsOpen(true);
      else if (e.key === '1') setTab('queue');
      else if (e.key === '2') setTab('active');
      else if (e.key === '3') setTab('archive');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selected, createOpen, importOpen, shortcutsOpen, setTab]);

  const clearFilters = () => {
    setQueryInput('');
    setParam({ q: null, source: null, service: null });
  };

  const lower = page.plural.toLowerCase();
  const emptyBody = useMemo(() => {
    if (hasFilters) return `No ${lower} match the current search or filters.`;
    if (tab === 'queue')
      return `Nothing is awaiting review. New ${lower} are proposed as pull requests merge.`;
    if (tab === 'active') return page.activeEmpty;
    return `Rejected, superseded, and archived ${lower} land here. Restore any of them from its page.`;
  }, [hasFilters, tab, lower, page.activeEmpty]);

  const serviceOptions = [
    { value: 'all', label: 'All of the repository' },
    { value: WHOLE_REPO, label: 'Whole repository only' },
    ...repoServices.map((s) => ({ value: s.key, label: s.label })),
    ...(repoServices.length > 0 ? [{ value: OTHER_PATHS, label: 'Other paths' }] : []),
  ];

  return (
    <PageShell>
      <DocumentTitle title={`${page.plural} · Tently`} />
      <PageHeader
        concept={page.slug}
        title={page.plural}
        description={page.description}
        actions={
          <div className="relative w-full sm:w-56">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-faint" />
            <Input
              ref={searchRef}
              value={queryInput}
              onChange={(e) => setQueryInput(e.target.value)}
              placeholder="Search title, rationale, or path"
              aria-label={`Search ${lower}`}
              className="h-8 w-full pl-8 pr-7 text-[13px]"
            />
            {isFetching && isPlaceholderData ? (
              <Loader2
                aria-label="Searching"
                className="absolute right-2 top-1/2 size-3.5 -translate-y-1/2 animate-spin text-faint"
              />
            ) : (
              <kbd className="pointer-events-none absolute right-2 top-1/2 hidden -translate-y-1/2 rounded border border-border bg-surface-2 px-1 font-mono text-[10px] text-faint sm:block">
                /
              </kbd>
            )}
          </div>
        }
      />

      <div className="flex flex-wrap items-end justify-between gap-3">
        <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
          <TabsList>
            <TabsTrigger value="queue" title="Review queue — awaiting review">
              Queue <Count value={tabCounts.queue} highlight={tabCounts.queue > 0} />
            </TabsTrigger>
            <TabsTrigger value="active">
              Active <Count value={tabCounts.active} />
            </TabsTrigger>
            <TabsTrigger value="archive">
              Archive <Count value={tabCounts.archive} />
            </TabsTrigger>
          </TabsList>
        </Tabs>

        <div className="flex flex-wrap items-center gap-2 pb-1">
          <Can I="decisions.curate">
            <Button variant="default" size="sm" onClick={() => setImportOpen(true)}>
              <FileUp className="size-3.5" /> Import from doc
            </Button>
            <Button variant="primary" size="sm" onClick={() => setCreateOpen(true)}>
              <Plus className="size-3.5" /> New {page.noun}
            </Button>
          </Can>
          <ExportMenu repoId={repoId} />
          {tab !== 'queue' ? (
            <ViewSwitcher
              view={effectiveView}
              onChange={setView}
              serviceEnabled={canGroupByService}
            />
          ) : null}
          <KeyboardShortcuts open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
        </div>
      </div>

      <Can I="decisions.curate">
        <CreateDecisionDialog
          repoId={repoId}
          open={createOpen}
          onOpenChange={setCreateOpen}
          defaultEnforcement={page.enforcement}
        />
        <ImportDecisionsDialog repoId={repoId} open={importOpen} onOpenChange={setImportOpen} />
      </Can>

      {/* The split queue's safety net: curation lives on two pages, so say so
          rather than letting a cleared queue imply there is nothing left to do. */}
      {tab === 'queue' && otherPending > 0 ? (
        <Link
          href={`${enforcementHref(repoId, other)}?tab=queue`}
          className="mt-4 flex items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-[13px] text-muted-foreground transition-colors hover:bg-surface-2/50 hover:text-foreground"
        >
          <span>
            <span className="font-medium text-foreground">{otherPending}</span>{' '}
            {otherPending === 1 ? other.noun : other.plural.toLowerCase()} also awaiting review
          </span>
          <ArrowRight className="ml-auto size-3.5 shrink-0" />
        </Link>
      ) : null}

      {/* Refinements: the source/service filters, and sort (the tree keeps
          its own order, by where each rule applies). */}
      {decisions.length > 0 || hasRowFilters ? (
        <div className="mt-4 flex flex-wrap items-center gap-2">
          {effectiveView === 'list' ? (
            <Select
              value={sort}
              onChange={(v) => setParam({ sort: v === defaultSort(tab) ? null : v })}
              options={SORTS}
              prefix="Sort:"
              aria-label="Sort"
              className="h-8 text-[13px]"
            />
          ) : null}
          <Select
            value={source}
            onChange={(v) => setParam({ source: v === 'all' ? null : v })}
            options={[
              { value: 'all', label: 'Any source' },
              ...(Object.keys(tierMeta) as DecisionTier[]).map((t) => ({
                value: t,
                label: tierMeta[t].label,
                description: tierMeta[t].blurb,
              })),
            ]}
            prefix="Source:"
            aria-label="Filter by source"
            className="h-8 text-[13px]"
          />
          {repoServices.length > 0 ? (
            <Select
              value={service}
              onChange={(v) => setParam({ service: v === 'all' ? null : v })}
              options={serviceOptions}
              prefix="Where:"
              aria-label="Filter by service"
              className="h-8 text-[13px]"
            />
          ) : null}
          {hasRowFilters ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setParam({ source: null, service: null })}
            >
              Clear filters
            </Button>
          ) : null}
          {tab === 'queue' ? (
            <div className="ml-auto">
              <ApproveAllButton decisions={shown} />
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="mt-4">
        {isLoading ? (
          <div className="overflow-hidden rounded-xl border border-border bg-surface">
            <ListSkeleton rows={6} />
          </div>
        ) : isError ? (
          <EmptyState
            title={`Couldn’t load ${lower}`}
            body={error instanceof Error ? error.message : 'Request failed.'}
            action={
              <Button variant="outline" size="sm" onClick={() => void refetch()}>
                <RotateCw className="size-3.5" /> Try again
              </Button>
            }
          />
        ) : shown.length === 0 ? (
          <EmptyState
            title={
              hasFilters ? 'No matches' : tab === 'queue' ? 'Review queue clear' : 'Nothing here'
            }
            body={emptyBody}
            action={
              hasFilters ? (
                <Button variant="outline" size="sm" onClick={clearFilters}>
                  Clear search and filters
                </Button>
              ) : undefined
            }
          />
        ) : effectiveView === 'service' ? (
          <DecisionTree
            repoId={repoId}
            decisions={shown}
            services={repoServices}
            forceExpanded={hasSearch}
            onSelect={setSelected}
            onOrderChange={setTreeIds}
          />
        ) : (
          <div className="overflow-hidden rounded-xl border border-border bg-surface">
            {selectable ? (
              <SelectionBar
                tab={tab}
                shown={shown.length}
                total={tabCounts[tab]}
                picked={pickedRows}
                busy={bulkBusy}
                noun={page.noun}
                plural={lower}
                onSelectAll={(on) => {
                  setPicked(on ? new Set(shown.map((d) => d.id)) : new Set());
                  anchor.current = null;
                }}
                onRun={(verb, rows) => void runBulk(verb, rows)}
                onClear={clearPicked}
              />
            ) : null}
            <div className="divide-y divide-border">
              {tab === 'queue' ? (
                <AnimatePresence mode="popLayout" initial={false}>
                  {shown.map((d) => (
                    <DecisionQueueRow
                      key={d.id}
                      decision={d}
                      onReview={setSelected}
                      selected={picked.has(d.id)}
                      onSelect={selectable ? (on, range) => select(d.id, on, range) : undefined}
                    />
                  ))}
                </AnimatePresence>
              ) : (
                shown.map((d) => (
                  <DecisionListRow
                    key={d.id}
                    decision={d}
                    onSelect={setSelected}
                    picked={picked.has(d.id)}
                    onPick={selectable ? (on, range) => select(d.id, on, range) : undefined}
                  />
                ))
              )}
            </div>
          </div>
        )}

        {/* Infinite-scroll sentinel + loading rows (only when a page overflows). */}
        {hasMore ? (
          <div ref={sentinelRef} className="mt-3">
            {isLoadingMore ? (
              <div className="overflow-hidden rounded-xl border border-border bg-surface">
                <ListSkeleton rows={3} />
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      <DecisionDetail
        decisionId={selected}
        siblings={siblings}
        onNavigate={setSelected}
        onClose={() => setSelected(null)}
      />
    </PageShell>
  );
}

/**
 * The list's header row: the select-all box and what's in view; once something
 * is selected, the bulk verbs that apply to this tab, each counting the rows it
 * will touch. Results are summarized in one toast once every write settles.
 */
function SelectionBar({
  tab,
  shown,
  total,
  picked,
  busy,
  noun,
  plural,
  onSelectAll,
  onRun,
  onClear,
}: {
  tab: Tab;
  shown: number;
  total: number;
  picked: Decision[];
  busy: boolean;
  noun: string;
  plural: string;
  onSelectAll: (on: boolean) => void;
  onRun: (verb: CurationVerb, rows: Decision[]) => void;
  onClear: () => void;
}) {
  const count = picked.length;
  const all = count > 0 && count === shown;
  const restorable = picked.filter((d) => restoredStatus(d.status) !== null);
  const words = (n: number) => (n === 1 ? noun : plural);
  return (
    <div
      className={cn(
        'sticky top-0 z-10 flex min-h-11 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-4 py-2',
        count > 0 ? 'bg-surface-2' : 'bg-surface',
      )}
    >
      <Checkbox
        checked={all}
        indeterminate={count > 0 && !all}
        onChange={() => onSelectAll(!all)}
        aria-label={all ? 'Clear the selection' : `Select all ${shown} shown`}
      />
      {count === 0 ? (
        <>
          <span className="text-[12px] text-muted-foreground">
            {shown === total ? `${total} ${words(total)}` : `${shown} of ${total} ${words(total)}`}
            {tab === 'queue' ? ' awaiting review' : ''}
          </span>
          <span className="ml-auto hidden text-[11px] text-faint md:inline">
            Select {plural} to{' '}
            {tab === 'queue' ? 'approve or reject' : tab === 'active' ? 'archive' : 'restore'} them
            together. Shift-click selects a range.
          </span>
        </>
      ) : (
        <>
          <span className="text-[13px] font-medium text-foreground">{count} selected</span>
          {!all ? (
            <button
              type="button"
              onClick={() => onSelectAll(true)}
              className="text-[12px] text-anchor hover:underline"
            >
              Select all {shown}
            </button>
          ) : null}
          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            {busy ? (
              <Loader2 className="size-3.5 animate-spin text-faint" aria-label="Working" />
            ) : null}
            {tab === 'queue' ? (
              <>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={busy}
                  onClick={() => onRun('approve', picked)}
                >
                  <Check className="size-3.5" /> Approve {count}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => onRun('reject', picked)}
                >
                  <X className="size-3.5" /> Reject {count}
                </Button>
              </>
            ) : tab === 'active' ? (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => onRun('archive', picked)}
              >
                <Archive className="size-3.5" /> Archive {count}
              </Button>
            ) : restorable.length > 0 ? (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => onRun('restore', restorable)}
              >
                <ArchiveRestore className="size-3.5" /> Restore {restorable.length}
              </Button>
            ) : null}
            <IconTooltip label="Clear the selection">
              <Button
                variant="ghost"
                size="icon-sm"
                onClick={onClear}
                aria-label="Clear the selection"
              >
                <X className="size-3.5" />
              </Button>
            </IconTooltip>
          </div>
        </>
      )}
    </div>
  );
}

/**
 * Service/List view choice — a real radio group (arrow keys, one tab stop),
 * not a tab list: it changes how the same rows are laid out, it doesn't switch
 * panels. Service (the manifest grouping) is the default.
 */
function ViewSwitcher({
  view,
  onChange,
  serviceEnabled,
}: {
  view: ViewMode;
  onChange: (v: ViewMode) => void;
  /** False until the repo has a detected service manifest. */
  serviceEnabled: boolean;
}) {
  const options: { value: ViewMode; label: string; icon: typeof List }[] = [
    { value: 'service', label: 'Service', icon: Boxes },
    { value: 'list', label: 'List', icon: List },
  ];

  return (
    <fieldset className="flex items-center gap-0.5 rounded-lg border border-border bg-surface p-0.5">
      <legend className="sr-only">View</legend>
      {options.map(({ value, label, icon: Icon }) => {
        const disabled = value === 'service' && !serviceEnabled;
        const control = (
          <label
            key={value}
            className={cn(
              'flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1 text-xs transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-anchor/40',
              view === value
                ? 'bg-surface-2 font-medium text-foreground'
                : 'text-muted-foreground hover:text-foreground',
              disabled && 'cursor-not-allowed text-faint hover:text-faint',
            )}
          >
            <input
              type="radio"
              name="decisions-view"
              value={value}
              checked={view === value}
              disabled={disabled}
              onChange={() => onChange(value)}
              className="sr-only"
            />
            <Icon className="size-3.5" />
            {label}
          </label>
        );
        return disabled ? (
          <IconTooltip key={value} label="Available once this repo has finished indexing">
            <span>{control}</span>
          </IconTooltip>
        ) : (
          control
        );
      })}
    </fieldset>
  );
}

/** One row of the Active/Archive list: what it says, where it applies, its status. */
function DecisionListRow({
  decision: d,
  onSelect,
  picked,
  onPick,
}: {
  decision: Decision;
  onSelect: (id: string) => void;
  picked: boolean;
  onPick?: (on: boolean, range: boolean) => void;
}) {
  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.18 }}
      className="flex items-start gap-3 px-4 py-3.5 transition-colors hover:bg-surface-2/50"
    >
      {onPick ? (
        <Checkbox
          aria-label={`Select “${d.title}”`}
          checked={picked}
          readOnly
          onClick={(e) => onPick(e.currentTarget.checked, e.shiftKey)}
          className="mt-0.5"
        />
      ) : null}
      <button
        type="button"
        onClick={() => onSelect(d.id)}
        className="flex min-w-0 flex-1 items-start gap-4 text-left"
      >
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-foreground" title={d.title}>
            {d.title}
          </p>
          <CategoryScopeChips scope={d.scope} limit={3} showRepoWide className="mt-1.5" />
          <p className="mt-1.5 text-xs text-faint">
            <span className="readout">{pct(d.signals.confidence)}</span> confidence · updated{' '}
            <RelativeTime iso={d.updatedAt} />
          </p>
        </div>
        {/* Visible on phones too — on the Archive tab the status is the point. */}
        <div className="flex shrink-0 items-center gap-3">
          <StatusBadge status={d.status} />
        </div>
      </button>
    </motion.div>
  );
}
