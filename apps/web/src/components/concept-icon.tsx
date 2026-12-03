import { ICONS, type IconConcept } from '@/lib/icons';
import { cn } from '@/lib/utils';

/**
 * A product concept's icon from the shared registry (`lib/icons.ts`) — the
 * small muted mark beside stat-tile labels and section headings.
 */
export function ConceptIcon({ concept, className }: { concept: IconConcept; className?: string }) {
  const Icon = ICONS[concept];
  return <Icon aria-hidden className={cn('size-3.5 shrink-0 text-faint', className)} />;
}
