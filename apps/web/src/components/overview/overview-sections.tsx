'use client';

import { ConceptIcon } from '@/components/concept-icon';
import { RelativeTime } from '@/components/relative-time';
import { ReindexDialog } from '@/components/repos/reindex-dialog';
import { RepoAvatar } from '@/components/repos/repo-avatar';
import { RepoStatus, canRetryIndex } from '@/components/repos/repo-status';
import { SeverityIcon } from '@/components/severity-icon';
import { Badge } from '@/components/ui/badge';
import { severityMeta } from '@/lib/domain';
import type { IconConcept } from '@/lib/icons';
import { usePermissions } from '@/lib/permissions';
import { useReindexRepo } from '@/lib/queries/repos';
import type { Finding, FindingState, Repo } from '@/lib/types';
import { cn } from '@/lib/utils';
import { ArrowUpRight, RotateCw } from 'lucide-react';
import Link from 'next/link';
import { type ReactNode, useState } from 'react';

/** A headline number that opens the list behind it. */
export function StatTile({
  label,
  value,
  sub,
  icon,
  href,
}: {
  label: string;
  value: ReactNode;
  /** A short line under the number (e.g. the vote split). */
  sub?: string;
  icon: IconConcept;
  href: string;
}) {
  return (
    <Link
      href={href}
      className="group block bg-surface px-5 py-4 transition-colors hover:bg-surface-2/60 focus-visible:relative focus-visible:z-10"
    >
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <ConceptIcon concept={icon} />
        {label}
        <ArrowUpRight className="ml-auto size-3 opacity-0 transition-opacity group-hover:opacity-100" />
      </p>
      <p className="readout mt-1 text-2xl font-semibold tracking-tight text-foreground">{value}</p>
      {sub ? <p className="mt-0.5 truncate text-[11px] text-faint">{sub}</p> : null}
    </Link>
  );
}

export interface WeekNumbers {
  reviews: number | null;
  prsReviewed: number | null;
  findingsRaised: number | null;
  resolved: number | null;
}

/** "Last 7 days": what Tently did for the team this week, and when it last reviewed. */
export function WeekStrip({
  numbers,
  lastReviewAt,
}: {
  numbers: WeekNumbers;
  /** The most recent review (ISO), null when there's none in the last 90 days. */
  lastReviewAt: string | null | undefined;
}) {
  const items: { label: string; value: number | null; icon: IconConcept }[] = [
    { label: 'Reviews run', value: numbers.reviews, icon: 'reviews' },
    { label: 'PRs reviewed', value: numbers.prsReviewed, icon: 'prs' },
    { label: 'Findings raised', value: numbers.findingsRaised, icon: 'findings' },
    { label: 'Resolved', value: numbers.resolved, icon: 'acceptRate' },
  ];
  return (
    <section aria-labelledby="week-title">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 id="week-title" className="flex items-center gap-2 text-sm font-medium text-foreground">
          <ConceptIcon concept="dailySeries" className="size-4 text-muted-foreground" />
          Last 7 days
        </h2>
        <p className="flex items-center gap-3 text-xs text-muted-foreground">
          {lastReviewAt === undefined ? null : lastReviewAt ? (
            <span>
              Last review <RelativeTime iso={lastReviewAt} />
            </span>
          ) : (
            <span>No reviews yet</span>
          )}
          <Link
            href="/usage"
            className="flex items-center gap-0.5 transition-colors hover:text-foreground"
          >
            Usage <ArrowUpRight className="size-3" />
          </Link>
        </p>
      </div>
      <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-border bg-border sm:grid-cols-4">
        {items.map((item) => (
          <div key={item.label} className="bg-surface px-5 py-3">
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <ConceptIcon concept={item.icon} />
              {item.label}
            </p>
            <p className="readout mt-0.5 text-lg font-semibold tracking-tight text-foreground">
              {item.value ?? '—'}
            </p>
          </div>
        ))}
      </div>
    </section>
  );
}

const STATE_BADGE: Record<
  FindingState,
  { label: string; variant: 'drift' | 'success' | 'neutral' }
> = {
  POSTED: { label: 'Open', variant: 'drift' },
  RESOLVED: { label: 'Resolved', variant: 'success' },
  DISMISSED: { label: 'Dismissed', variant: 'neutral' },
};

/** One recent finding: severity in words, where it is, and where it stands. */
export function RecentFindingRow({ finding: f }: { finding: Finding }) {
  const state = STATE_BADGE[f.state];
  const closed = f.state !== 'POSTED';
  return (
    <Link
      href={`/repos/${f.repoId}/findings?finding=${f.id}`}
      className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-surface-2/50"
    >
      <SeverityIcon severity={f.severity} />
      <span className="min-w-0 flex-1">
        <span
          className={cn(
            'block truncate text-sm',
            closed ? 'text-muted-foreground' : 'text-foreground',
          )}
          title={f.title}
        >
          {f.title}
        </span>
        <span className="block truncate text-xs text-faint">
          {severityMeta[f.severity].label} · {f.repo} ·{' '}
          <span className="readout">#{f.prNumber}</span>
        </span>
      </span>
      <Badge variant={state.variant} className="shrink-0">
        {state.label}
      </Badge>
      <RelativeTime iso={f.createdAt} className="hidden shrink-0 text-xs text-faint sm:inline" />
    </Link>
  );
}

/**
 * One repository on the Overview: where it stands (the shared status, so it
 * matches every other surface), when it last indexed, and this week's reviews.
 * A failed or disconnected index gets an inline retry for owners.
 */
export function RepoCard({ repo, prsThisWeek }: { repo: Repo; prsThisWeek: number }) {
  const reindex = useReindexRepo();
  const { can } = usePermissions();
  const pending = reindex.isPending;
  const retryable = canRetryIndex(repo) && can('repos.manage');
  const disconnected = repo.indexState === 'DISCONNECTED';
  const [retryOpen, setRetryOpen] = useState(false);

  const confirmRetry = (prMiningLimit: number) => {
    if (pending) return;
    reindex.mutate({ id: repo.id, prMiningLimit }, { onSuccess: () => setRetryOpen(false) });
  };

  const indexedAt = repo.indexState === 'READY' ? repo.indexUpdatedAt : undefined;

  return (
    <div className="flex items-center gap-3 rounded-lg border border-border bg-surface px-3 py-2.5 transition-colors hover:bg-surface-2/50">
      <Link
        href={`/repos/${repo.id}`}
        className="flex min-w-0 flex-1 items-center gap-2.5"
        title={repo.fullName}
      >
        <RepoAvatar fullName={repo.fullName} size={24} />
        <span className="flex min-w-0 flex-col">
          <span className="truncate text-sm font-medium text-foreground">{repo.name}</span>
          <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
            <RepoStatus repo={repo} className="shrink-0 gap-1.5" />
            {indexedAt ? (
              <span className="truncate">
                · indexed <RelativeTime iso={indexedAt} />
              </span>
            ) : null}
            {prsThisWeek > 0 ? (
              <span className="hidden shrink-0 sm:inline">
                · {prsThisWeek} PR{prsThisWeek === 1 ? '' : 's'} this week
              </span>
            ) : null}
          </span>
        </span>
      </Link>
      {retryable ? (
        <button
          type="button"
          disabled={pending}
          title={
            disconnected ? 'GitHub App disconnected — reconnect on GitHub, then retry' : undefined
          }
          onClick={() => setRetryOpen(true)}
          className={cn(
            'flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] disabled:opacity-50',
            disconnected
              ? 'text-drift hover:bg-drift-soft'
              : 'text-critical hover:bg-critical-soft',
          )}
        >
          <RotateCw className={cn('size-3', pending && 'animate-spin')} /> Retry
        </button>
      ) : null}

      <ReindexDialog
        repo={repo}
        open={retryOpen}
        onOpenChange={setRetryOpen}
        onConfirm={confirmRetry}
        pending={pending}
      />
    </div>
  );
}

export function SectionHeading({
  icon,
  title,
  href,
  linkLabel,
}: {
  icon: IconConcept;
  title: string;
  href?: string;
  linkLabel?: string;
}) {
  return (
    <div className="mb-3 flex items-baseline justify-between gap-3">
      <h2 className="flex items-center gap-2 text-sm font-medium text-foreground">
        <ConceptIcon concept={icon} className="size-4 text-muted-foreground" />
        {title}
      </h2>
      {href ? (
        <Link
          href={href}
          className="flex shrink-0 items-center gap-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
        >
          {linkLabel} <ArrowUpRight className="size-3" />
        </Link>
      ) : null}
    </div>
  );
}
