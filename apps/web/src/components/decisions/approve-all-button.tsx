'use client';

import { EnforcementBadge } from '@/components/domain-badges';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { DECISIONS_PAGE, PATTERNS_PAGE } from '@/lib/decisions';
import { Can } from '@/lib/permissions';
import { useCurateDecision } from '@/lib/queries/decisions';
import type { Decision } from '@/lib/types';
import { CheckCheck, Loader2 } from 'lucide-react';
import { useState } from 'react';

/** "3 decisions" / "1 pattern". */
function count(n: number, page: typeof DECISIONS_PAGE): string {
  return `${n} ${n === 1 ? page.noun : page.plural.toLowerCase()}`;
}

/**
 * The confirm dialog's summary of exactly what will be approved: how many of
 * each kind, and how many of those can fail a pull request once active.
 * Pure — exported for tests.
 */
export function approveAllSummary(proposals: Pick<Decision, 'enforcement'>[]): {
  title: string;
  enforced: string | null;
} {
  const blocking = proposals.filter((d) => d.enforcement === 'BLOCKING').length;
  const advisory = proposals.length - blocking;
  const parts = [
    blocking > 0 ? count(blocking, DECISIONS_PAGE) : null,
    advisory > 0 ? count(advisory, PATTERNS_PAGE) : null,
  ].filter(Boolean);
  return {
    title: parts.join(' and '),
    enforced:
      blocking > 0
        ? `${blocking === 1 ? 'The decision' : `The ${blocking} decisions`} can fail a pull request as soon as ${blocking === 1 ? 'it is' : 'they are'} approved.`
        : null,
  };
}

/**
 * Approve every proposal in the list it is given — the Review queue passes
 * exactly the rows on screen (after search and filters), so it approves what
 * you see and nothing else. Only PROPOSED rows count; it renders nothing when
 * there are none. Gated behind `decisions.curate`.
 *
 * The dialog states the split (decisions vs patterns, and how many will be
 * enforced) and lists every title, and the result is reported once all writes
 * settle ("Approved 12 · 1 failed") — never as success up front.
 */
export function ApproveAllButton({
  decisions,
  size = 'sm',
  variant = 'outline',
}: {
  decisions: Decision[];
  size?: 'sm' | 'md';
  variant?: 'outline' | 'primary';
}) {
  const curate = useCurateDecision();
  /** The rows the open dialog lists — fixed when it opens, so what it says is what runs. */
  const [confirming, setConfirming] = useState<Decision[] | null>(null);
  const [busy, setBusy] = useState(false);
  const live = decisions.filter((d) => d.status === 'PROPOSED');
  // Approved rows leave the queue at once; keep the dialog up until it's done.
  if (live.length === 0 && confirming === null) return null;

  const proposals = confirming ?? live;
  const total = proposals.length;
  const summary = approveAllSummary(proposals);

  const approveAll = async () => {
    setBusy(true);
    try {
      await curate.curateMany('approve', proposals);
    } finally {
      setBusy(false);
      setConfirming(null);
    }
  };

  return (
    <Can I="decisions.curate">
      {live.length > 0 ? (
        <Button variant={variant} size={size} onClick={() => setConfirming(live)}>
          <CheckCheck className="size-3.5" />
          Approve all
          <span className="readout ml-0.5 text-faint">({live.length})</span>
        </Button>
      ) : null}

      <Dialog open={confirming !== null} onOpenChange={(o) => !o && !busy && setConfirming(null)}>
        <DialogContent className="flex max-h-[85vh] max-w-md flex-col">
          <DialogHeader>
            <DialogTitle>Approve {summary.title}?</DialogTitle>
            <DialogDescription>
              Each becomes active and is enforced from the next pull request.{' '}
              {summary.enforced ? `${summary.enforced} ` : ''}You can archive any of them later.
            </DialogDescription>
          </DialogHeader>
          <ul
            aria-label="What will be approved"
            className="min-h-0 flex-1 divide-y divide-border overflow-y-auto rounded-lg border border-border"
          >
            {proposals.map((d) => (
              <li key={d.id} className="flex items-center gap-2 px-3 py-2 text-[13px]">
                <EnforcementBadge enforcement={d.enforcement} />
                <span className="min-w-0 flex-1 truncate text-foreground" title={d.title}>
                  {d.title}
                </span>
              </li>
            ))}
          </ul>
          <DialogFooter>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => setConfirming(null)}>
              Cancel
            </Button>
            <Button variant="primary" size="sm" disabled={busy} onClick={() => void approveAll()}>
              {busy ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <CheckCheck className="size-4" />
              )}
              Approve {total}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Can>
  );
}
