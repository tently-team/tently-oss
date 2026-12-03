'use client';

import type { ReviewTriggerMode } from '@/lib/types';
import { cn } from '@/lib/utils';
import { Check } from 'lucide-react';
import { useId } from 'react';
import { TRIGGER_MODES } from './review-options';

/**
 * The review-trigger choices as a list of selectable cards (a radio group).
 * Shared by "Review mode for all repositories" and the install prompt.
 */
export function ReviewModeChoice({
  value,
  onChange,
  disabled = false,
}: {
  value: ReviewTriggerMode | null;
  onChange: (mode: ReviewTriggerMode) => void;
  disabled?: boolean;
}) {
  const name = useId();
  return (
    <fieldset className="space-y-1.5" disabled={disabled}>
      <legend className="sr-only">When Tently reviews pull requests</legend>
      {TRIGGER_MODES.map((opt) => {
        const selected = value === opt.value;
        return (
          <label
            key={opt.value}
            className={cn(
              'flex w-full cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 transition-colors has-[:disabled]:cursor-default has-[:disabled]:opacity-60 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-anchor/40',
              selected
                ? 'border-anchor bg-surface-2'
                : 'border-border bg-surface hover:bg-surface-2',
            )}
          >
            <input
              type="radio"
              name={name}
              value={opt.value}
              checked={selected}
              onChange={() => onChange(opt.value)}
              className="sr-only"
            />
            <opt.icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1">
              <span className="flex items-center justify-between gap-2 text-[13px] font-medium text-foreground">
                {opt.label}
                {selected && <Check className="size-3.5 text-anchor" />}
              </span>
              <span className="mt-0.5 block text-[12px] text-muted-foreground">{opt.describe}</span>
            </span>
          </label>
        );
      })}
    </fieldset>
  );
}
