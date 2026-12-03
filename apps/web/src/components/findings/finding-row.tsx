'use client';

import { FeedbackButtons } from '@/components/findings/feedback-buttons';
import { RelativeTime } from '@/components/relative-time';
import { SeverityIcon } from '@/components/severity-icon';
import { Checkbox } from '@/components/ui/checkbox';
import { categoryMeta, severityMeta } from '@/lib/domain';
import type { Finding } from '@/lib/types';
import { cn } from '@/lib/utils';
import { motion } from 'framer-motion';

/** What became of a finding, in words (open ones say nothing). */
export function findingStateLabel(state: Finding['state']): string | null {
  return state === 'RESOLVED' ? 'Resolved' : state === 'DISMISSED' ? 'Dismissed' : null;
}

export function FindingRow({
  finding,
  onSelect,
  selection,
}: {
  finding: Finding;
  onSelect: (id: string) => void;
  /** Bulk selection (the Findings list): a checkbox; `range` = shift-click. */
  selection?: { selected: boolean; onChange: (selected: boolean, range: boolean) => void };
}) {
  const severity = severityMeta[finding.severity];
  const stateLabel = findingStateLabel(finding.state);

  return (
    <motion.div
      layout
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.18 }}
      className={cn(
        'flex items-center gap-4 px-4 py-3.5 transition-colors hover:bg-surface-2/50',
        stateLabel && 'opacity-60',
        selection?.selected && 'bg-surface-2/60',
      )}
    >
      {selection ? (
        // A click (or Space) carries shiftKey; a change event doesn't.
        <Checkbox
          aria-label={`Select “${finding.title}”`}
          checked={selection.selected}
          readOnly
          onClick={(e) => selection.onChange(e.currentTarget.checked, e.shiftKey)}
        />
      ) : null}
      <button
        type="button"
        onClick={() => onSelect(finding.id)}
        className="min-w-0 flex-1 text-left"
      >
        <div className="flex items-center gap-2">
          <SeverityIcon severity={finding.severity} />
          <p className="truncate text-sm font-medium text-foreground" title={finding.title}>
            {finding.title}
          </p>
        </div>
        <p className="mt-1 truncate pl-[22px] text-xs text-faint">
          {severity.label} · {categoryMeta[finding.category].label} ·{' '}
          <span className="readout">#{finding.prNumber}</span> ·{' '}
          <span className="readout">{finding.location.path}</span>
          {stateLabel ? <> · {stateLabel}</> : null}
        </p>
      </button>

      <div className="flex shrink-0 items-center gap-3">
        <RelativeTime iso={finding.createdAt} className="hidden text-xs text-faint sm:inline" />
        <FeedbackButtons finding={finding} />
      </div>
    </motion.div>
  );
}
