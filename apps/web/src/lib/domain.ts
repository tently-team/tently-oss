import type {
  Decision,
  DecisionEnforcement,
  DecisionSignals,
  DecisionStatus,
  DecisionTier,
  FindingCategory,
  FindingSeverity,
} from './types';

/**
 * effectiveWeight — mirrors `@repo/core`'s `effectiveWeight` (defaults.ts). The
 * retrieval-ranking knob: confidence decayed by age, lifted by reinforcement and
 * accept-rate, bounded to [0,1]. Rendered as the decision's bearing gauge.
 *
 * Keep this in step with core's version — the dashboard showing a different
 * weight than the one ranking retrieval is a silent lie about why a decision did
 * or didn't surface in a review.
 */
export function effectiveWeight(
  signals: DecisionSignals,
  createdAt: string,
  now: Date = new Date(),
): number {
  const { confidence, reinforcement, halfLifeDays, acceptRate } = signals;
  const ageDays = (now.getTime() - new Date(createdAt).getTime()) / 86_400_000;
  const decay = ageDays <= 0 ? 1 : 2 ** (-ageDays / halfLifeDays);
  const reinforcementLift = 1 - 1 / (1 + reinforcement * 0.25);
  const acceptAdjust = acceptRate === null ? 0 : (acceptRate - 0.5) * 0.4;
  const raw = confidence * decay + reinforcementLift * 0.2 + acceptAdjust;
  return Math.max(0, Math.min(1, raw));
}

// ── Presentation metadata ─────────────────────────────────────────────────────
// Semantic color maps to CSS token names so light/dark stay in sync.

export type Tone = 'anchor' | 'drift' | 'critical' | 'info' | 'violet' | 'muted' | 'success';

export const tierMeta: Record<DecisionTier, { label: string; tone: Tone; blurb: string }> = {
  EXPLICIT: { label: 'Explicit', tone: 'anchor', blurb: 'Written down by a human' },
  MANUAL: { label: 'Manual', tone: 'anchor', blurb: 'Added by hand in the dashboard' },
  MINED: { label: 'Mined', tone: 'violet', blurb: 'Extracted from history with provenance' },
  PROPOSED: { label: 'Proposed', tone: 'drift', blurb: 'Inferred — awaiting review' },
};

export const statusMeta: Record<DecisionStatus, { label: string; tone: Tone }> = {
  ACTIVE: { label: 'Active', tone: 'success' },
  PROPOSED: { label: 'Proposed', tone: 'drift' },
  SUPERSEDED: { label: 'Superseded', tone: 'muted' },
  REJECTED: { label: 'Rejected', tone: 'muted' },
  ARCHIVED: { label: 'Archived', tone: 'muted' },
};

/**
 * Badge presentation for the one classification a decision carries. The words
 * and the routes live in `lib/decisions.ts`; this is only the tone, and it is
 * deliberately asymmetric — a rule should catch the eye where the two appear
 * side by side (a PR's in-scope list, a decision's detail sheet), a guideline
 * should recede, because only one of them can fail someone's pull request.
 */
export const enforcementMeta: Record<DecisionEnforcement, { tone: Tone }> = {
  BLOCKING: { tone: 'critical' },
  ADVISORY: { tone: 'muted' },
};

export const severityMeta: Record<FindingSeverity, { label: string; tone: Tone; rank: number }> = {
  CRITICAL: { label: 'Critical', tone: 'critical', rank: 4 },
  HIGH: { label: 'High', tone: 'critical', rank: 3 },
  MEDIUM: { label: 'Medium', tone: 'drift', rank: 2 },
  LOW: { label: 'Low', tone: 'info', rank: 1 },
  INFO: { label: 'Info', tone: 'muted', rank: 0 },
};

export const categoryMeta: Record<FindingCategory, { label: string; tone: Tone; blurb: string }> = {
  REGRESSION: {
    label: 'Regression',
    tone: 'critical',
    blurb: 'A change breaks a caller or consumer',
  },
  DRIFT: { label: 'Drift', tone: 'violet', blurb: 'A change violates a stored decision' },
};

// ── Curation transitions ─────────────────────────────────────────────────────
// Mirrors of `@repo/core`'s `tierOnApproval` / `restoredStatus` (defaults.ts),
// for the optimistic patches — the server applies the same rules.

/** Approving ratifies a PROPOSED-tier inference as EXPLICIT; other tiers keep their origin. */
export function tierOnApproval(tier: DecisionTier): DecisionTier {
  return tier === 'PROPOSED' ? 'EXPLICIT' : tier;
}

/**
 * Where Restore takes a decision: a rejected proposal back to the review queue
 * (it was never enforced), an archived decision back to active. Null when there
 * is nothing to restore (live, or superseded by a newer version).
 */
export function restoredStatus(status: DecisionStatus): DecisionStatus | null {
  if (status === 'REJECTED') return 'PROPOSED';
  if (status === 'ARCHIVED') return 'ACTIVE';
  return null;
}

/**
 * The tier to show for a decision, or null to show none. "Proposed" only ever
 * describes a proposal: a PROPOSED-tier row someone approved (before the server
 * stamped approvals EXPLICIT) reads as the ratified inference it is, and a
 * rejected one shows no tier — its status already says what happened.
 */
export function displayTier(decision: Pick<Decision, 'tier' | 'status'>): DecisionTier | null {
  if (decision.tier !== 'PROPOSED' || decision.status === 'PROPOSED') return decision.tier;
  return decision.status === 'REJECTED' ? null : 'EXPLICIT';
}
