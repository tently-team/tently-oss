import { cn } from '@/lib/utils';
import type { ReactNode } from 'react';

/**
 * Shared dashed-border empty state. Used for genuinely-empty lists, filtered-to-
 * zero results, and first-run onboarding panels across the console. Pass an
 * `action` (e.g. a button) for CTA/clear affordances.
 */
export function EmptyState({
  title,
  body,
  action,
  icon,
  className,
}: {
  title: string;
  body?: ReactNode;
  action?: ReactNode;
  icon?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'rounded-xl border border-dashed border-border px-4 py-12 text-center',
        className,
      )}
    >
      {icon ? <div className="mb-3 flex justify-center text-faint">{icon}</div> : null}
      <h2 className="text-sm font-medium text-foreground">{title}</h2>
      {body ? (
        <p className="mx-auto mt-1 max-w-sm text-[13px] leading-relaxed text-muted-foreground">
          {body}
        </p>
      ) : null}
      {action ? <div className="mt-4 flex justify-center">{action}</div> : null}
    </div>
  );
}
