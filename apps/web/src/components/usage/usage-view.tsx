'use client';

import { EmptyState } from '@/components/empty-state';
import { ListSkeleton } from '@/components/layout/dashboard-skeleton';
import { PageHeader } from '@/components/layout/page-header';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { CostChart, IssuesChart, ReviewsChart } from '@/components/usage/usage-charts';
import { PrUsageTable, RepoUsageTable } from '@/components/usage/usage-tables';
import { ICONS } from '@/lib/icons';
import { useUsage, useUsagePrs } from '@/lib/queries/usage';
import {
  type SpendMetric,
  USAGE_WINDOWS,
  type UsageSummary,
  type UsageWindowDays,
  costPerReview,
  formatDuration,
  formatUsd,
  periodDelta,
  reviewsPerPr,
} from '@/lib/usage';
import { cn } from '@/lib/utils';
import { motion } from 'framer-motion';
import type { LucideIcon } from 'lucide-react';
import { useState } from 'react';

const fade = (delay: number) => ({
  initial: { opacity: 0, y: 4 },
  animate: { opacity: 1, y: 0 },
  transition: { duration: 0.3, delay, ease: [0.16, 1, 0.3, 1] as const },
});

/** Whole numbers the same way everywhere on the page: `1,234`. */
const count = (n: number) => n.toLocaleString('en-US');

/**
 * Review usage — for the whole workspace (`/usage`) or one repository
 * (`/repos/[repoId]/usage`, `repoId` set): for the chosen 7/30/90-day window
 * what the reviews found, how fast, and what they cost to run — an estimate at
 * list prices (shown only while the server exposes cost,
 * `USAGE_COST_VISIBILITY`). Every number comes from `GET /v1/usage` (one
 * round trip) plus the paginated `GET /v1/usage/prs`.
 */
export function UsageView({
  repoId,
  description,
}: {
  repoId?: string;
  description: string;
}) {
  const [days, setDays] = useState<UsageWindowDays>(30);
  const usage = useUsage(days, repoId);
  const summary = usage.data;

  return (
    <>
      <motion.div {...fade(0)}>
        <PageHeader
          concept="usage"
          title="Usage"
          description={description}
          actions={
            <Tabs value={String(days)} onValueChange={(v) => setDays(Number(v) as UsageWindowDays)}>
              <TabsList aria-label="Time window">
                {USAGE_WINDOWS.map((d) => (
                  <TabsTrigger key={d} value={String(d)}>
                    {d} days
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          }
        />
      </motion.div>

      {usage.isError ? (
        <EmptyState
          title="Couldn’t load usage"
          body="The usage service didn’t respond. Try again in a moment."
          action={
            <Button size="sm" onClick={() => usage.refetch()}>
              Retry
            </Button>
          }
        />
      ) : !summary ? (
        <UsageSkeleton />
      ) : (
        <UsageBody summary={summary} days={days} repoId={repoId} stale={usage.isPlaceholderData} />
      )}
    </>
  );
}

function UsageBody({
  summary,
  days,
  repoId,
  stale,
}: {
  summary: UsageSummary;
  days: UsageWindowDays;
  repoId?: string;
  stale: boolean;
}) {
  const { current, previous, costVisible } = summary;
  const nothingYet = current.reviews === 0 && current.failedReviews === 0;
  const perPr = reviewsPerPr(current);

  const stats = [
    {
      label: 'Reviews',
      icon: ICONS.reviews,
      value: count(current.reviews),
      sub: deltaLabel(periodDelta(current.reviews, previous.reviews), days),
    },
    {
      label: `PRs reviewed, last ${days} days`,
      icon: ICONS.prs,
      value: count(current.prsReviewed),
      sub: perPr === null ? '—' : `${perPr} review${perPr === 1 ? '' : 's'} per PR`,
    },
    {
      label: 'Findings',
      icon: ICONS.findings,
      value: count(current.issues),
      sub: `${count(current.highSeverityIssues)} high or critical`,
    },
    {
      label: 'Time to review',
      icon: ICONS.timeToReview,
      value: formatDuration(current.medianTimeToReviewMs),
      sub: `median · p90 ${formatDuration(current.p90TimeToReviewMs)}`,
    },
    ...(costVisible
      ? [
          {
            label: 'Est. cost per PR',
            icon: ICONS.cost,
            value: formatUsd(current.medianCostPerPrUsd),
            sub: 'median · estimated',
          },
        ]
      : []),
  ];

  return (
    <div className={cn('transition-opacity', stale && 'opacity-60')}>
      <motion.div
        {...fade(0.05)}
        className={cn(
          'grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-border bg-border',
          stats.length === 5 ? 'lg:grid-cols-5' : 'sm:grid-cols-4',
        )}
      >
        {stats.map((s, i) => (
          <div
            key={s.label}
            className={cn(
              'bg-surface px-5 py-4',
              // An odd tile out spans the row on the 2-column layout.
              stats.length === 5 && i === 4 && 'col-span-2 lg:col-span-1',
            )}
          >
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <s.icon className="size-3.5 shrink-0 text-faint" />
              {s.label}
            </p>
            <p className="readout mt-1 text-2xl font-semibold tracking-tight text-foreground">
              {s.value}
            </p>
            <p className="mt-0.5 truncate text-xs text-muted-foreground">{s.sub}</p>
          </div>
        ))}
      </motion.div>

      {nothingYet ? (
        <motion.div {...fade(0.1)} className="mt-9">
          <EmptyState
            icon={<ICONS.usage className="size-7" />}
            title={`No reviews in the last ${days} days`}
            body={
              repoId
                ? 'Usage appears here once Tently reviews a pull request in this repository.'
                : 'Usage appears here once Tently reviews a pull request in a connected repository.'
            }
          />
        </motion.div>
      ) : (
        <>
          <motion.section {...fade(0.1)} className="mt-9 grid gap-6 lg:grid-cols-2">
            <ChartPanel title="Reviews per day" icon={ICONS.dailySeries}>
              <ReviewsChart daily={summary.daily} />
            </ChartPanel>
            <ChartPanel title="Findings per day" icon={ICONS.findings}>
              <IssuesChart daily={summary.daily} />
            </ChartPanel>
          </motion.section>

          {costVisible ? (
            <motion.section {...fade(0.12)} className="mt-6">
              <CostPanel summary={summary} />
            </motion.section>
          ) : null}

          {!repoId && summary.byRepo.length > 0 ? (
            <motion.section {...fade(0.14)} className="mt-9">
              <SectionHeading icon={ICONS.repos}>By repository</SectionHeading>
              <RepoUsageTable rows={summary.byRepo} costVisible={costVisible} />
            </motion.section>
          ) : null}

          <motion.section {...fade(0.16)} className="mt-9">
            <SectionHeading icon={ICONS.prs}>Pull requests</SectionHeading>
            <PrSection days={days} repoId={repoId} costVisible={costVisible} />
          </motion.section>
        </>
      )}
    </div>
  );
}

/**
 * What completed reviews cost to run, as one all-in number (model calls,
 * review sandbox, decision ranking) — the day's total or per review. An
 * estimate at list prices. Failed attempts never count. Rendered only when the
 * server exposes cost.
 */
function CostPanel({ summary }: { summary: UsageSummary }) {
  const [metric, setMetric] = useState<SpendMetric>('total');
  const { current } = summary;
  return (
    <ChartPanel
      title="Estimated review cost"
      icon={ICONS.spend}
      aside={
        <Tabs value={metric} onValueChange={(v) => setMetric(v as SpendMetric)}>
          <TabsList aria-label="Cost view" className="gap-4">
            <TabsTrigger value="total" className="pb-1 text-xs">
              Total
            </TabsTrigger>
            <TabsTrigger value="perReview" className="pb-1 text-xs">
              Per review
            </TabsTrigger>
          </TabsList>
        </Tabs>
      }
      note="What completed reviews cost to run (models, sandbox, ranking), estimated at list prices."
    >
      <p className="readout -mt-1 mb-3 px-1 text-xs text-muted-foreground">
        {metric === 'total'
          ? `${formatUsd(current.totalCostUsd)} total · ${formatUsd(current.medianCostPerPrUsd)} median per PR`
          : `${formatUsd(costPerReview(current))} per review · ${count(current.reviews)} reviews`}
      </p>
      <CostChart daily={summary.daily} metric={metric} />
    </ChartPanel>
  );
}

function PrSection({
  days,
  repoId,
  costVisible,
}: {
  days: UsageWindowDays;
  repoId?: string;
  costVisible: boolean;
}) {
  const prs = useUsagePrs(days, repoId);
  if (prs.isPending) {
    return (
      <div className="overflow-hidden rounded-xl border border-border bg-surface">
        <ListSkeleton rows={4} />
      </div>
    );
  }
  const rows = prs.data?.pages.flatMap((p) => p.items) ?? [];
  if (rows.length === 0) {
    return <EmptyState title="No pull requests reviewed in this window" className="py-8" />;
  }
  return (
    <>
      <PrUsageTable rows={rows} costVisible={costVisible} />
      {prs.hasNextPage ? (
        <div className="mt-3 flex justify-center">
          <Button
            size="sm"
            variant="ghost"
            disabled={prs.isFetchingNextPage}
            onClick={() => prs.fetchNextPage()}
          >
            {prs.isFetchingNextPage ? 'Loading…' : 'Load more'}
          </Button>
        </div>
      ) : null}
    </>
  );
}

/** A section title with its leading icon. */
function SectionHeading({ icon: Icon, children }: { icon: LucideIcon; children: React.ReactNode }) {
  return (
    <h2 className="mb-3 flex items-center gap-2 text-sm font-medium text-foreground">
      <Icon className="size-4 text-muted-foreground" />
      {children}
    </h2>
  );
}

function ChartPanel({
  title,
  icon: Icon,
  aside,
  note,
  children,
}: {
  title: string;
  icon: LucideIcon;
  aside?: React.ReactNode;
  note?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-xl border border-border bg-surface px-4 pb-3 pt-4">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-1">
        <h2 className="flex items-center gap-2 text-sm font-medium text-foreground">
          <Icon className="size-4 text-muted-foreground" />
          {title}
        </h2>
        {aside}
      </div>
      {children}
      {note ? <p className="mt-1 px-1 text-[11px] text-faint">{note}</p> : null}
    </div>
  );
}

function UsageSkeleton() {
  return (
    <div>
      <Skeleton className="h-[100px] w-full rounded-xl" />
      <div className="mt-9 grid gap-6 lg:grid-cols-2">
        <Skeleton className="h-[270px] w-full rounded-xl" />
        <Skeleton className="h-[270px] w-full rounded-xl" />
      </div>
    </div>
  );
}

function deltaLabel(delta: number | null, days: number): string {
  if (delta === null) return `vs previous ${days} days`;
  if (delta === 0) return `same as previous ${days} days`;
  return `${delta > 0 ? '+' : '−'}${count(Math.abs(delta))} vs previous ${days} days`;
}
