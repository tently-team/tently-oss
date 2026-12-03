'use client';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import { Check, ChevronDown } from 'lucide-react';

export interface SelectOption<T extends string> {
  value: T;
  label: string;
  /** A second, muted line under the label. */
  description?: string;
}

/**
 * The app's select: a trigger styled like `Input` that opens the same menu as
 * every other dropdown (Radix dropdown-menu — keyboard, focus and dismissal
 * included), as wide as the trigger, the picked option checked. Use it instead
 * of a native `<select>`, whose menu is drawn by the OS. A `<label htmlFor>`
 * names it through `id`, like any form control.
 */
export function Select<T extends string>({
  id,
  value,
  onChange,
  options,
  disabled,
  className,
  prefix,
  'aria-label': ariaLabel,
}: {
  id?: string;
  value: T;
  onChange: (value: T) => void;
  options: SelectOption<T>[];
  disabled?: boolean;
  className?: string;
  /** A muted lead-in on the trigger, before the picked option ("Sort: Status"). */
  prefix?: string;
  'aria-label'?: string;
}) {
  const picked = options.find((o) => o.value === value);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <button
          id={id}
          type="button"
          aria-label={ariaLabel}
          className={cn(
            'flex h-9 items-center justify-between gap-2 rounded-md border border-border bg-surface px-2.5 text-left text-sm text-foreground transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-anchor/40 disabled:cursor-not-allowed disabled:opacity-60 data-[state=open]:border-border-strong',
            className,
          )}
        >
          <span className="min-w-0 truncate">
            {prefix ? <span className="text-faint">{prefix} </span> : null}
            {picked?.label ?? ''}
          </span>
          <ChevronDown className="size-3.5 shrink-0 text-faint" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="max-h-72 min-w-[var(--radix-dropdown-menu-trigger-width)] overflow-y-auto"
      >
        {options.map((o) => {
          const selected = o.value === value;
          return (
            <DropdownMenuItem
              key={o.value}
              onSelect={() => onChange(o.value)}
              className={cn('items-start', selected && 'text-foreground')}
            >
              <span className="min-w-0 flex-1">
                <span className="block">{o.label}</span>
                {o.description ? (
                  <span className="mt-0.5 block text-[12px] text-faint">{o.description}</span>
                ) : null}
              </span>
              {selected ? <Check className="mt-0.5 shrink-0 text-anchor" /> : null}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
