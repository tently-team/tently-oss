import type {
  CreateDecisionInput,
  Decision,
  DecisionSignals,
  DecisionStatus,
  DecisionTier,
} from './schema.js';

/**
 * Pure domain helpers for Decision defaults and signal math. No I/O. Used by the
 * DB layer when materializing a created decision, and by retrieval ranking.
 */

/** The status a newly created decision takes if the client didn't specify one. */
export function defaultStatusForTier(tier: DecisionTier): DecisionStatus {
  // PROPOSED decisions are candidates; EXPLICIT/MINED are enforced on ingest.
  return tier === 'PROPOSED' ? 'PROPOSED' : 'ACTIVE';
}

/**
 * The tier a decision takes when a human approves it. A PROPOSED-tier inference
 * that someone ratifies becomes EXPLICIT (the tier for "ratified inference");
 * every other tier keeps its origin, so a mined rule stays MINED with its
 * provenance once approved.
 */
export function tierOnApproval(tier: DecisionTier): DecisionTier {
  return tier === 'PROPOSED' ? 'EXPLICIT' : tier;
}

/**
 * Where `restore` takes a decision curated out of the store, undoing the step
 * that put it there: a REJECTED proposal goes back to the review queue
 * (PROPOSED — it was never enforced, so restoring it must not start enforcing
 * it), an ARCHIVED decision goes back to ACTIVE (it was enforced until it was
 * retired). `null` for every other status: ACTIVE and PROPOSED are already
 * live, and a SUPERSEDED decision has a successor that replaced it.
 */
export function restoredStatus(status: DecisionStatus): DecisionStatus | null {
  if (status === 'REJECTED') return 'PROPOSED';
  if (status === 'ARCHIVED') return 'ACTIVE';
  return null;
}

/** Baseline confidence by tier — human-authored decisions start more trusted. */
export function defaultConfidenceForTier(tier: DecisionTier): number {
  switch (tier) {
    case 'EXPLICIT':
    case 'MANUAL':
      // Human-authored (in-repo or dashboard) — starts trusted.
      return 0.9;
    case 'MINED':
      return 0.7;
    case 'PROPOSED':
      return 0.5;
  }
}

/** Build the full signals object for a create, filling tier-appropriate defaults. */
export function buildSignals(
  tier: DecisionTier,
  partial?: Partial<DecisionSignals>,
): DecisionSignals {
  return {
    confidence: partial?.confidence ?? defaultConfidenceForTier(tier),
    reinforcement: partial?.reinforcement ?? 0,
    halfLifeDays: partial?.halfLifeDays ?? 180,
    acceptRate: partial?.acceptRate ?? null,
  };
}

/**
 * Recency decay factor in [0,1]: 1.0 when fresh, 0.5 at one half-life old,
 * approaching 0 as evidence ages. Exponential decay keyed to the decision's
 * own half-life so different decision classes age at different rates.
 */
export function recencyDecay(ageDays: number, halfLifeDays: number): number {
  if (ageDays <= 0) return 1;
  return 2 ** (-ageDays / halfLifeDays);
}

/**
 * Effective retrieval weight for ranking: confidence, decayed by age and lifted
 * by reinforcement and observed accept-rate. Bounded to [0,1]. This is the knob
 * the review waterfall and MCP bundle compiler use to order candidates.
 */
export function effectiveWeight(
  decision: Pick<Decision, 'signals' | 'createdAt'>,
  now: Date = new Date(),
): number {
  const { confidence, reinforcement, halfLifeDays, acceptRate } = decision.signals;
  const ageDays = (now.getTime() - decision.createdAt.getTime()) / 86_400_000;
  const decay = recencyDecay(ageDays, halfLifeDays);

  // Reinforcement gives diminishing-returns lift; accept-rate nudges up or down.
  const reinforcementLift = 1 - 1 / (1 + reinforcement * 0.25);
  const acceptAdjust = acceptRate === null ? 0 : (acceptRate - 0.5) * 0.4;

  const raw = confidence * decay + reinforcementLift * 0.2 + acceptAdjust;
  return Math.max(0, Math.min(1, raw));
}

/**
 * Materialize the server-side defaults for a create input into the parts of a
 * Decision the DB layer needs. The DB assigns id/org/repo/timestamps.
 */
export function applyCreateDefaults(input: CreateDecisionInput): {
  status: DecisionStatus;
  signals: DecisionSignals;
} {
  return {
    status: input.status ?? defaultStatusForTier(input.tier),
    signals: buildSignals(input.tier, input.signals),
  };
}
