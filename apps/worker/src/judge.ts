/**
 * The decision judge — a second opinion over the candidates the miner produced,
 * run once per index before anything is persisted.
 *
 * ## Why a second call rather than a better prompt
 *
 * The miner emitted candidates that were *verbatim REJECT examples in its own
 * prompt*. That is an instruction-following failure under load, not a knowledge
 * gap: asked the same question in isolation, with no extraction to do at the same
 * time, the **same model** rejects them. Measured on 25 hand-labelled candidates,
 * a judge pass on the `classification` tier took precision from 48% to 100% while
 * losing none of the 12 real rules.
 *
 * ## Why the cheap tier, with thinking
 *
 * The judge runs on `classification` (Haiku) with an explicit extended-thinking
 * budget, not on `judge` (Sonnet). On the tently index the Sonnet judge cost
 * $0.40 of a $0.64 run — 64%, more than the mining it filters — and roughly two
 * thirds of its output tokens were reasoning rather than verdicts.
 *
 * The labelled eval could not separate the two tiers. What it *did* show is that
 * plain Haiku, with no reasoning at all, inverted on a boundary the eval set did
 * not cover: it rejected "do not depend on external database services" as
 * "describes the product's architectural choice" — a dependency one-way door,
 * and a KEEP example in the miner's own prompt — while keeping two architecture
 * restatements via the exact "constrains every future module" rationalisation
 * the prompt warns about. The thinking budget is the compensation for that: the
 * failure was a snap judgment on a genuinely confusable case, which is what
 * reasoning tokens buy. If it reappears, the answer is the `judge` tier, not a
 * bigger budget.
 *
 * `tier` stays an argument so an eval can pin either side of that comparison.
 *
 * ## Shape
 *
 * Judges **titles** rather than re-reading sources: every junk candidate in the
 * measured set was identifiable as junk from its title alone, and feeding source
 * excerpts multiplies cost roughly 14x for judgment that does not need them.
 *
 * Work is split into batches of {@link JUDGE_BATCH_SIZE}. A single call over
 * every candidate is what a 21-candidate repo makes look fine and a 150-candidate
 * repo breaks: the verdict list outgrows the output cap, the response truncates
 * (`finishReason: "length"`), `generateObject` fails schema validation, and the
 * whole precision pass is lost — silently, because the failure path keeps every
 * candidate. Batching bounds the output per call so the size of the repo cannot
 * decide whether the judge runs at all.
 *
 * Each batch also fails independently. One bad call costs that batch's filtering,
 * not the run's.
 *
 * The judge only ever **removes** candidates and corrects their enforcement
 * class. It cannot add one back, so a decision the miner never proposed stays
 * missing — this is a precision tool, not a recall one.
 *
 * Failure is non-fatal by design: a judge that errors, times out, or returns a
 * malformed object leaves the candidate list untouched rather than failing the
 * index. Losing the precision pass is bad; losing the whole mine is worse.
 */
import type { CallAttribution, DecisionEnforcement, ModelTier } from '@repo/core';
import type { GetModel } from '@repo/llm';
import { DEFAULT_MODEL_MAX_RETRIES } from '@repo/reviewer';
import { generateObject } from 'ai';
import { z } from 'zod';
import { chunk, mapLimit } from './concurrency.js';
import type { MinedDecision } from './indexer.js';
import { redactError } from './redact.js';

/**
 * Candidates judged per call. A verdict is ~40 output tokens, so 25 lands near
 * 1k of actual verdicts — small enough that the model is not tracking a hundred
 * items at once, and measured to judge identically to batches of 10 or 5 while
 * re-sending the system prompt a third as often.
 */
export const JUDGE_BATCH_SIZE = 25;

/** Batches in flight at once. Mirrors the miner's extraction concurrency. */
const JUDGE_CONCURRENCY = 4;

/**
 * Output-token ceiling per batch.
 *
 * The verdicts themselves are the small half — ~1k for a full batch. The cap has
 * to cover **reasoning tokens too**: this tier runs with `reasoningEffort:
 * medium`, and on Anthropic models thinking is billed and counted as output, so
 * it draws down the same budget before the first verdict is emitted. Twenty-five
 * independent keep-or-reject judgments is exactly the shape that spends a lot of
 * it.
 *
 * Truncation here is expensive and quiet: the response stops mid-JSON
 * (`finishReason: "length"`), `generateObject` fails validation, and the batch
 * falls through to the keep-everything path — the precision pass is lost without
 * anything looking broken. 8k buys headroom against that for the cost of nothing
 * at all, since unused output tokens are not billed.
 */
const JUDGE_MAX_TOKENS = 8_000;

/**
 * Extended-thinking budget per judge call, sent as OpenRouter's
 * `reasoning.max_tokens` (which Anthropic receives as `thinking.budget_tokens`).
 *
 * Haiku 4.5 takes a **budget**, not an effort level — it rejects
 * `reasoning.effort` outright, which is why the `classification` tier pins
 * `reasoningEffort: null` and this is set per call instead of in tier config.
 * Setting it here also keeps it off the miner: the 61 extraction calls share
 * this tier and send no reasoning param, so a repo-sized index does not pay for
 * thinking on every source.
 *
 * 4k against the 8k output cap leaves ~4k for verdicts, which need ~1.5k for a
 * full batch. Sized from the Sonnet run it replaces: ~2.6k reasoning tokens per
 * 25-candidate batch at `medium` effort, rounded up because Haiku is the weaker
 * model and this is the call that has to tell a rule from a description.
 */
const JUDGE_REASONING_MAX_TOKENS = 4_000;

// No temperature is set here on purpose, so the `classification` tier's pinned 0
// applies (the cost middleware only fills in the tier default when the caller
// set none). The direct Anthropic API refuses a modified temperature alongside
// extended thinking, which would have forced 1 and cost the reproducibility the
// pin exists for — but that is not true of this path: probed against OpenRouter,
// `temperature: 0` with a reasoning budget is accepted and still returns
// non-zero `reasoning_tokens`. Verify that again before pointing this at a
// provider other than OpenRouter.

const verdictSchema = z.object({
  verdicts: z
    .array(
      z.object({
        id: z.number(),
        verdict: z.enum(['KEEP', 'REJECT']),
        enforcement: z.enum(['BLOCKING', 'ADVISORY']).default('ADVISORY'),
        reason: z.string().default(''),
      }),
    )
    .default([]),
});

/** Render the candidate list the judge sees: title, rationale, and source path. */
export function renderCandidates(candidates: MinedDecision[]): string {
  return candidates
    .map((c, i) => {
      const rationale = c.rationale.trim();
      return [
        `## Candidate ${i + 1}`,
        `Source: ${c.provenance.label ?? c.provenance.ref ?? c.provenance.kind}`,
        `Title: ${c.title}`,
        rationale ? `Rationale: ${rationale}` : 'Rationale: (none)',
      ].join('\n');
    })
    .join('\n\n');
}

/**
 * Judge `candidates`, returning the survivors with corrected enforcement.
 *
 * A candidate the judge returns no verdict for is **kept** — silence is not a
 * rejection, and dropping on a missing verdict would let a truncated response
 * quietly empty the store.
 */
export async function judgeDecisions(args: {
  getModel: GetModel;
  systemPrompt: string;
  candidates: MinedDecision[];
  attribution?: CallAttribution;
  /**
   * Which model tier judges. Defaults to `classification` (Haiku + an explicit
   * thinking budget); see the module docstring for why the cheap tier.
   */
  tier?: ModelTier;
}): Promise<MinedDecision[]> {
  const { getModel, systemPrompt, candidates, attribution } = args;
  const tier = args.tier ?? 'classification';
  if (candidates.length === 0) return [];

  const batches = chunk(candidates, JUDGE_BATCH_SIZE);
  const judged = await mapLimit(batches, JUDGE_CONCURRENCY, (batch) =>
    judgeBatch({ getModel, systemPrompt, batch, attribution, tier }),
  );

  const kept = judged.flatMap((b) => b.kept);
  const rejected = judged.reduce((n, b) => n + b.rejected, 0);
  const reclassified = judged.reduce((n, b) => n + b.reclassified, 0);
  const failed = judged.filter((b) => b.failed).length;

  console.log(
    `[worker] decision judge (${tier}, ${batches.length} batch(es)): kept ${kept.length}/${candidates.length}, rejected ${rejected}, reclassified enforcement on ${reclassified}${
      failed > 0 ? `, ${failed} batch(es) failed and were kept unjudged` : ''
    }`,
  );
  return kept;
}

interface BatchResult {
  kept: MinedDecision[];
  rejected: number;
  reclassified: number;
  failed: boolean;
}

/**
 * Judge one batch. Ids are 1-based **within the batch**, so the model never sees
 * an offset it has to reason about and a truncated batch cannot corrupt another.
 */
async function judgeBatch(args: {
  getModel: GetModel;
  systemPrompt: string;
  batch: MinedDecision[];
  attribution?: CallAttribution;
  tier: ModelTier;
}): Promise<BatchResult> {
  const { getModel, systemPrompt, batch, attribution, tier } = args;

  let verdicts: z.infer<typeof verdictSchema>['verdicts'];
  try {
    const { object } = await generateObject({
      model: getModel(tier, { ...attribution, operation: 'mine-judge' }),
      schema: verdictSchema,
      system: systemPrompt,
      prompt: renderCandidates(batch),
      maxOutputTokens: JUDGE_MAX_TOKENS,
      providerOptions: {
        openrouter: { reasoning: { max_tokens: JUDGE_REASONING_MAX_TOKENS } },
      },
      // One call decides this batch's precision — losing it to a transient
      // socket reset would ship its candidates unjudged.
      maxRetries: DEFAULT_MODEL_MAX_RETRIES,
    });
    verdicts = object.verdicts;
  } catch (err) {
    // Keep this batch rather than failing the index. Losing the precision pass
    // on 25 candidates is bad; losing the whole mine is worse.
    console.warn(
      `[worker] decision judge: batch of ${batch.length} failed; keeping unjudged: ${redactError(err)}`,
    );
    return { kept: batch, rejected: 0, reclassified: 0, failed: true };
  }

  const byId = new Map(verdicts.map((v) => [v.id, v]));
  const kept: MinedDecision[] = [];
  let rejected = 0;
  let reclassified = 0;

  for (const [i, candidate] of batch.entries()) {
    const verdict = byId.get(i + 1);
    if (verdict?.verdict === 'REJECT') {
      rejected += 1;
      continue;
    }
    // Enforcement is a pure judgment call and the miner was measured to get it
    // wrong — it marked 3 of 4 CI rules BLOCKING against its own instructions,
    // and both judge tiers corrected all of them.
    const enforcement: DecisionEnforcement = verdict?.enforcement ?? candidate.enforcement;
    if (enforcement !== candidate.enforcement) reclassified += 1;
    kept.push(enforcement === candidate.enforcement ? candidate : { ...candidate, enforcement });
  }

  return { kept, rejected, reclassified, failed: false };
}
