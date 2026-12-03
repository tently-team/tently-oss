import { z } from 'zod';

/**
 * EvidencePacket — the output of one investigator run (`@repo/reviewer`'s
 * `investigate`), over exactly one `Hypothesis` (`plan.ts`).
 *
 * An investigator works in a fresh, narrow context and reports back a verdict
 * plus the evidence it gathered — never its raw tool trajectory. The synthesis
 * stage reads packets, never trajectories, so a hostile or noisy tool result
 * can't leak into the final findings except through what the investigator chose
 * to quote here.
 */

/** One piece of grounding evidence: a quoted snippet at a specific location. */
export const evidenceRefSchema = z.object({
  /** Repo-relative path. */
  path: z.string(),
  /** 1-based line the quote starts at. */
  startLine: z.number().int().positive(),
  /** The quoted snippet itself — grounds the verdict in an actual call site. */
  quote: z.string(),
});
export type EvidenceRef = z.infer<typeof evidenceRefSchema>;

/** The investigator's conclusion for one hypothesis. */
export const evidencePacketSchema = z.object({
  /** The `Hypothesis.id` this packet resolves. */
  hypothesisId: z.string(),
  /** `confirmed`/`refuted` decide the hypothesis; `uncertain` triggers self-consistency reruns. */
  verdict: z.enum(['confirmed', 'refuted', 'uncertain']),
  /** How well corroborated the verdict is, [0,1]. */
  confidence: z.number().min(0).max(1),
  evidence: z.array(evidenceRefSchema),
  /** ≤150 words in practice (enforced by prompt, not schema) — a sourced summary, not a transcript. */
  reasoning: z.string(),
  /**
   * Concerns outside this hypothesis's scope the investigator noticed while
   * looking around (e.g. "this file also touches X, which nothing plans to
   * check"). A non-empty list is the orchestrator's signal to re-plan once.
   */
  surfacedConcerns: z.array(z.string()),
});
export type EvidencePacket = z.infer<typeof evidencePacketSchema>;

/**
 * Provider-safe variant for `generateObject` structured output. Anthropic's
 * structured-output JSON-schema subset (`output_config.format.schema`) rejects
 * numeric `minimum`/`maximum`/`exclusiveMinimum` (unlike tool *input* schemas,
 * which accept them), so the bounds on `confidence`/`startLine` are dropped
 * here. The caller re-validates and clamps against the strict
 * `evidencePacketSchema` after the model responds — the bounds are enforced in
 * code, just not sent to the provider.
 */
export const evidencePacketWireSchema = z.object({
  hypothesisId: z.string(),
  verdict: z.enum(['confirmed', 'refuted', 'uncertain']),
  confidence: z.number(),
  evidence: z.array(
    z.object({
      path: z.string(),
      startLine: z.number(),
      quote: z.string(),
    }),
  ),
  reasoning: z.string(),
  surfacedConcerns: z.array(z.string()),
});
export type EvidencePacketWire = z.infer<typeof evidencePacketWireSchema>;
