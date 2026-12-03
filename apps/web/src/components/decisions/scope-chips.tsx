import { isRepoWideScope } from '@/lib/services';
import type { DecisionScope } from '@/lib/types';
import { cn } from '@/lib/utils';
import { Globe } from 'lucide-react';

/**
 * A decision's path scope as quiet monospace chips. Long globs wrap anywhere
 * (`break-all`) rather than pushing a narrow screen sideways. A repo-wide
 * decision has no paths to show; `showRepoWide` renders "Whole repository"
 * instead of nothing, for places where an empty scope would read as missing.
 */
export function CategoryScopeChips({
  scope,
  className,
  limit = 3,
  showRepoWide = false,
}: {
  scope: DecisionScope;
  className?: string;
  limit?: number;
  showRepoWide?: boolean;
}) {
  const includes = scope.includePaths.slice(0, limit);
  const extra = scope.includePaths.length - includes.length;
  const repoWide = isRepoWideScope(scope.includePaths);

  if (repoWide && showRepoWide) {
    return (
      <div className={cn('flex flex-wrap items-center gap-1.5', className)}>
        <span className="inline-flex items-center gap-1 rounded bg-surface-2 px-1.5 py-0.5 text-[11px] text-muted-foreground">
          <Globe className="size-3 shrink-0 text-faint" /> Whole repository
        </span>
        {scope.excludePaths.length > 0 ? (
          <span className="text-[11px] text-faint">{scope.excludePaths.length} exempt</span>
        ) : null}
      </div>
    );
  }
  if (scope.includePaths.length === 0 && scope.modules.length === 0) return null;

  return (
    <div className={cn('flex min-w-0 flex-wrap items-center gap-1.5', className)}>
      {includes.map((glob) => (
        <span
          key={glob}
          className="readout max-w-full break-all rounded bg-surface-2 px-1.5 py-0.5 text-[11px] text-muted-foreground"
        >
          {glob}
        </span>
      ))}
      {extra > 0 ? <span className="readout text-[11px] text-faint">+{extra}</span> : null}
      {scope.excludePaths.length > 0 ? (
        <span className="text-[11px] text-faint">{scope.excludePaths.length} exempt</span>
      ) : null}
    </div>
  );
}
