'use client';

import { Count } from '@/components/count-badge';
import { EmptyState } from '@/components/empty-state';
import { ListSkeleton } from '@/components/layout/dashboard-skeleton';
import { DocumentTitle } from '@/components/layout/document-title';
import { PageHeader, PageShell } from '@/components/layout/page-header';
import { PrRow } from '@/components/prs/pr-row';
import { needsFirstIndex } from '@/components/repos/index-repo-dialog';
import { repoStatus } from '@/components/repos/repo-status';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { usePrCounts, usePrs } from '@/lib/queries/prs';
import { useRepos } from '@/lib/queries/repos';
import type { FindingCategory, PrAttention, Repo } from '@/lib/types';
import { cn } from '@/lib/utils';
import { AnimatePresence } from 'framer-motion';
import { RotateCw, Search } from 'lucide-react';
import { useParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';

type Tab = 'open' | 'clear' | 'all';

/** Each tab is a server-side derived-status filter. */
const TAB_ATTENTION: Record<Tab, PrAttention> = {
  open: 'open',
  clear: 'clear',
  all: 'all',
};

const CATEGORY_OPTIONS: { value: FindingCategory; label: string }[] = [
  { value: 'REGRESSION', label: 'Regression' },
  { value: 'DRIFT', label: 'Drift' },
];

/** Debounce the search box before it hits the server. */
function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return debounced;
}

/** No PR in this repo yet: why, by where its index and review mode stand. */
function noPrsCopy(repo: Repo | undefined): { title: string; body: string } {
  if (!repo) {
    return {
      title: 'No pull requests yet',
      body: 'Tently hasn’t reviewed a PR in this scope yet.',
    };
  }
  const status = repoStatus(repo);
  if (status.key === 'indexing' || status.key === 'pending') {
    return {
      title: 'No pull requests reviewed yet',
      body: 'Indexing… Tently reviews pull requests against what it learns once it finishes.',
    };
  }
  if (needsFirstIndex(repo)) {
    return {
      title: 'No pull requests reviewed yet',
      body: 'Index this repository first — Tently reviews its pull requests after that.',
    };
  }
  return {
    title: 'No pull requests reviewed yet',
    body:
      repo.reviewTriggerMode === 'manual'
        ? 'Comment @tently review on a pull request to review it. Clean reviews show here too.'
        : 'Tently reviews pull requests as they open — clean ones and failed reviews show here too.',
  };
}

export default function PrsPage() {
  const { repoId } = useParams<{ repoId?: string }>();
  const repo = (useRepos().data ?? []).find((r) => r.id === repoId);
  const [tab, setTab] = useState<Tab>('open');
  const [categories, setCategories] = useState<FindingCategory[]>([]);
  const [queryInput, setQueryInput] = useState('');
  const query = useDebounced(queryInput.trim(), 250);

  const { prs, isLoading, isError, error, refetch, hasMore, isLoadingMore, loadMore } = usePrs({
    attention: TAB_ATTENTION[tab],
    categories,
    query,
  });

  const counts = usePrCounts({ categories, query });
  const tabCounts: Record<Tab, number> = {
    open: counts.open,
    clear: counts.clear,
    all: counts.all,
  };

  const hasFilters = categories.length > 0 || query !== '';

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

  return (
    <PageShell>
      <DocumentTitle title="Pull requests · Tently" />
      <PageHeader
        concept="prs"
        title="Pull requests"
        description="Every PR Tently reviewed — clean, with findings, or failed — and where it stands."
        actions={
          <div className="relative w-full sm:w-48">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-faint" />
            <Input
              value={queryInput}
              onChange={(e) => setQueryInput(e.target.value)}
              placeholder="Search PR or author"
              aria-label="Search pull requests by title or author"
              className="h-8 w-full pl-8 text-[13px]"
            />
          </div>
        }
      />

      <div className="flex flex-wrap items-end justify-between gap-3">
        <Tabs value={tab} onValueChange={(v) => setTab(v as Tab)}>
          <TabsList>
            <TabsTrigger value="open" title="Open findings, or a review that failed">
              Needs attention <Count value={tabCounts.open} highlight={tabCounts.open > 0} />
            </TabsTrigger>
            <TabsTrigger value="clear" title="Reviewed clean, or every finding dealt with">
              Clear <Count value={tabCounts.clear} />
            </TabsTrigger>
            <TabsTrigger value="all">
              All <Count value={tabCounts.all} />
            </TabsTrigger>
          </TabsList>
        </Tabs>

        <div
          className="flex items-center gap-1 pb-1"
          role="toolbar"
          aria-label="Filter by category"
        >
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

      <div className="mt-5">
        {isLoading ? (
          <div className="overflow-hidden rounded-xl border border-border bg-surface">
            <ListSkeleton rows={6} />
          </div>
        ) : isError ? (
          <EmptyState
            title="Couldn’t load pull requests"
            body={error instanceof Error ? error.message : 'Request failed.'}
            action={
              <Button variant="outline" size="sm" onClick={() => void refetch()}>
                <RotateCw className="size-3.5" /> Try again
              </Button>
            }
          />
        ) : prs.length === 0 ? (
          <EmptyState
            {...(hasFilters
              ? {
                  title: 'No matches in this view',
                  body: 'No PRs match the current tab and filters.',
                }
              : counts.all === 0
                ? noPrsCopy(repo)
                : tab === 'open'
                  ? {
                      title: 'Nothing needs attention',
                      body: 'Every reviewed PR is clear: no open findings, no failed reviews.',
                    }
                  : {
                      title: 'Nothing clear yet',
                      body: 'Every reviewed PR still has open findings or a failed review.',
                    })}
            action={
              hasFilters ? (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setCategories([]);
                    setQueryInput('');
                  }}
                >
                  Clear filters
                </Button>
              ) : undefined
            }
          />
        ) : (
          <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface">
            <AnimatePresence mode="popLayout">
              {prs.map((pr) => (
                <PrRow key={`${pr.repoId}:${pr.prNumber}`} pr={pr} />
              ))}
            </AnimatePresence>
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
    </PageShell>
  );
}
