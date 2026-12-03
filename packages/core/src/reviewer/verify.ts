import { z } from 'zod';

/**
 * VerifyVerdict — the clean-context verify stage's per-finding structured
 * output (`@repo/reviewer`'s `verifyFindings`).
 *
 * The verifier is given exactly one finding, in a deliberately narrow prompt
 * (claim + its own evidence quotes + the diff hunk(s) it concerns + any cited
 * decision text — never the plan, packets, trajectories, or full diff), and
 * independently upholds or rejects it. `confidence` is a fresh, independent
 * estimate — the caller (`verifyFindings`) clamps it into `[0,1]` and uses it
 * to REPLACE the finding's own confidence on `uphold`, never averages it.
 *
 * No numeric bound is declared on `confidence` here (unlike the strict
 * `findingSchema`): this schema goes straight to `generateObject` as-is, so it
 * must already be provider-safe (Anthropic's structured-output JSON-schema
 * subset rejects numeric `minimum`/`maximum`). The bound is enforced in code
 * after the model responds, not sent upstream.
 */
export const verifyVerdictSchema = z.object({
  /** Whether the finding, read cold, is actually substantiated by what it cites. */
  verdict: z.enum(['uphold', 'reject']),
  /** The verifier's own independent confidence estimate. Clamped to [0,1] by the caller. */
  confidence: z.number(),
  /** One-line justification citing the specific quote/hunk/decision detail. */
  reason: z.string(),
});
export type VerifyVerdict = z.infer<typeof verifyVerdictSchema>;
