'use client';

import { Input } from '@/components/ui/input';
import { PR_MINING_MAX, PR_MINING_MIN } from '@/lib/pr-mining';
import { cn } from '@/lib/utils';
import { useId } from 'react';

/** One-click budgets, the same ones Repository defaults offers. */
export const PR_MINING_PRESETS = [50, 100, 250, 500, 1000] as const;

/**
 * Labeled number input for a repo's "PRs to mine" budget (1–1000), with the
 * preset chips Repository defaults uses. Controlled: the parent owns the value
 * and clamps on submit. Empty input reports NaN to the parent so a user can
 * clear-and-retype without the value snapping back.
 */
export function PrMiningField({
  value,
  onChange,
  disabled,
  className,
}: {
  value: number;
  onChange: (next: number) => void;
  disabled?: boolean;
  className?: string;
}) {
  const id = useId();
  const hintId = useId();
  return (
    <div className={cn('space-y-1.5', className)}>
      <label htmlFor={id} className="text-sm font-medium text-foreground">
        Pull requests to mine
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          id={id}
          type="number"
          inputMode="numeric"
          step={10}
          disabled={disabled}
          aria-describedby={hintId}
          className="h-8 w-24"
          value={Number.isNaN(value) ? '' : value}
          onKeyDown={(e) => {
            // type="number" otherwise accepts `e + - .` (and lets you pile up junk
            // like "14--44"). Block them so only digits + control keys land.
            if (['e', 'E', '+', '-', '.'].includes(e.key)) e.preventDefault();
          }}
          onChange={(e) => {
            const next = e.target.valueAsNumber;
            // Clamp both ends live: >1000 snaps to 1000, 0/below snaps to 1. Empty
            // stays NaN (shown blank) so the field can be cleared and retyped.
            onChange(
              Number.isNaN(next)
                ? Number.NaN
                : Math.min(PR_MINING_MAX, Math.max(PR_MINING_MIN, next)),
            );
          }}
        />
        <fieldset className="flex flex-wrap gap-1">
          <legend className="sr-only">Common amounts</legend>
          {PR_MINING_PRESETS.map((n) => (
            <button
              key={n}
              type="button"
              disabled={disabled}
              aria-pressed={value === n}
              onClick={() => onChange(n)}
              className={cn(
                'readout rounded-md border px-2 py-1 text-[11px] transition-colors disabled:opacity-60',
                value === n
                  ? 'border-anchor bg-anchor/[0.08] text-foreground'
                  : 'border-border text-muted-foreground hover:bg-surface-2 hover:text-foreground',
              )}
            >
              {n}
            </button>
          ))}
        </fieldset>
      </div>
      <p id={hintId} className="text-xs text-faint">
        Recent merged PRs to mine for decisions ({PR_MINING_MIN}–{PR_MINING_MAX}). More PRs mean
        deeper history and a longer index.
      </p>
    </div>
  );
}
