import { cn } from '@/lib/utils';

/** Small monospace tally shown next to a tab/label. Highlights when nonzero. */
export function Count({ value, highlight }: { value: number; highlight?: boolean }) {
  return (
    <span className={cn('readout ml-1 text-xs', highlight ? 'text-drift' : 'text-faint')}>
      {value}
    </span>
  );
}
