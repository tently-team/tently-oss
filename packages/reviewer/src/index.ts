/**
 * @repo/reviewer — the PR review agent.
 *
 * Two ways to review a PR, both pure/hexagonal over `@repo/core` ports:
 *
 *  - `runReview` (`reviewer.ts`): the original single AI SDK `generateText`
 *    tool loop. Covers REGRESSION always, and DRIFT (via `search_decisions`)
 *    opt-in when `ReviewDeps.decisions` is supplied. No triage or separate
 *    verification pass. Kept as-is — `bench`'s `replay:review` pins to it.
 *  - `runOrchestratedReview` (`orchestrate.ts`): plan → investigate → (one
 *    optional re-plan round) → synthesize → evidence gate → verify.
 *    `planReview` (`plan.ts`) turns a `ReviewPreamble` into a bounded set of
 *    falsifiable hypotheses; `investigate` (`investigate.ts`) resolves each
 *    one, in isolation, into an `EvidencePacket`; `synthesize`
 *    (`synthesize.ts`) turns the plan and every packet into `Finding[]`;
 *    `applyEvidenceGate` (`evidence-gate.ts`) mechanically drops any finding
 *    whose cited quotes don't exist in the reviewed code; `verifyFindings`
 *    (`verify.ts`) runs a final fresh, narrow-context judge call per finding
 *    to independently uphold or reject it. See `README.md` for the full flow.
 *
 * `preamble.ts` adds a deterministic, no-LLM Stage A (`buildReviewPreamble`):
 * diff parsing, lockfile/generated-file stripping, mechanical per-file gists,
 * and a deleted-exported-symbol guard, assembled into a `ReviewPreamble`
 * (`@repo/core`) ahead of any model call. Both review paths can consume it;
 * only the orchestrated path does today.
 */
export {
  DEFAULT_MAX_COMPLETION_TOKENS,
  DEFAULT_MAX_STEPS,
  DEFAULT_MAX_TOOL_RESULT_CHARS,
  TOOL_NAMES,
  UNTRUSTED_CLOSE,
  UNTRUSTED_OPEN,
  UNTRUSTED_SENTINEL,
  runReview,
  wrapUntrusted,
  DEFAULT_MODEL_MAX_RETRIES,
} from './reviewer.js';
export type {
  DecisionSearchDeps,
  GetModel,
  ReviewDeps,
  ReviewInput,
  ReviewResult,
} from './reviewer.js';
export {
  buildReviewPreamble,
  detectRemovedExportedSymbolNames,
  isStrippedPath,
  STRIPPED_PATH_PATTERNS,
} from './preamble.js';
export type { BuildReviewPreambleDeps, BuildReviewPreambleInput } from './preamble.js';
export {
  DEFAULT_PLAN_MAX_TOKENS,
  SUPPLEMENT_MAX_NEW_HYPOTHESES,
  planReview,
} from './plan.js';
export type { PlanReviewDeps, PlanReviewInput, PlanSupplement } from './plan.js';
export {
  DEFAULT_MAX_TOOL_CALLS,
  DEFAULT_MAX_TURNS,
  GREP_MAX_RESULTS,
  IMPACT_ZONE_TOP_N,
  INVESTIGATOR_TOOL_NAMES,
  READ_FILE_DEFAULT_WINDOW,
  READ_FILE_MAX_LINES,
  investigate,
} from './investigate.js';
export type { InvestigateDeps, InvestigateInput, InvestigateResult } from './investigate.js';
export { DEFAULT_SYNTHESIZE_MAX_TOKENS, synthesize } from './synthesize.js';
export type { SynthesizeDeps, SynthesizeInput } from './synthesize.js';
export { DEFAULT_EVIDENCE_WINDOW, applyEvidenceGate } from './evidence-gate.js';
export type {
  ApplyEvidenceGateDeps,
  EvidenceGateEvent,
  EvidenceGateResult,
} from './evidence-gate.js';
export {
  DEFAULT_VERIFY_MAX_TOKENS,
  HUNK_LINE_SLACK,
  MAX_HUNK_TOKENS,
  buildVerifyPrompt,
  extractConcernedHunks,
  verifyFindings,
} from './verify.js';
export type { VerifyDeps, VerifyInput, VerifyRejectedEvent, VerifyResult } from './verify.js';
export {
  DEFAULT_INVESTIGATOR_CONCURRENCY,
  SELF_CONSISTENCY_CONFIDENCE_HIGH,
  SELF_CONSISTENCY_CONFIDENCE_LOW,
  SELF_CONSISTENCY_RERUNS,
  runOrchestratedReview,
} from './orchestrate.js';
export type {
  InvestigatorRunSummary,
  OrchestratedReviewPrompts,
  OrchestratedReviewResult,
  RunOrchestratedReviewDeps,
  RunOrchestratedReviewInput,
} from './orchestrate.js';
