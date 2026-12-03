import { z } from 'zod';

/**
 * ReviewPlan — the output of the orchestrator's planner stage.
 *
 * The planner reads a `ReviewPreamble` (deterministic Stage A) and proposes a
 * bounded set of falsifiable hypotheses, each investigated independently and in
 * isolation (`@repo/reviewer`'s `investigate`). A hypothesis is a claim the
 * investigator tries to confirm or refute against evidence — not a finding: it
 * carries a `killCriteria` (what would prove it false) instead of a verdict.
 *
 * `preSeededCandidates` from the preamble (deleted exported symbols with
 * surviving references — the single highest-value regression signal available
 * before any investigation) are always promoted into a hypothesis by the caller
 * (`planReview` in `@repo/reviewer`), enforced in code rather than left to the
 * model to notice. That's why this schema has no minimum: an empty
 * model-generated plan is still valid, and the seeding happens one layer up.
 */

/** One claim the orchestrator will investigate in isolation. */
export const hypothesisSchema = z.object({
  /** Stable id within one review's plan — referenced by evidence packets and re-plan dedup. */
  id: z.string().min(1),
  /** `regression`: a change breaks a consumer. `drift`: a change violates a stored decision. */
  category: z.enum(['regression', 'drift']),
  /** The falsifiable claim, e.g. "buildRouter no longer compiles after loadConfig's signature change". */
  statement: z.string().min(1),
  /** Diff hunks (or, absent fine-grained hunk ids, the file paths standing in for them) this hypothesis is scoped to. */
  targetHunks: z.array(z.string()),
  /** Seed material handed to the investigator — everything else stays out of its context. */
  materials: z.object({
    symbols: z.array(z.string()),
    decisionIds: z.array(z.string()),
    files: z.array(z.string()),
  }),
  /** What evidence would prove this hypothesis false — the investigator's exit condition. */
  killCriteria: z.string(),
});
export type Hypothesis = z.infer<typeof hypothesisSchema>;

/** The full set of hypotheses for one review. Zero hypotheses is a valid, common outcome. */
export const reviewPlanSchema = z.object({
  hypotheses: z.array(hypothesisSchema).max(8),
});
export type ReviewPlan = z.infer<typeof reviewPlanSchema>;
