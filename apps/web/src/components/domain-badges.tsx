import { ConceptIcon } from '@/components/concept-icon';
import { SeverityIcon } from '@/components/severity-icon';
import { Badge } from '@/components/ui/badge';
import { pageFor } from '@/lib/decisions';
import {
  type Tone,
  categoryMeta,
  enforcementMeta,
  severityMeta,
  statusMeta,
  tierMeta,
} from '@/lib/domain';
import type {
  DecisionEnforcement,
  DecisionStatus,
  DecisionTier,
  FindingCategory,
  FindingSeverity,
} from '@/lib/types';
import { cn } from '@/lib/utils';

const toneToVariant: Record<Tone, React.ComponentProps<typeof Badge>['variant']> = {
  anchor: 'anchor',
  drift: 'drift',
  critical: 'critical',
  success: 'success',
  info: 'info',
  violet: 'violet',
  muted: 'neutral',
};

/** A small dot in the tone color. */
export function ToneDot({ tone, className }: { tone: Tone; className?: string }) {
  const color: Record<Tone, string> = {
    anchor: 'bg-anchor',
    drift: 'bg-drift',
    critical: 'bg-critical',
    success: 'bg-success',
    info: 'bg-info',
    violet: 'bg-violet',
    muted: 'bg-faint',
  };
  return <span className={cn('inline-block size-1.5 rounded-full', color[tone], className)} />;
}

export function TierBadge({ tier }: { tier: DecisionTier }) {
  const m = tierMeta[tier];
  return (
    <Badge variant={toneToVariant[m.tone]}>
      <ToneDot tone={m.tone} />
      {m.label}
    </Badge>
  );
}

export function StatusBadge({ status }: { status: DecisionStatus }) {
  const m = statusMeta[status];
  return (
    <Badge variant={toneToVariant[m.tone]}>
      <ToneDot tone={m.tone} />
      {m.label}
    </Badge>
  );
}

/**
 * Rule or Guideline — what violating this decision costs. A rule carries the tone
 * dot so it reads as loud where the two are mixed; a guideline stays a quiet
 * neutral chip. The asymmetry *is* the information. `title` gives the full
 * meaning on hover without a tooltip dependency, so this stays usable inside
 * buttons and links.
 *
 * Only render this where both can appear — a PR's in-scope list, a detail sheet.
 * On the rules and guidelines pages themselves the page identity already says it,
 * and a badge repeating it on every row is noise.
 */
export function EnforcementBadge({ enforcement }: { enforcement: DecisionEnforcement }) {
  const page = pageFor(enforcement);
  const { tone } = enforcementMeta[enforcement];
  return (
    <Badge variant={toneToVariant[tone]} title={page.hint}>
      <ConceptIcon
        concept={enforcement === 'BLOCKING' ? 'decisions' : 'patterns'}
        className="text-current"
      />
      {page.noun.charAt(0).toUpperCase() + page.noun.slice(1)}
    </Badge>
  );
}

export function SeverityBadge({ severity }: { severity: FindingSeverity }) {
  const m = severityMeta[severity];
  return (
    <Badge variant={toneToVariant[m.tone]}>
      <SeverityIcon severity={severity} />
      {m.label}
    </Badge>
  );
}

export function CategoryBadge({ category }: { category: FindingCategory }) {
  const m = categoryMeta[category];
  return <Badge variant="neutral">{m.label}</Badge>;
}
