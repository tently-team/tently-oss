import { SeverityBadge } from '@/components/domain-badges';
import type { PrSummary } from '@/lib/types';
import { cn } from '@/lib/utils';
import { AlertTriangle, CheckCircle2, CircleDot, PauseCircle } from 'lucide-react';

/** A PR's headline, from its findings and its last review. */
export type PrStatusKey = 'failed' | 'interrupted' | 'open' | 'clean' | 'clear';

/**
 * Where a PR stands: its last review failed (needs attention: re-run it), was
 * interrupted (retried automatically), it has open findings, it was reviewed
 * and posted nothing (clean), or every finding was dealt with (clear).
 */
export function prStatus(pr: Pick<PrSummary, 'counts' | 'total' | 'lastReview'>): {
  key: PrStatusKey;
  label: string;
} {
  if (pr.lastReview?.status === 'failed') return { key: 'failed', label: 'Review failed' };
  if (pr.counts.POSTED > 0) return { key: 'open', label: `${pr.counts.POSTED} open` };
  if (pr.lastReview?.status === 'interrupted') {
    return { key: 'interrupted', label: 'Review interrupted' };
  }
  if (pr.total === 0) return { key: 'clean', label: 'Reviewed clean' };
  return { key: 'clear', label: 'Clear' };
}

/** The PR's status as a badge: its worst open severity, else what its last review did. */
export function PrStatusBadge({
  pr,
  className,
}: {
  pr: Pick<PrSummary, 'counts' | 'total' | 'lastReview' | 'maxOpenSeverity'>;
  className?: string;
}) {
  const status = prStatus(pr);
  if (status.key === 'open' && pr.maxOpenSeverity) {
    return <SeverityBadge severity={pr.maxOpenSeverity} />;
  }
  const look = {
    failed: { Icon: AlertTriangle, tone: 'text-critical' },
    interrupted: { Icon: PauseCircle, tone: 'text-drift' },
    open: { Icon: CircleDot, tone: 'text-critical' },
    clean: { Icon: CheckCircle2, tone: 'text-success' },
    clear: { Icon: CheckCircle2, tone: 'text-success' },
  }[status.key];
  return (
    <span className={cn('inline-flex items-center gap-1 text-xs', look.tone, className)}>
      <look.Icon aria-hidden className="size-3.5" /> {status.label}
    </span>
  );
}
