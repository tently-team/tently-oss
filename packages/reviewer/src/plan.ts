/**
 * `planReview` — the orchestrator's planner stage: one judge-tier call that
 * turns a deterministic `ReviewPreamble` into a `ReviewPlan` of falsifiable
 * hypotheses for the investigator stage (`investigate.ts`) to chase down.
 *
 * Two rules are enforced here in code, not left to the model:
 *
 *  1. Every `preamble.preSeededCandidates` entry (a deleted exported symbol
 *     with a surviving reference — the single highest-value regression signal
 *     available before any investigation) is ALWAYS present as a hypothesis,
 *     whether or not the model proposed it. This is the recall backstop the
 *     preamble's own doc comment describes.
 *  2. The plan is capped at 8 hypotheses. Seeded hypotheses are never dropped
 *     to make room — only model-generated extras are truncated.
 *
 * Pure and hexagonal like the rest of `@repo/reviewer`: no provider SDK, only
 * the injected `GetModel`. `runOrchestratedReview` (`orchestrate.ts`) also
 * calls this in a "supplementary" mode for the one allowed re-plan round.
 */
import type {
  CallAttribution,
  Hypothesis,
  ModelTier,
  ReviewPlan,
  ReviewPreamble,
} from '@repo/core';
import { hypothesisSchema, reviewPlanSchema, truncateToTokens } from '@repo/core';
import { generateObject } from 'ai';
import type { GetModel } from './reviewer.js';
import { DEFAULT_MODEL_MAX_RETRIES, wrapUntrusted } from './reviewer.js';

/**
 * Per-call output-token ceiling for the planner's single structured call.
 * The judge tier runs with `reasoning: { effort: 'medium' }` (see
 * `@repo/llm`'s `DEFAULT_REASONING`), and on Anthropic models reasoning
 * tokens are drawn from this same ceiling before the structured array is
 * emitted — a busy/complex diff can spend most of a tight budget on thinking
 * and leave too little room for up to 8 hypotheses' worth of JSON, which
 * surfaces as `generateObject` throwing `NoObjectGeneratedError` ("the model
 * did not return a response") instead of a truncated-but-valid plan. Input
 * here is small and bounded (`MAX_DIFF_TOKENS` plus a handful of short
 * signal sections) against a 200k context window, so there's no real cost to
 * erring generous on the output side — sized with wide headroom for both
 * reasoning and up to 8 hypotheses' worth of JSON. The try/catch around the
 * call below is the last-resort defensive fallback if a pathological diff
 * still blows the budget.
 */
export const DEFAULT_PLAN_MAX_TOKENS = 16384;

/**
 * Cap on the raw diff shown to the planner. Plan's job is triage — deciding
 * WHICH files/decisions deserve a hypothesis — not reading code in depth; the
 * investigator (which gets full `read_file` access) is what actually verifies
 * specifics. A live multi-file PR sent 30k+ diff tokens into a single judge-tier
 * call (over a third of the whole review's cost) even though `fileChanges`
 * gists, `candidateDecisions`, and `changedExportedSymbols` already carry most
 * of the signal plan needs to propose a hypothesis. Truncated, never dropped
 * silently (`truncateToTokens`), so plan still sees the diff up to this cap —
 * just not the entire thing for a large PR.
 */
export const MAX_DIFF_TOKENS = 4000;

/** Model-generated hypotheses are capped so a supplement round stays small. */
export const SUPPLEMENT_MAX_NEW_HYPOTHESES = 3;

/** A re-plan request: what's already planned, and why the caller wants more. */
export interface PlanSupplement {
  /** Every hypothesis already in the plan — the planner must not repeat these. */
  existingHypotheses: Hypothesis[];
  /** Concerns investigators surfaced outside their assigned hypothesis's scope. */
  concerns: string[];
}

export interface PlanReviewInput {
  /** Stage A's deterministic assembly: stripped diff, file gists, graph signals. */
  preamble: ReviewPreamble;
  /** System prompt text. Source of truth is `prompts/plan-system.md`. */
  systemPrompt: string;
  /** When set, run in supplementary re-plan mode instead of a fresh plan. */
  supplement?: PlanSupplement;
}

export interface PlanReviewDeps {
  getModel: GetModel;
  attribution?: CallAttribution;
  /** Model tier the planner runs on. Defaults to `'judge'`. */
  tier?: ModelTier;
  /** Per-call output-token ceiling. Defaults to `DEFAULT_PLAN_MAX_TOKENS`. */
  maxTokens?: number;
}

/** Dedupe key for a hypothesis: its first material symbol plus its normalized statement. */
function dedupeKey(h: Pick<Hypothesis, 'statement' | 'materials'>): string {
  const symbol = h.materials.symbols[0] ?? '';
  return `${symbol.toLowerCase()}::${h.statement.trim().toLowerCase()}`;
}

/** Build the hypothesis the deleted-exported-symbol guard always seeds. */
function seedHypothesis(candidate: ReviewPreamble['preSeededCandidates'][number]): Hypothesis {
  const refs = candidate.survivingReferences
    .slice(0, 5)
    .map((r) => `${r.path}:${r.line}`)
    .join(', ');
  return {
    id: `seed:${candidate.filePath}:${candidate.symbol}`,
    category: 'regression',
    statement:
      candidate.survivingReferences.length > 0
        ? `${candidate.symbol} (removed from ${candidate.filePath}) still has surviving references outside the diff: ${refs}.`
        : `${candidate.symbol} (removed from ${candidate.filePath}) may still be referenced outside the diff.`,
    // No fine-grained hunk id is available from the preamble at this symbol's
    // granularity — the file path stands in for it.
    targetHunks: [candidate.filePath],
    materials: {
      symbols: [candidate.symbol],
      decisionIds: [],
      files: [candidate.filePath, ...candidate.survivingReferences.map((r) => r.path)],
    },
    killCriteria: `${candidate.symbol} has no remaining callers/importers outside the diff — the surviving references above were dead code, transitively removed too, or false-positive text matches.`,
  };
}

/**
 * Render the (fenced) prompt body for a fresh plan over the whole preamble.
 *
 * Ordered per long-context prompting guidance: the longform data (the
 * truncated diff) leads, the structured signals follow, and the ask comes
 * last — placing the query after the data measurably improves quality on
 * data-rich prompts. XML section tags keep the parts unambiguous.
 */
function buildFreshPrompt(preamble: ReviewPreamble): string {
  const parts: string[] = [];
  const { text: diffText } = truncateToTokens(
    preamble.strippedDiff,
    MAX_DIFF_TOKENS,
    'the PR diff',
  );
  parts.push(`<pr_diff>\n${wrapUntrusted(diffText, 'the PR diff')}\n</pr_diff>`);
  const signals: string[] = [`Diff risk (graph-reported): ${preamble.risk}`];
  if (preamble.changedExportedSymbols.length > 0) {
    signals.push(
      `Changed exported symbols: ${preamble.changedExportedSymbols.map((s) => s.name).join(', ')}`,
    );
  }
  if (preamble.affectedProcesses.length > 0) {
    signals.push(`Affected processes: ${preamble.affectedProcesses.map((p) => p.name).join(', ')}`);
  }
  parts.push(`<graph_signals>\n${signals.join('\n')}\n</graph_signals>`);
  if (preamble.candidateDecisions.length > 0) {
    parts.push(
      `<candidate_decisions>\nCandidate decisions (possibly relevant to drift):\n${preamble.candidateDecisions.map((d) => `- [${d.id}] ${d.title}: ${d.rationale}`).join('\n')}\n</candidate_decisions>`,
    );
  }
  parts.push(
    `<file_changes>\nPer-file change summary (whole diff):\n${preamble.fileChanges.map((f) => `- ${f.gist} (+${f.additions}/-${f.deletions})`).join('\n')}\n</file_changes>`,
  );
  if (preamble.strippedPaths.length > 0) {
    parts.push(
      `${preamble.strippedPaths.length} file(s) were not reviewed (lockfiles/generated): ${preamble.strippedPaths.join(', ')}`,
    );
  }
  parts.push(
    'Given the preamble above, propose the falsifiable hypotheses this diff warrants ' +
      '(or an empty list if nothing meets the bar).',
  );
  return parts.join('\n\n');
}

/** Render the (fenced) prompt body for a supplementary re-plan. */
function buildSupplementPrompt(preamble: ReviewPreamble, supplement: PlanSupplement): string {
  const parts: string[] = [];
  parts.push(
    `Supplementary re-plan: propose at most ${SUPPLEMENT_MAX_NEW_HYPOTHESES} NEW hypotheses. Do not repeat any hypothesis already listed below.`,
  );
  parts.push(
    `Already-planned hypotheses:\n${
      supplement.existingHypotheses.length > 0
        ? supplement.existingHypotheses.map((h) => `- [${h.id}] ${h.statement}`).join('\n')
        : '(none)'
    }`,
  );
  parts.push(
    `Concerns investigators surfaced outside their assigned scope:\n${wrapUntrusted(supplement.concerns.join('\n') || '(none)', 'surfaced concerns')}`,
  );
  parts.push('Per-file change summary (whole diff), for context:');
  parts.push(
    preamble.fileChanges.map((f) => `- ${f.gist} (+${f.additions}/-${f.deletions})`).join('\n'),
  );
  return parts.join('\n\n');
}

/**
 * Plan a review: one judge-tier structured call, plus the seeded-candidate and
 * cap rules enforced in code (see the module doc comment).
 */
export async function planReview(
  input: PlanReviewInput,
  deps: PlanReviewDeps,
): Promise<ReviewPlan> {
  // `output: 'array'` against the single-hypothesis schema (rather than
  // `reviewPlanSchema` itself, which caps at 8) — the model may propose more
  // than fit; truncation to 8 happens below, in code, not as an SDK-level
  // rejection that would throw the whole call away.
  //
  // Defensive default: if the call itself fails (network error, or the model
  // exhausts its output-token budget on reasoning and returns no parseable
  // object — `generateObject` throws `NoObjectGeneratedError` for that case),
  // treat it as a zero-hypothesis model turn rather than crashing the whole
  // review. Fresh-plan callers still get every `preSeededCandidates` hypothesis
  // (seeding happens below, unconditionally); supplement callers still get
  // their existing plan back unchanged. Same failure-isolation stance as
  // `verifyFindings` in `verify.ts`: an LLM-call outage is infrastructure
  // failure, not grounds for failing the review outright.
  let object: Hypothesis[];
  try {
    ({ object } = await generateObject({
      model: deps.getModel(deps.tier ?? 'judge', { ...deps.attribution, stage: 'plan' }),
      schema: hypothesisSchema,
      output: 'array',
      system: input.systemPrompt,
      prompt: input.supplement
        ? buildSupplementPrompt(input.preamble, input.supplement)
        : buildFreshPrompt(input.preamble),
      maxOutputTokens: deps.maxTokens ?? DEFAULT_PLAN_MAX_TOKENS,
      maxRetries: DEFAULT_MODEL_MAX_RETRIES,
    }));
  } catch {
    object = [];
  }

  const existingKeys = new Set(
    (input.supplement?.existingHypotheses ?? []).map((h) => dedupeKey(h)),
  );

  // Seeded hypotheses are always present — inject/merge, deduped against
  // whatever the model (and, in supplement mode, the prior plan) already has.
  const seeded = input.supplement ? [] : input.preamble.preSeededCandidates.map(seedHypothesis);
  const seededKeys = new Set(seeded.map((h) => dedupeKey(h)));

  const modelHypotheses = object.filter((h) => {
    const key = dedupeKey(h);
    return !seededKeys.has(key) && !existingKeys.has(key);
  });

  if (input.supplement) {
    // Supplement mode: cap model-generated additions at 3, dedupe within
    // themselves too (a repeated model suggestion collapses to one).
    const seen = new Set<string>();
    const capped: Hypothesis[] = [];
    for (const h of modelHypotheses) {
      const key = dedupeKey(h);
      if (seen.has(key)) continue;
      seen.add(key);
      capped.push(h);
      if (capped.length >= SUPPLEMENT_MAX_NEW_HYPOTHESES) break;
    }
    return reviewPlanSchema.parse({ hypotheses: capped });
  }

  // Fresh plan: seeded hypotheses are never dropped; model-generated extras
  // are truncated to fit the 8-hypothesis cap.
  const dedupedModel: Hypothesis[] = [];
  const seenModel = new Set<string>(seededKeys);
  for (const h of modelHypotheses) {
    const key = dedupeKey(h);
    if (seenModel.has(key)) continue;
    seenModel.add(key);
    dedupedModel.push(h);
  }
  const room = Math.max(0, 8 - seeded.length);
  // Seeded hypotheses take priority; the final slice(0, 8) is a safety net for
  // the pathological case of more than 8 seeded candidates in one diff (the
  // schema's max(8) would otherwise reject the plan outright).
  const hypotheses = [...seeded, ...dedupedModel.slice(0, room)].slice(0, 8);
  return reviewPlanSchema.parse({ hypotheses });
}
