'use client';

import { Count } from '@/components/count-badge';
import { EmptyState } from '@/components/empty-state';
import { FindingDetail } from '@/components/findings/finding-detail';
import { FindingRow } from '@/components/findings/finding-row';
import { ListSkeleton } from '@/components/layout/dashboard-skeleton';
import { DocumentTitle } from '@/components/layout/document-title';
import { PageHeader, PageShell } from '@/components/layout/page-header';
import { needsFirstIndex } from '@/components/repos/index-repo-dialog';
import { SeverityIcon } from '@/components/severity-icon';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { IconTooltip } from '@/components/ui/tooltip';
import { decisionHref } from '@/lib/decisions';
import { severityMeta } from '@/lib/domain';
import { usePermissions } from '@/lib/permissions';
import { useDecision } from '@/lib/queries/decisions';
import { useFindingActions, useFindingCounts, useFindings } from '@/lib/queries/findings';
import { usePrCounts } from '@/lib/queries/prs';
import { useRepos } from '@/lib/queries/repos';
import type { FindingCategory, FindingSeverity, FindingState } from '@/lib/types';
import { cn } from '@/lib/utils';
import { AnimatePresence } from 'framer-motion';
import { CheckCircle2, CircleSlash, RotateCcw, RotateCw, Search, X } from 'lucide-react';
import Link from 'next/link';
import { useParams, usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';

type Tab = 'open' | 'resolved' | 'dismissed' | 'all';

/** Each tab is a server-side state filter; 'all' clears it. */
const TAB_STATES: Record<Tab, FindingState[] | undefined> = {
  open: ['POSTED'],
  resolved: ['RESOLVED'],
  dismissed: ['DISMISSED'],
  all: undefined,
};

const isTab = (v: string | null): v is Tab =>
  v === 'open' || v === 'resolved' || v === 'dismissed' || v === 'all';

const CATEGORY_OPTIONS: { value: FindingCategory; label: string }[] = [
  { value: 'REGRESSION', label: 'Regression' },
  { value: 'DRIFT', label: 'Drift' },
];

/** Worst first, the way a triage reads them. */
const SEVERITY_OPTIONS: FindingSeverity[] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO'];

/** A comma list from the URL, kept to the known values. */
function listParam<T extends string>(raw: string | null, allowed: readonly T[]): T[] {
  return (raw ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter((v): v is T => (allowed as readonly string[]).includes(v));
}

/** Debounce the search box before it hits the server. */
function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return debounced;
}

export default function FindingsPage() {
  // useSearchParams (deep-link support) needs a Suspense boundary at build.
  return (
    <Suspense fallback={null}>
      <FindingsContent />
    </Suspense>
  );
}

function FindingsContent() {
  const params = useSearchParams();
  const pathname = usePathname();
  const router = useRouter();
  const { repoId } = useParams<{ repoId?: string }>();
  const repo = (useRepos().data ?? []).find((r) => r.id === repoId);
  const { can } = usePermissions();
  const canAct = can('findings.feedback');
  const { setStateMany } = useFindingActions();

  // The tab, filters and search live in the URL, so a refresh or a shared link
  // keeps the view (read once on mount, written back as they change).
  const [tab, setTab] = useState<Tab>(() => {
    const t = params.get('tab');
    return isTab(t) ? t : 'open';
  });
  const [categories, setCategories] = useState<FindingCategory[]>(() =>
    listParam(
      params.get('category'),
      CATEGORY_OPTIONS.map((c) => c.value),
    ),
  );
  const [severities, setSeverities] = useState<FindingSeverity[]>(() =>
    listParam(params.get('severity'), SEVERITY_OPTIONS),
  );
  const [queryInput, setQueryInput] = useState(() => params.get('q') ?? '');
  const query = useDebounced(queryInput.trim(), 250);

  /** Rewrite the query string in place (no history entry, no scroll). */
  const replaceParams = useCallback(
    (edit: (next: URLSearchParams) => void) => {
      const next = new URLSearchParams(window.location.search);
      edit(next);
      const qs = next.toString();
      if (qs === window.location.search.replace(/^\?/, '')) return;
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [pathname, router],
  );

  useEffect(() => {
    replaceParams((next) => {
      const set = (key: string, value: string) => (value ? next.set(key, value) : next.delete(key));
      set('tab', tab === 'open' ? '' : tab);
      set('category', categories.join(','));
      set('severity', severities.join(','));
      set('q', query);
    });
  }, [tab, categories, severities, query, replaceParams]);

  // Deep link from a decision's detail sheet: show only findings citing it.
  const decisionId = params.get('decision') ?? undefined;
  const citedDecision = useDecision(decisionId);

  const { findings, isLoading, isError, error, refetch, hasMore, isLoadingMore, loadMore } =
    useFindings({ states: TAB_STATES[tab], categories, severities, query, decisionId });

  const counts = useFindingCounts({ categories, severities, query, decisionId });
  const prCounts = usePrCounts();
  const tabCounts: Record<Tab, number> = {
    open: counts.POSTED,
    resolved: counts.RESOLVED,
    dismissed: counts.DISMISSED,
    all: counts.POSTED + counts.RESOLVED + counts.DISMISSED,
  };

  const [selected, setSelected] = useState<string | null>(null);
  const hasFilters = categories.length > 0 || severities.length > 0 || query !== '';

  // Deep link: ?finding=<id> opens that finding's detail sheet; opening one from
  // the list puts it there too, and closing the sheet takes it off.
  const deepLink = params.get('finding');
  useEffect(() => {
    if (deepLink) setSelected(deepLink);
  }, [deepLink]);
  const openFinding = (id: string) => {
    setSelected(id);
    replaceParams((next) => next.set('finding', id));
  };
  const closeFinding = () => {
    setSelected(null);
    replaceParams((next) => next.delete('finding'));
  };

  // ── Bulk selection ──────────────────────────────────────────────────────────
  const [picked, setPicked] = useState<Set<string>>(new Set());
  // The last row (un)checked: a shift-click (un)checks the rows between.
  const anchor = useRef<string | null>(null);
  // A selection only ever covers findings in view: what a tab or filter hides drops out.
  useEffect(() => {
    setPicked((prev) => {
      const visible = new Set(findings.map((f) => f.id));
      const next = new Set([...prev].filter((id) => visible.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [findings]);
  const pickedFindings = findings.filter((f) => picked.has(f.id));
  const pick = (id: string, on: boolean, range: boolean) => {
    const from = range && anchor.current ? findings.findIndex((f) => f.id === anchor.current) : -1;
    const to = findings.findIndex((f) => f.id === id);
    const ids =
      from >= 0 && to >= 0
        ? findings.slice(Math.min(from, to), Math.max(from, to) + 1).map((f) => f.id)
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
  const moveTo = (state: FindingState) => {
    const ids = pickedFindings.filter((f) => f.state !== state).map((f) => f.id);
    if (ids.length === 0) return;
    const n = `${ids.length} finding${ids.length === 1 ? '' : 's'}`;
    // Toast once the server has them (a failure rolls back with its own toast).
    setStateMany(ids, state, {
      onSuccess: () =>
        toast.success(
          state === 'RESOLVED'
            ? `Resolved ${n}`
            : state === 'DISMISSED'
              ? `Dismissed ${n}`
              : `Reopened ${n}`,
        ),
    });
    clearPicked();
  };

  // Infinite scroll: fetch the next page as the sentinel nears view.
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

  const toggleCategory = (c: FindingCategory) =>
    setCategories((prev) => (prev.includes(c) ? prev.filter((x) => x !== c) : [...prev, c]));
  const toggleSeverity = (s: FindingSeverity) =>
    setSeverities((prev) => (prev.includes(s) ? prev.filter((x) => x !== s) : [...prev, s]));
  const clearFilters = () => {
    setCategories([]);
    setSeverities([]);
    setQueryInput('');
  };

  const empty = useMemo(() => {
    if (hasFilters) {
      return {
        title: 'No matches in this view',
        body: 'No findings match the current tab and filters.',
      };
    }
    if (tabCounts.all === 0 && repo && needsFirstIndex(repo)) {
      return {
        title: 'No findings yet',
        body: 'Index this repository first: Tently reviews its pull requests after that.',
      };
    }
    if (tabCounts.all === 0 && prCounts.all === 0) {
      return {
        title: 'No pull requests reviewed yet',
        body: 'Findings Tently posts on pull requests show up here.',
      };
    }
    if (tab === 'open') {
      return {
        title: 'No open findings',
        body:
          tabCounts.all === 0
            ? 'Every pull request Tently reviewed came back clean.'
            : 'Everything Tently raised is resolved or dismissed.',
      };
    }
    return {
      title: 'No findings in this view',
      body: 'A clean PR posts nothing — that’s the goal.',
    };
  }, [hasFilters, tabCounts.all, repo, prCounts.all, tab]);

  return (
    <PageShell>
      <DocumentTitle title="Findings · Tently" />
      <PageHeader
        concept="findings"
        title="Findings"
        description="What Tently posted on your PRs, and what your team did with it."
        actions={
          <div className="relative w-full sm:w-48">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-faint" />
            <Input
              value={queryInput}
              onChange={(e) => setQueryInput(e.target.value)}
              placeholder="Search title or body"
              aria-label="Search findings by title or body"
              className="h-8 w-full pl-8 text-[13px]"
            />
          </div>
        }
      />

      {decisionId ? (
        <div className="flex items-center gap-2 rounded-lg border border-border bg-surface-2 px-3 py-2 text-[13px]">
          <span className="min-w-0 truncate text-muted-foreground">
            Findings citing{' '}
            {citedDecision.data ? (
              <Link
                href={decisionHref(citedDecision.data)}
                className="font-medium text-foreground underline-offset-2 hover:underline"
              >
                {citedDecision.data.title}
              </Link>
            ) : (
              <span className="font-medium text-foreground">this decision</span>
            )}
          </span>
          <Link
            href={pathname}
            className="ml-auto inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-surface hover:text-foreground"
          >
            <X className="size-3.5" /> Clear
          </Link>
        </div>
      ) : null}

      <div className="flex flex-wrap items-end justify-between gap-3">
        <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
          <TabsList>
            <TabsTrigger value="open">
              Open <Count value={tabCounts.open} highlight={tabCounts.open > 0} />
            </TabsTrigger>
            <TabsTrigger value="resolved">
              Resolved <Count value={tabCounts.resolved} />
            </TabsTrigger>
            <TabsTrigger value="dismissed">
              Dismissed <Count value={tabCounts.dismissed} />
            </TabsTrigger>
            <TabsTrigger value="all">
              All <Count value={tabCounts.all} />
            </TabsTrigger>
          </TabsList>
        </Tabs>

        <div className="flex flex-wrap items-center gap-3 pb-1">
          <div className="flex items-center gap-1" role="toolbar" aria-label="Filter by severity">
            {SEVERITY_OPTIONS.map((s) => {
              const on = severities.includes(s);
              return (
                <IconTooltip key={s} label={severityMeta[s].label}>
                  <button
                    type="button"
                    aria-pressed={on}
                    aria-label={`${severityMeta[s].label} severity`}
                    onClick={() => toggleSeverity(s)}
                    className={cn(
                      'grid size-7 place-items-center rounded-md transition-colors',
                      on
                        ? 'bg-surface-2 ring-1 ring-border-strong'
                        : 'opacity-60 hover:opacity-100',
                    )}
                  >
                    <SeverityIcon severity={s} />
                  </button>
                </IconTooltip>
              );
            })}
          </div>
          <div className="flex items-center gap-1" role="toolbar" aria-label="Filter by category">
            {CATEGORY_OPTIONS.map((c) => {
              const on = categories.includes(c.value);
              return (
                <button
                  key={c.value}
                  type="button"
                  aria-pressed={on}
                  onClick={() => toggleCategory(c.value)}
                  className={cn(
                    'rounded-md px-2 py-1 text-xs transition-colors',
                    on
                      ? 'bg-surface-2 font-medium text-foreground'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {c.label}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <div className="mt-5">
        {isLoading ? (
          <div className="overflow-hidden rounded-xl border border-border bg-surface">
            <ListSkeleton rows={6} />
          </div>
        ) : isError ? (
          <EmptyState
            title="Couldn’t load findings"
            body={error instanceof Error ? error.message : 'Request failed.'}
            action={
              <Button variant="outline" size="sm" onClick={() => void refetch()}>
                <RotateCw className="size-3.5" /> Try again
              </Button>
            }
          />
        ) : findings.length === 0 ? (
          <EmptyState
            {...empty}
            action={
              hasFilters ? (
                <Button variant="outline" size="sm" onClick={clearFilters}>
                  Clear filters
                </Button>
              ) : undefined
            }
          />
        ) : (
          <div className="overflow-clip rounded-xl border border-border bg-surface">
            {canAct ? (
              <SelectionBar
                shown={findings.length}
                selected={pickedFindings.length}
                open={pickedFindings.filter((f) => f.state === 'POSTED').length}
                settled={pickedFindings.filter((f) => f.state !== 'POSTED').length}
                onSelectAll={(on) => {
                  setPicked(on ? new Set(findings.map((f) => f.id)) : new Set());
                  anchor.current = null;
                }}
                onMove={moveTo}
                onClear={clearPicked}
              />
            ) : null}
            <div className="divide-y divide-border">
              <AnimatePresence mode="popLayout">
                {findings.map((f) => (
                  <FindingRow
                    key={f.id}
                    finding={f}
                    onSelect={openFinding}
                    selection={
                      canAct
                        ? {
                            selected: picked.has(f.id),
                            onChange: (on, range) => pick(f.id, on, range),
                          }
                        : undefined
                    }
                  />
                ))}
              </AnimatePresence>
            </div>
          </div>
        )}

        {/* Infinite-scroll sentinel + loading rows (live pagination only). */}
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

      <FindingDetail findingId={selected} onClose={closeFinding} />
    </PageShell>
  );
}

/**
 * The list's header row, sticky while it scrolls: the select-all box and, with
 * a selection, what can be done to it — resolve or dismiss the open ones,
 * reopen the rest — each counting the findings it applies to.
 */
function SelectionBar({
  shown,
  selected,
  open,
  settled,
  onSelectAll,
  onMove,
  onClear,
}: {
  shown: number;
  selected: number;
  open: number;
  settled: number;
  onSelectAll: (on: boolean) => void;
  onMove: (state: FindingState) => void;
  onClear: () => void;
}) {
  const all = selected > 0 && selected === shown;
  return (
    <div
      className={cn(
        'sticky top-0 z-10 flex min-h-11 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-4 py-2',
        selected > 0 ? 'bg-surface-2' : 'bg-surface',
      )}
    >
      <Checkbox
        checked={all}
        indeterminate={selected > 0 && !all}
        onChange={() => onSelectAll(!all)}
        aria-label={all ? 'Clear the selection' : `Select all ${shown} shown`}
      />
      {selected === 0 ? (
        <span className="text-[12px] text-muted-foreground">
          {shown} finding{shown === 1 ? '' : 's'} · select some to resolve or dismiss them together.
          Shift-click selects a range.
        </span>
      ) : (
        <>
          <span className="text-[13px] font-medium text-foreground">{selected} selected</span>
          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            {open > 0 ? (
              <>
                <Button variant="primary" size="sm" onClick={() => onMove('RESOLVED')}>
                  <CheckCircle2 className="size-3.5" /> Resolve {open}
                </Button>
                <Button variant="outline" size="sm" onClick={() => onMove('DISMISSED')}>
                  <CircleSlash className="size-3.5" /> Dismiss {open}
                </Button>
              </>
            ) : null}
            {settled > 0 ? (
              <Button variant="outline" size="sm" onClick={() => onMove('POSTED')}>
                <RotateCcw className="size-3.5" /> Reopen {settled}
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
