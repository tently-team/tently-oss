import { z } from 'zod';
import { graphSymbolSchema } from '../codegraph/types.js';

/**
 * ReviewPreamble — the deterministic, no-LLM assembly Stage A of the reviewer
 * orchestrator produces before any model call is made.
 *
 * Everything here is computed mechanically over ports (`CodeGraph`,
 * `WorkspaceReader`, optionally `DecisionRepository`/`Embedder`): diff parsing,
 * pattern matching, and structural graph queries. No prompt, no model output.
 * The planner stage that runs next reads this as its seed context instead of
 * starting cold on the raw diff — so a shape drift here fails a `.parse()`
 * loudly rather than silently reaching the model malformed.
 *
 * Fields exist for one of two reasons:
 *   - **cost/attention control**: give the planner a mechanical head start
 *     (`fileChanges`, `strippedDiff`) instead of spending model tokens deriving
 *     it, and instead of showing it noise (lockfiles, snapshots) at all.
 *   - **recall backstop**: surface signals a model pass could plausibly miss —
 *     a deleted exported symbol with a live caller (`preSeededCandidates`) is
 *     the single highest-value regression signal available before any
 *     investigation, so it is computed deterministically and never left to the
 *     model to notice on its own.
 *
 * Honesty is load-bearing: `strippedPaths` names every file removed from
 * `strippedDiff` so the planner (and eventually the PR comment) can say
 * "N files were not reviewed (lockfiles/generated)" rather than silently
 * under-reviewing a PR.
 */

/** One symbol whose deletion left at least one surviving text reference elsewhere. */
export const preSeededCandidateSchema = z.object({
  /** Name of the removed exported symbol. */
  symbol: z.string(),
  /** Repo-relative path the symbol was removed from. */
  filePath: z.string(),
  /** Grep hits for `symbol` outside the diff — the "still called somewhere" signal. */
  survivingReferences: z.array(
    z.object({
      path: z.string(),
      line: z.number().int(),
      text: z.string(),
    }),
  ),
});
export type PreSeededCandidate = z.infer<typeof preSeededCandidateSchema>;

/** A candidate decision retrieved by embedding the diff's mechanical summary. */
export const preambleCandidateDecisionSchema = z.object({
  id: z.string(),
  title: z.string(),
  rationale: z.string(),
  /** Cosine similarity in [0,1], or null when no query embedding was available. */
  similarity: z.number().nullable(),
});
export type PreambleCandidateDecision = z.infer<typeof preambleCandidateDecisionSchema>;

/** Mechanical per-file change summary for one non-stripped file in the diff. */
export const preambleFileChangeSchema = z.object({
  /** Repo-relative path (the `b/` path, or the `a/` path for a pure deletion). */
  path: z.string(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  /** A short, mechanically generated one-liner — never model-authored. */
  gist: z.string(),
});
export type PreambleFileChange = z.infer<typeof preambleFileChangeSchema>;

/**
 * The deterministic preamble assembled in Stage A and fed to the orchestrator
 * planner. See the module doc comment for the rationale behind each field.
 */
export const reviewPreambleSchema = z.object({
  /** The `exported: true` subset of `CodeGraph.detectChanges(mergeBase).changedSymbols`. */
  changedExportedSymbols: z.array(graphSymbolSchema),
  /** Straight from `CodeGraph.detectChanges`. */
  affectedProcesses: z.array(
    z.object({
      name: z.string(),
      risk: z.enum(['LOW', 'MEDIUM', 'HIGH']).optional(),
    }),
  ),
  /** Straight from `CodeGraph.detectChanges`. */
  risk: z.enum(['LOW', 'MEDIUM', 'HIGH']),
  /**
   * The deleted-symbol guard's output: removed exported symbols, paired with
   * any surviving text references found outside the diff. Every removed
   * exported symbol is kept as a candidate regardless of reference count (a
   * later stage promotes these to hypotheses) — see `buildReviewPreamble`.
   */
  preSeededCandidates: z.array(preSeededCandidateSchema),
  /** Top decision-store hits for the diff's mechanical intent summary, capped at 5. */
  candidateDecisions: z.array(preambleCandidateDecisionSchema).max(5),
  /**
   * Per-file change summary for the whole diff's non-stripped files — the
   * cross-hunk guard material a later stage uses to reason about the diff as a
   * whole rather than hunk-by-hunk.
   */
  fileChanges: z.array(preambleFileChangeSchema),
  /** The unified diff with `strippedPaths` files' hunks removed. */
  strippedDiff: z.string(),
  /** Files removed from `strippedDiff` (lockfiles/snapshots/vendored/generated). Never silent. */
  strippedPaths: z.array(z.string()),
});
export type ReviewPreamble = z.infer<typeof reviewPreambleSchema>;
