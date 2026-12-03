import { type Tone, severityMeta } from '@/lib/domain';
import type { FindingSeverity } from '@/lib/types';
import { cn } from '@/lib/utils';
import {
  CircleAlert,
  CircleDot,
  Info,
  type LucideIcon,
  OctagonAlert,
  TriangleAlert,
} from 'lucide-react';

/**
 * The one icon per finding severity, used everywhere a severity is shown
 * (badges, finding rows, the diff view, filters). Coloured with the severity's
 * tone from `severityMeta`, so the icon and its badge always agree.
 */
export const SEVERITY_ICONS: Record<FindingSeverity, LucideIcon> = {
  CRITICAL: OctagonAlert,
  HIGH: TriangleAlert,
  MEDIUM: CircleAlert,
  LOW: Info,
  INFO: CircleDot,
};

const TONE_TEXT: Record<Tone, string> = {
  anchor: 'text-anchor',
  drift: 'text-drift',
  critical: 'text-critical',
  success: 'text-success',
  info: 'text-info',
  violet: 'text-violet',
  muted: 'text-muted-foreground',
};

export function SeverityIcon({
  severity,
  className,
}: {
  severity: FindingSeverity;
  className?: string;
}) {
  const Icon = SEVERITY_ICONS[severity];
  return (
    <Icon
      aria-hidden
      className={cn('size-3.5 shrink-0', TONE_TEXT[severityMeta[severity].tone], className)}
    />
  );
}
