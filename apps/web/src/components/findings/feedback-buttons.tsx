'use client';

import { IconTooltip } from '@/components/ui/tooltip';
import { usePermissions } from '@/lib/permissions';

import { useFindingActions } from '@/lib/queries/findings';
import type { Finding } from '@/lib/types';
import { cn } from '@/lib/utils';
import { ThumbsDown, ThumbsUp } from 'lucide-react';
import { toast } from 'sonner';

/**
 * 👍/👎 on a finding. Feeds per-org confidence calibration — a thumbs-down
 * suppresses repeats. Toggling off takes the vote back (the server records it).
 * Curators only (viewers are read-only); the server enforces regardless. Each
 * button is labelled with the finding's title, since a list shows many.
 */
export function FeedbackButtons({ finding }: { finding: Finding }) {
  const { setFeedback } = useFindingActions();
  const { can } = usePermissions();
  if (!can('findings.feedback')) return null;

  const vote = (signal: 'THUMBS_UP' | 'THUMBS_DOWN') => {
    const next = finding.feedback === signal ? null : signal;
    setFeedback(finding.id, next);
    if (next === 'THUMBS_UP') toast.success('Marked helpful');
    else if (next === 'THUMBS_DOWN') toast('Marked noisy — repeats will be suppressed');
    else toast('Vote removed');
  };

  return (
    <div className="flex items-center">
      <IconTooltip label="Mark helpful">
        <button
          type="button"
          aria-label={`Mark “${finding.title}” helpful`}
          aria-pressed={finding.feedback === 'THUMBS_UP'}
          onClick={() => vote('THUMBS_UP')}
          className={cn(
            'grid size-10 place-items-center rounded-md transition-colors sm:size-7',
            finding.feedback === 'THUMBS_UP'
              ? 'text-success'
              : 'text-faint hover:bg-surface-2 hover:text-foreground',
          )}
        >
          <ThumbsUp className="size-3.5" />
        </button>
      </IconTooltip>
      <IconTooltip label="Mark noisy — suppress repeats">
        <button
          type="button"
          aria-label={`Mark “${finding.title}” noisy`}
          aria-pressed={finding.feedback === 'THUMBS_DOWN'}
          onClick={() => vote('THUMBS_DOWN')}
          className={cn(
            'grid size-10 place-items-center rounded-md transition-colors sm:size-7',
            finding.feedback === 'THUMBS_DOWN'
              ? 'text-critical'
              : 'text-faint hover:bg-surface-2 hover:text-foreground',
          )}
        >
          <ThumbsDown className="size-3.5" />
        </button>
      </IconTooltip>
    </div>
  );
}
