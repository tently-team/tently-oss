'use client';

import type { SetupStep } from '@/components/overview/overview-data';
import { RepoStatus } from '@/components/repos/repo-status';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { ArrowUpRight, Check, Plus, X } from 'lucide-react';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';

/**
 * "Get set up": the first-run checklist on the Overview. Every step ticks from
 * live data (`setupSteps`), links to where it's done, and the whole card goes
 * away for good once it's complete or dismissed — remembered per workspace in
 * this browser.
 */

const storageKey = (orgId: string) => `tently.setup-guide.${orgId}`;

/**
 * Whether the checklist is hidden for this workspace: dismissed, or finished
 * once. Null until read (after mount, so server and client markup agree).
 * Storage can be unavailable (private mode, blocked site data): then it simply
 * shows, and dismissing hides it for this visit.
 */
export function useSetupGuideHidden(orgId: string | undefined) {
  const [hidden, setHidden] = useState<boolean | null>(null);

  useEffect(() => {
    if (!orgId) return;
    try {
      setHidden(window.localStorage.getItem(storageKey(orgId)) !== null);
    } catch {
      setHidden(false);
    }
  }, [orgId]);

  const hide = useCallback(
    (reason: 'dismissed' | 'done') => {
      setHidden(true);
      if (!orgId) return;
      try {
        window.localStorage.setItem(storageKey(orgId), reason);
      } catch {
        // Not persisted: it shows again next visit, which is harmless.
      }
    },
    [orgId],
  );

  return { hidden, hide };
}

export function SetupChecklist({
  steps,
  onDismiss,
  onAddRepo,
}: {
  steps: SetupStep[];
  onDismiss: () => void;
  onAddRepo: () => void;
}) {
  const done = steps.filter((s) => s.done).length;
  // The first open step is the one to do next.
  const next = steps.find((s) => !s.done)?.id;

  return (
    <section
      aria-labelledby="setup-guide-title"
      className="overflow-hidden rounded-xl border border-border bg-surface"
    >
      <div className="flex items-start gap-3 border-b border-border px-4 py-3.5">
        <div className="min-w-0 flex-1">
          <h2 id="setup-guide-title" className="text-sm font-medium text-foreground">
            Get set up
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {done} of {steps.length} done
          </p>
          <div
            aria-hidden
            className="mt-2 h-1 w-40 max-w-full overflow-hidden rounded-full bg-surface-3"
          >
            <div
              className="h-full rounded-full bg-success transition-[width] duration-500"
              style={{ width: `${Math.round((done / steps.length) * 100)}%` }}
            />
          </div>
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Dismiss the setup guide"
          title="Dismiss"
          onClick={onDismiss}
        >
          <X />
        </Button>
      </div>
      <ol className="divide-y divide-border">
        {steps.map((step, i) => (
          <li
            key={step.id}
            className={cn('flex gap-3 px-4 py-3', step.id === next && 'bg-surface-2/40')}
          >
            <span
              className={cn(
                'mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border text-[11px] font-medium',
                step.done
                  ? 'border-success bg-success text-background'
                  : 'border-border text-muted-foreground',
              )}
            >
              {step.done ? <Check className="size-3" aria-hidden /> : i + 1}
            </span>
            <div className="min-w-0 flex-1">
              <p
                className={cn(
                  'text-sm',
                  step.done ? 'text-muted-foreground' : 'font-medium text-foreground',
                )}
              >
                {step.title}
                <span className="sr-only">{step.done ? ' (done)' : ' (to do)'}</span>
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">{step.detail}</p>
              {step.indexing ? (
                <div className="mt-2 text-xs">
                  <RepoStatus repo={step.indexing} showBar />
                </div>
              ) : null}
            </div>
            <StepAction step={step} onAddRepo={onAddRepo} />
          </li>
        ))}
      </ol>
    </section>
  );
}

function StepAction({ step, onAddRepo }: { step: SetupStep; onAddRepo: () => void }) {
  if (step.done) return null;
  if (step.addRepo) {
    return (
      <Button variant="primary" size="sm" className="shrink-0 self-center" onClick={onAddRepo}>
        <Plus className="size-3.5" /> Add repository
      </Button>
    );
  }
  if (!step.link) return null;
  const className =
    'flex shrink-0 items-center gap-0.5 self-center text-xs text-muted-foreground transition-colors hover:text-foreground';
  return step.link.external ? (
    <a href={step.link.href} target="_blank" rel="noreferrer" className={className}>
      {step.link.label} <ArrowUpRight className="size-3" />
    </a>
  ) : (
    <Link href={step.link.href} className={className}>
      {step.link.label} <ArrowUpRight className="size-3" />
    </Link>
  );
}
