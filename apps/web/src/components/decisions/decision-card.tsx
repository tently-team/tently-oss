'use client';

import { CategoryScopeChips } from '@/components/decisions/scope-chips';
import { EnforcementBadge } from '@/components/domain-badges';
import { RelativeTime } from '@/components/relative-time';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { IconTooltip } from '@/components/ui/tooltip';
import { tierMeta } from '@/lib/domain';
import { pct } from '@/lib/format';
import { Can } from '@/lib/permissions';
import { useCurateDecision } from '@/lib/queries/decisions';
import type { Decision } from '@/lib/types';
import { motion } from 'framer-motion';
import { Check, X } from 'lucide-react';

/**
 * One proposal in the review queue. The row is the unit: click to review,
 * approve/reject inline, or tick it for a bulk action. It carries what a
 * reviewer triages on — what it costs to violate, where it applies, how sure
 * extraction was, and where it came from. Lives inside a divide-y list
 * container.
 *
 * Approve and reject patch the queue optimistically, so the row leaves at once
 * (a double-click can't send twice); the toast waits for the server, and a
 * rejection offers Undo.
 */
export function DecisionQueueRow({
  decision,
  showEnforcement = true,
  onReview,
  selected,
  onSelect,
}: {
  decision: Decision;
  /** The enforcement badge — what approving this one will cost a pull request. */
  showEnforcement?: boolean;
  onReview: (id: string) => void;
  /** Present (with `onSelect`) where the list supports bulk actions. */
  selected?: boolean;
  /** `range`: shift-clicked — (un)check the rows from the last one clicked. */
  onSelect?: (selected: boolean, range: boolean) => void;
}) {
  const curate = useCurateDecision();
  const source = decision.provenance[0];
  const stat = decision.provenance.find((p) => p.statistic)?.statistic;

  return (
    <motion.div
      layout
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.18 }}
      className="group flex flex-col gap-2.5 px-4 py-3.5 transition-colors hover:bg-surface-2/50 sm:flex-row sm:items-center sm:gap-4"
    >
      <div className="flex min-w-0 flex-1 items-start gap-3">
        {onSelect ? (
          <Can I="decisions.curate">
            {/* A click (or Space) carries shiftKey; a change event doesn't. */}
            <Checkbox
              aria-label={`Select “${decision.title}”`}
              checked={selected ?? false}
              readOnly
              onClick={(e) => onSelect(e.currentTarget.checked, e.shiftKey)}
              className="mt-0.5"
            />
          </Can>
        ) : null}
        <button
          type="button"
          onClick={() => onReview(decision.id)}
          className="min-w-0 flex-1 text-left"
        >
          <p className="flex items-center gap-2 text-sm font-medium text-foreground">
            {showEnforcement ? <EnforcementBadge enforcement={decision.enforcement} /> : null}
            <span className="truncate" title={decision.title}>
              {decision.title}
            </span>
          </p>
          {decision.rationale ? (
            <p className="mt-0.5 truncate text-[13px] text-muted-foreground">
              {decision.rationale}
            </p>
          ) : null}
          <CategoryScopeChips scope={decision.scope} limit={3} showRepoWide className="mt-1.5" />
          <p className="mt-1.5 flex flex-wrap items-center gap-x-1.5 text-xs text-faint">
            <span title="How sure extraction was that this is a real, durable rule">
              <span className="readout text-muted-foreground">
                {pct(decision.signals.confidence)}
              </span>{' '}
              confidence
            </span>
            <span aria-hidden>·</span>
            <span>{source?.label ?? tierMeta[decision.tier]?.label ?? 'Unknown source'}</span>
            {stat ? (
              <>
                <span aria-hidden>·</span>
                <span>
                  <span className="readout">
                    {stat.conforming}/{stat.total}
                  </span>{' '}
                  conforming
                </span>
              </>
            ) : null}
            <span aria-hidden>·</span>
            <RelativeTime iso={decision.createdAt} />
          </p>
        </button>
      </div>

      <Can I="decisions.curate">
        <div className="flex shrink-0 items-center gap-1 self-end sm:self-auto">
          <Button size="sm" variant="primary" onClick={() => curate.approve(decision)}>
            <Check className="size-3.5" /> Approve
          </Button>
          <IconTooltip label="Reject proposal">
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={`Reject “${decision.title}”`}
              onClick={() => curate.reject(decision)}
              className="text-faint hover:text-critical"
            >
              <X className="size-4" />
            </Button>
          </IconTooltip>
        </div>
      </Can>
    </motion.div>
  );
}
