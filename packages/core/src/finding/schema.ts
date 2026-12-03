import { z } from 'zod';
import type { DecisionEnforcement } from '../decision/schema.js';
import { reviewRunStatusSchema } from '../usage/schema.js';

/**
 * A Finding — one issue the reviewer agent reports on a PR, the output of the
 * `report_finding` tool.
 *
 * zod-first (like `Decision`): this shape validates the tool's arguments,
 * types the DB `findings` table, and renders the PR comment. Two categories,
 * one shape: `REGRESSION` (a change breaks a
 * caller/consumer) and `DRIFT` (a change violates a stored decision). The
 * category is a label on the agent's conclusion, not a separate code path.
 *
 * Pure data — no I/O.
 */

/** Why the finding fires. */
export const findingCategorySchema = z.enum(['REGRESSION', 'DRIFT']);
export type FindingCategory = z.infer<typeof findingCategorySchema>;

/** Severity ladder (matches the domain's uppercase enum style). */
export const findingSeveritySchema = z.enum(['INFO', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);
export type FindingSeverity = z.infer<typeof findingSeveritySchema>;

/**
 * Ordinal rank of each severity, lowest → highest. Used to pick the *max*
 * severity across a set of findings (e.g. the worst open finding on a PR) and to
 * sort/compare severities without hard-coding the order at each call site. Kept
 * next to the enum so the two stay in lockstep.
 */
export const SEVERITY_RANK: Record<FindingSeverity, number> = {
  INFO: 0,
  LOW: 1,
  MEDIUM: 2,
  HIGH: 3,
  CRITICAL: 4,
};

/** The higher-severity of two values (ties return the first). Pure. */
export function maxSeverity(a: FindingSeverity, b: FindingSeverity): FindingSeverity {
  return SEVERITY_RANK[b] > SEVERITY_RANK[a] ? b : a;
}

/** Highest severity an `ADVISORY` decision's finding may reach. */
export const ADVISORY_SEVERITY_CEILING: FindingSeverity = 'LOW';

/**
 * Cap a model-chosen severity by the cited decision's enforcement class.
 *
 * The reviewer picks severity freely — `report_finding` takes it as a plain
 * argument — so nothing structurally stopped a style rule from surfacing as HIGH.
 * A decision like "module files should stay under ~300 lines" met by a 305-line
 * file would produce a HIGH drift finding: technically a correct detection, and
 * exactly the kind of output that makes a team mute the bot.
 *
 * The fix is a clamp rather than a prompt instruction, because a prompt asking
 * the model to go easy on style rules fails some percentage of the time, and that
 * percentage is what costs trust. `ADVISORY` decisions cap at
 * {@link ADVISORY_SEVERITY_CEILING}; `BLOCKING` decisions are uncapped. Findings
 * citing no decision (regressions) are unaffected — pass `undefined`.
 */
export function clampSeverityForEnforcement(
  severity: FindingSeverity,
  enforcement: DecisionEnforcement | undefined,
): FindingSeverity {
  if (enforcement !== 'ADVISORY') return severity;
  return SEVERITY_RANK[severity] > SEVERITY_RANK[ADVISORY_SEVERITY_CEILING]
    ? ADVISORY_SEVERITY_CEILING
    : severity;
}

/** Where in the diff the finding anchors, so the comment lands on the right line. */
export const findingLocationSchema = z.object({
  /** Repo-relative path. */
  path: z.string().min(1),
  /** 1-based line the comment anchors to, when known. */
  line: z.number().int().positive().optional(),
  /** Optional end line for a range. */
  endLine: z.number().int().positive().optional(),
});
export type FindingLocation = z.infer<typeof findingLocationSchema>;

/**
 * One literal quote from the reviewed code that substantiates a finding, with
 * the file + 1-based line it was taken from. Mirrors `EvidenceRef`
 * (`reviewer/packet.ts`) — a finding's evidence is the subset of investigator
 * evidence the synthesis stage chose to carry forward into the posted finding.
 */
export const findingEvidenceSchema = z.object({
  /** Repo-relative path. */
  path: z.string().min(1),
  /** 1-based line the quote starts at. */
  startLine: z.number().int().positive(),
  /** The quoted snippet itself — grounds the finding in an actual call site. */
  quote: z.string().min(1),
});
export type FindingEvidence = z.infer<typeof findingEvidenceSchema>;

/**
 * The finding as produced by the agent. Server-assigned fields (id, org/repo,
 * PR, github comment id, lifecycle state) live on the DB row, not here — this is
 * the model's output contract.
 */
export const findingSchema = z.object({
  category: findingCategorySchema,
  severity: findingSeveritySchema,
  /**
   * The agent's confidence the finding is real, [0,1]. Drives the report
   * threshold and is shown to the reviewer. Survives adversarial verification
   * (§6.3) before posting regardless of value.
   */
  confidence: z.number().min(0).max(1),
  /** One-line summary — becomes the comment title. */
  title: z.string().min(1).max(300),
  /**
   * The detailed, *sourced* explanation rendered into the PR comment: what, why
   * it matters, and the evidence (impacted symbols, the violated decision).
   */
  body: z.string().min(1),
  location: findingLocationSchema,
  /**
   * DRIFT: the decision this violates. Required in spirit for drift so the
   * comment can cite provenance; optional in the type because regressions have none.
   */
  decisionId: z.string().uuid().optional(),
  /**
   * REGRESSION: UIDs of the impacted symbols the agent judged to actually break
   * (a subset of the `CodeGraph.impact` result it corroborated).
   */
  impactedSymbolUids: z.array(z.string()).default([]),
  /**
   * At least one literal code quote must substantiate every posted finding —
   * the mechanical evidence gate. Populated from the investigator evidence
   * packets during synthesis (`@repo/reviewer`'s `sanitizeFinding`).
   */
  evidence: z.array(findingEvidenceSchema).min(1),
});
export type Finding = z.infer<typeof findingSchema>;

/**
 * A stable identity for a finding within a single `(repo, pr, commit)` review —
 * the natural key that makes review persistence idempotent. A retried review job
 * re-derives the same fingerprint, so the finding upsert collapses onto the
 * existing row instead of inserting (and re-commenting) a duplicate.
 *
 * Category + anchor (`path:line`) + title distinguishes intentionally-different
 * findings while collapsing exact re-emissions; body and evidence are excluded on
 * purpose, so a reworded rationale on the same defect isn't treated as new. Parts
 * are newline-joined — a path/category can't contain one, and it's a legal text
 * byte (unlike NUL, which Postgres rejects). Pure — no hashing, no node deps.
 */
export function findingFingerprint(
  finding: Pick<Finding, 'category' | 'title' | 'location'>,
): string {
  const { category, title, location } = finding;
  return [category, location.path, location.line ?? '', title.trim()].join('\n');
}

/**
 * Provider-safe variant for `generateObject` structured output (the reviewer's
 * synthesize stage). Anthropic's structured-output JSON-schema subset rejects
 * numeric `minimum`/`maximum` and string `format`, so the `[0,1]` bound on
 * `confidence`, the positive-int bounds on `line`/`endLine`, the `max(300)` on
 * `title`, and the `uuid` format on `decisionId` are dropped here. The caller
 * clamps/sanitizes and re-validates against the strict `findingSchema` after the
 * model responds — the constraints are enforced in code, just not sent upstream.
 */
export const findingWireSchema = z.object({
  category: findingCategorySchema,
  severity: findingSeveritySchema,
  confidence: z.number(),
  title: z.string(),
  body: z.string(),
  location: z.object({
    path: z.string(),
    line: z.number().optional(),
    endLine: z.number().optional(),
  }),
  decisionId: z.string().optional(),
  impactedSymbolUids: z.array(z.string()).optional(),
  evidence: z
    .array(
      z.object({
        path: z.string(),
        startLine: z.number(),
        quote: z.string(),
      }),
    )
    .optional(),
});
export type FindingWire = z.infer<typeof findingWireSchema>;

// ---------------------------------------------------------------------------
// Stored finding (server-owned identity + lifecycle)
// ---------------------------------------------------------------------------

/** Lifecycle of a posted finding. */
export const findingStateSchema = z.enum(['POSTED', 'RESOLVED', 'DISMISSED']);
export type FindingState = z.infer<typeof findingStateSchema>;

/**
 * Reviewer reaction to a posted finding — feeds the accept-rate signal.
 * `CLEARED` takes a thumbs reaction back (the dashboard's un-vote): it's
 * appended like the others, so the trail stays append-only, and the latest of
 * THUMBS_UP / THUMBS_DOWN / CLEARED is what `feedback` shows.
 */
export const findingFeedbackSignalSchema = z.enum([
  'THUMBS_UP',
  'THUMBS_DOWN',
  'DISMISSED',
  'RESOLVED',
  'CLEARED',
]);
export type FindingFeedbackSignal = z.infer<typeof findingFeedbackSignalSchema>;

/**
 * A finding as stored: the model's `Finding` plus the server-assigned identity,
 * PR context, and lifecycle the DB row owns. zod-first like the rest of the
 * domain — this one schema validates DB round-trips and serves as the API
 * response contract for the dashboard's findings views.
 */
export const storedFindingSchema = findingSchema.extend({
  /**
   * Relaxes `findingSchema`'s `evidence.min(1)` for stored rows: rows persisted
   * before this field existed have none, and must still parse. The min-1
   * guarantee is a contract on model output (the mechanical evidence gate at
   * synthesis time), not on historical stored rows.
   */
  evidence: z.array(findingEvidenceSchema).default([]),
  id: z.string().uuid(),
  orgId: z.string().uuid(),
  repoId: z.string().uuid(),
  prNumber: z.number().int(),
  commitSha: z.string(),
  /** The GitHub review-comment id, once posted, so feedback can be correlated back. */
  githubCommentId: z.string().nullable(),
  state: findingStateSchema,
  /**
   * The most recent reviewer thumbs reaction on this finding (the accept-rate
   * signal), or null if none. Derived from the latest `finding_feedback` row —
   * DISMISSED/RESOLVED are lifecycle moves, not opinions, so they don't surface
   * here, and a later CLEARED takes the reaction back (null). Defaults to null
   * so a row parsed without feedback stays valid.
   */
  feedback: z.enum(['THUMBS_UP', 'THUMBS_DOWN']).nullable().default(null),
  /** GitHub login of the PR author, when known at review time. */
  author: z.string().nullable().default(null),
  /** Title of the PR the finding was raised on, when known at review time. */
  prTitle: z.string().nullable().default(null),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
});
export type StoredFinding = z.infer<typeof storedFindingSchema>;

// ---------------------------------------------------------------------------
// PR summary (a PR-centric view over its findings)
// ---------------------------------------------------------------------------

/**
 * Per-state finding tallies for one PR. `POSTED` is the "open" bucket; the sum of
 * all three is the PR's total finding count.
 */
export const findingStateCountsSchema = z.object({
  POSTED: z.number().int().nonnegative(),
  RESOLVED: z.number().int().nonnegative(),
  DISMISSED: z.number().int().nonnegative(),
});
export type FindingStateCountsShape = z.infer<typeof findingStateCountsSchema>;

/**
 * The PR's most recent review attempt, from the `review_runs` ledger: how it
 * ended, on which commit, and when.
 */
export const prLastReviewSchema = z.object({
  status: reviewRunStatusSchema,
  headSha: z.string(),
  finishedAt: z.coerce.date(),
  /** Findings that review posted; null when it didn't complete. */
  findingsCount: z.number().int().nonnegative().nullable(),
});
export type PrLastReview = z.infer<typeof prLastReviewSchema>;

/**
 * A pull request as the dashboard sees it — not a stored entity but an aggregate
 * over the review runs and findings that share a `(repoId, prNumber)`. There is
 * no `pull_requests` table (the ephemeral-source rule, CLAUDE.md §6); a PR's
 * identity and status are *derived*: it exists once Tently reviewed it (a run in
 * `review_runs`, clean or not, failed or not) or posted a finding on it.
 * `needsAttention` is the headline signal: a PR with any open (POSTED) finding,
 * or whose last review failed, needs attention; otherwise it's clear.
 *
 * zod-first: this validates the DB aggregate round-trip and is the API response
 * contract for the PR-centric views, exactly like `StoredFinding`.
 */
export const prSummarySchema = z.object({
  repoId: z.string().uuid(),
  prNumber: z.number().int(),
  /** PR title, when a review run or one of the PR's findings captured it. */
  prTitle: z.string().nullable().default(null),
  /** GitHub login of the PR author, when known. */
  author: z.string().nullable().default(null),
  /** The head commit of the last review (else the latest seen across its findings). */
  headSha: z.string(),
  counts: findingStateCountsSchema,
  /** Total findings on the PR (sum of `counts`). */
  total: z.number().int().nonnegative(),
  /** Highest severity among the *open* (POSTED) findings; null when none are open. */
  maxOpenSeverity: findingSeveritySchema.nullable().default(null),
  /** Open findings, or a failed last review — the derived headline status. */
  needsAttention: z.boolean(),
  /** Latest of the findings' `updatedAt` and the last review's end — ordering, "last activity". */
  latestActivityAt: z.coerce.date(),
  /**
   * The last review attempt; null for a PR with findings recorded before the
   * review ledger existed.
   */
  lastReview: prLastReviewSchema.nullable().default(null),
});
export type PrSummary = z.infer<typeof prSummarySchema>;

/**
 * How long a failed last review keeps a PR in "Needs attention". There is no
 * PR state here (merged, closed) and some failures repeat on every re-run (a
 * diff too large), so past this it stays visible as "Review failed" under All
 * but stops counting.
 */
export const FAILED_REVIEW_ATTENTION_DAYS = 7;

/**
 * The derived headline status: open findings, or a recently failed last review,
 * need someone. One rule for the SQL aggregate (`NEEDS_ATTENTION` in
 * `@repo/db`), the in-memory summary and the demo.
 */
export function prNeedsAttention(
  openFindings: number,
  lastReview: Pick<PrLastReview, 'status' | 'finishedAt'> | null | undefined,
  now: Date = new Date(),
): boolean {
  if (openFindings > 0) return true;
  if (lastReview?.status !== 'failed') return false;
  const ageMs = now.getTime() - new Date(lastReview.finishedAt).getTime();
  return ageMs < FAILED_REVIEW_ATTENTION_DAYS * 24 * 60 * 60 * 1000;
}

// ---------------------------------------------------------------------------
// Outcomes (what became of the findings raised)
// ---------------------------------------------------------------------------

/**
 * Tallies over a set of findings (`FindingRepository.outcomes`): how many were
 * raised, how many are resolved, and the reviewers' verdicts — a finding's
 * verdict is its latest 👍/👎 (a cleared vote counts as none). The accept rate is
 * `helpful / (helpful + notHelpful)`, undefined until someone votes.
 */
export const findingOutcomesSchema = z.object({
  total: z.number().int().nonnegative(),
  resolved: z.number().int().nonnegative(),
  helpful: z.number().int().nonnegative(),
  notHelpful: z.number().int().nonnegative(),
});
export type FindingOutcomes = z.infer<typeof findingOutcomesSchema>;
