/**
 * Core data models — a TypeScript mirror of the original Python reviewer's `models.py`.
 *
 * Deliberately the Python shape, not this monorepo's `@repo/core` `Finding`: this
 * package is a standalone port. A thin adapter outside this package maps a
 * `Finding` here onto the host system's finding type at the boundary.
 */

/** Severity ladder — mirrors the Python reviewer's `Severity`. */
export type Severity = 'low' | 'medium' | 'high';

export const SEVERITIES: readonly Severity[] = ['low', 'medium', 'high'] as const;

/** True when `value` is a valid {@link Severity}. */
export function isSeverity(value: unknown): value is Severity {
  return typeof value === 'string' && (SEVERITIES as readonly string[]).includes(value);
}

/**
 * Why a finding fires:
 * - `DRIFT` — the diff contradicts a ratified decision (cites `decisionId`).
 * - `REGRESSION` — the diff breaks a caller/dependent (cites `impactedSymbols`);
 *   no governing decision is required. This is what the impact-zone tool feeds:
 *   a caller the change breaks even if nothing documented forbids it.
 */
export type FindingCategory = 'REGRESSION' | 'DRIFT';

export const FINDING_CATEGORIES: readonly FindingCategory[] = ['REGRESSION', 'DRIFT'] as const;

/** True when `value` is a valid {@link FindingCategory}. */
export function isFindingCategory(value: unknown): value is FindingCategory {
  return typeof value === 'string' && (FINDING_CATEGORIES as readonly string[]).includes(value);
}

/**
 * A single finding to surface on the PR. Extends the Python `Finding`
 * (which was DRIFT-only) with a `category`: DRIFT findings cite the contradicted
 * decision; REGRESSION findings cite the impacted caller symbols. `quotedDiff` and
 * `quotedDecision` ground it in actual text. `findingNumber` is 1-based within a
 * review run, assigned at return time.
 */
export interface Finding {
  /** Whether this is a decision contradiction (DRIFT) or a broken caller (REGRESSION). */
  category: FindingCategory;
  /** DRIFT: id of the decision being contradicted (from `search_decisions`). */
  decisionId?: string;
  /** DRIFT: the decision's title. */
  decisionTitle?: string;
  /** DRIFT: path/URL where the decision is documented. */
  decisionSource?: string;
  /** REGRESSION: the impacted caller/symbol names judged to break. */
  impactedSymbols: string[];
  /** REGRESSION: the concrete input, call or caller that now behaves differently. */
  input?: string;
  /** REGRESSION: what the old code did with that input. */
  oldBehavior?: string;
  /** REGRESSION: what the new code does with it instead. */
  newBehavior?: string;
  /** Severity rating; defaults to `medium`. */
  severity: Severity;
  /** Subjective confidence the finding is real, in [0,1]. */
  confidence: number;
  /** Under ~150 words: what breaks (REGRESSION) or which decision is contradicted (DRIFT), and why. */
  explanation: string;
  /** The specific diff snippet that causes the break / violates the decision. */
  quotedDiff: string;
  /** DRIFT: the contradicted decision sentence(s). May be empty for REGRESSION. */
  quotedDecision: string;
  /** 1-based position within a single review run; assigned by the caller. */
  findingNumber?: number;
  /**
   * REGRESSION only: shown evidence, but the agent's own confidence is below the
   * confirmed bar — posted as a low-key "worth a check" note, never as an alarm.
   */
  possible?: boolean;
}
