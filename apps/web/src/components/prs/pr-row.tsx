'use client';

import { PrStatusBadge, prStatus } from '@/components/prs/pr-status';
import { RelativeTime } from '@/components/relative-time';
import { shortSha } from '@/components/repos/repo-status';
import type { PrSummary } from '@/lib/types';
import { cn } from '@/lib/utils';
import { motion } from 'framer-motion';
import { CheckCircle2, CircleDot, CircleSlash } from 'lucide-react';
import Link from 'next/link';

/** Compact tally chip: an icon + count, dimmed when zero, read out in words. */
function CountChip({
  icon: Icon,
  value,
  tone,
  label,
}: {
  icon: typeof CheckCircle2;
  value: number;
  tone: string;
  label: string;
}) {
  return (
    <span
      className={cn('inline-flex items-center gap-1 text-xs', value > 0 ? tone : 'text-faint/60')}
      title={`${value} ${label}`}
    >
      <Icon aria-hidden className="size-3.5" />
      <span aria-hidden className="readout">
        {value}
      </span>
      <span className="sr-only">
        {value} {label}
      </span>
    </span>
  );
}

/** "3 findings", or what the last review did when it posted none. */
function findingsLine(pr: PrSummary): string {
  const status = prStatus(pr);
  if (status.key === 'failed' || status.key === 'interrupted' || status.key === 'clean') {
    return status.label;
  }
  return `${pr.total} finding${pr.total === 1 ? '' : 's'}`;
}

export function PrRow({ pr }: { pr: PrSummary }) {
  const title = pr.prTitle ?? `#${pr.prNumber}`;
  const sha = pr.lastReview?.headSha ?? pr.headSha;

  return (
    <motion.div
      layout
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.18 }}
      className={cn('transition-colors hover:bg-surface-2/50', !pr.needsAttention && 'opacity-70')}
    >
      <Link
        href={`/repos/${pr.repoId}/prs/${pr.prNumber}`}
        className="flex items-center gap-4 px-4 py-3.5"
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="readout shrink-0 text-xs text-faint">#{pr.prNumber}</span>
            <p className="truncate text-sm font-medium text-foreground" title={title}>
              {title}
            </p>
          </div>
          <p className="mt-1 truncate text-xs text-faint">
            {pr.author ? <>{pr.author} · </> : null}
            {findingsLine(pr)}
            {sha ? (
              <>
                {' · '}
                <span className="readout" title={sha}>
                  {shortSha(sha)}
                </span>
              </>
            ) : null}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-3">
          {pr.total > 0 ? (
            <span className="hidden items-center gap-2.5 sm:flex">
              <span className="sr-only">Findings:</span>
              <CountChip
                icon={CircleDot}
                value={pr.counts.POSTED}
                tone="text-critical"
                label="open"
              />
              <CountChip
                icon={CheckCircle2}
                value={pr.counts.RESOLVED}
                tone="text-success"
                label="resolved"
              />
              <CountChip
                icon={CircleSlash}
                value={pr.counts.DISMISSED}
                tone="text-muted-foreground"
                label="dismissed"
              />
            </span>
          ) : null}
          <PrStatusBadge pr={pr} />
          <RelativeTime
            iso={pr.latestActivityAt}
            className="hidden w-14 text-right text-xs text-faint md:inline"
          />
        </div>
      </Link>
    </motion.div>
  );
}
