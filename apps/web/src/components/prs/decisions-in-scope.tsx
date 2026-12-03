'use client';

import { CategoryScopeChips } from '@/components/decisions/scope-chips';
import { EnforcementBadge } from '@/components/domain-badges';
import type { Decision } from '@/lib/types';
import { cn } from '@/lib/utils';
import { AlertTriangle, ChevronRight, Scale } from 'lucide-react';
import { useId, useState } from 'react';

/**
 * The stored decisions that govern the files this PR changes — matched with the
 * same scope logic the reviewer enforces (see `lib/scope-match`). This is the
 * institutional-memory layer surfaced at review time: what rules apply here, and
 * which ones this PR is already flagged for violating. The list comes from
 * `useRepoActiveDecisions`, which curation refreshes — archive one from its
 * sheet and it leaves this list.
 */
export function DecisionsInScope({
  decisions,
  violatedIds,
  onSelect,
}: {
  decisions: Decision[];
  violatedIds: Set<string>;
  onSelect: (id: string) => void;
}) {
  const [open, setOpen] = useState(true);
  const listId = useId();
  if (decisions.length === 0) return null;

  // Violated first, then path-scoped, then repo-wide — most actionable on top.
  const ordered = [...decisions].sort((a, b) => {
    const av = violatedIds.has(a.id) ? 0 : 1;
    const bv = violatedIds.has(b.id) ? 0 : 1;
    if (av !== bv) return av - bv;
    const aw = a.scope.includePaths.length === 0 ? 1 : 0;
    const bw = b.scope.includePaths.length === 0 ? 1 : 0;
    return aw - bw;
  });
  const violatedCount = ordered.filter((d) => violatedIds.has(d.id)).length;

  return (
    <div className="mb-5 overflow-hidden rounded-xl border border-border bg-surface">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-controls={listId}
        className="flex w-full items-center gap-2 px-4 py-3 text-left transition-colors hover:bg-surface-2/50"
      >
        <ChevronRight
          className={cn('size-4 shrink-0 text-faint transition-transform', open && 'rotate-90')}
        />
        <Scale className="size-4 shrink-0 text-faint" />
        <span className="text-sm font-medium text-foreground">Decisions in scope</span>
        <span className="readout text-xs text-faint">{decisions.length}</span>
        {violatedCount > 0 ? (
          <span className="ml-auto inline-flex items-center gap-1 rounded bg-critical/10 px-1.5 py-0.5 text-xs font-medium text-critical">
            <AlertTriangle className="size-3" /> {violatedCount} violated
          </span>
        ) : null}
      </button>

      {open ? (
        <div id={listId} className="border-t border-border">
          <p className="px-4 pt-3 text-xs text-faint">
            Stored decisions that govern the files this PR changes.
          </p>
          <ul className="divide-y divide-border">
            {ordered.map((d) => {
              const violated = violatedIds.has(d.id);
              return (
                <li key={d.id}>
                  <button
                    type="button"
                    onClick={() => onSelect(d.id)}
                    className="flex w-full flex-col gap-1.5 px-4 py-3 text-left transition-colors hover:bg-surface-2/50"
                  >
                    <span className="flex items-center gap-2">
                      <EnforcementBadge enforcement={d.enforcement} />
                      <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">
                        {d.title}
                      </span>
                      {violated ? (
                        <span className="inline-flex shrink-0 items-center gap-1 text-xs text-critical">
                          <AlertTriangle className="size-3" /> violated here
                        </span>
                      ) : null}
                    </span>
                    <CategoryScopeChips scope={d.scope} limit={4} showRepoWide />
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
