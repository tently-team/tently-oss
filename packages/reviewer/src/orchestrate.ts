/**
 * `runOrchestratedReview` — ties `planReview` (`plan.ts`), `investigate`
 * (`investigate.ts`), `synthesize` (`synthesize.ts`), the mechanical evidence
 * gate (`evidence-gate.ts`), and the clean-context verify pass (`verify.ts`)
 * into one pure, deterministic-under-a-fake-model pipeline: plan → investigate
 * (concurrent, budgeted) → an optional single re-plan round → synthesize →
 * evidence gate → verify.
 *
 * Pure and hexagonal like the rest of `@repo/reviewer`: only injected ports
 * (`GetModel`, `CodeGraph`, `WorkspaceReader`) and the already-built
 * `ReviewPreamble` (Stage A, built by the caller via `buildReviewPreamble`).
 * This is what lets `bench` replay the exact orchestrator against fixtures by
 * swapping the model/ports, the same way it replays `runReview` today.
 *
 * Failure isolation: a rejected investigator degrades to an `uncertain`
 * packet rather than crashing the whole review (`Promise.allSettled`, batched
 * to respect the concurrency limit). Self-consistency: a packet that comes
 * back `uncertain` with confidence in [0.4, 0.7] is genuinely ambiguous, so
 * that investigator gets two more fresh-context reruns and the majority
 * verdict wins. Re-plan: capped at exactly one supplementary round — if any
 * packet surfaces a concern outside its hypothesis's scope, `planReview` runs
 * once more (capped at 3 new hypotheses), those get investigated the same
 * way, and their packets join the rest before synthesis.
 *
 * Precision filter: after the mechanical evidence gate, every surviving
 * finding runs through `verifyFindings` — a fresh, narrow-context judge call
 * PER FINDING (never the plan, packets, trajectories, or full diff; see
 * `verify.ts`'s module doc comment for the full rationale) that independently
 * upholds or rejects it. A rejected finding is dropped before it's ever
 * returned; an upheld finding's `confidence` is replaced with the verifier's
 * own independent estimate.
 *
 * Layer 4 of the context-budget engine: a running `tokensUsed` ledger tracks
 * every investigator's actual token usage (`InvestigateResult.usage`) across
 * all three investigate stages (the initial round, self-consistency reruns,
 * and the re-plan round). It is checked before every investigator batch
 * (`investigateAll`'s `concurrency`-sized chunks) in all three; once it
 * reaches `globalTokenBudget`, every hypothesis still pending is skipped
 * (degraded to an `uncertain` packet) rather than launched, but the review
 * always still proceeds to synthesize and return. `planReview` and
 * `synthesize` are fixed, one-shot overhead per review (not sized by however
 * many hypotheses exist), so they are deliberately NOT counted against this
 * budget — only the investigator stage, whose cost scales with the plan, is.
 */
import type {
  CallAttribution,
  CodeGraph,
  EvidencePacket,
  Finding,
  Hypothesis,
  ReviewPlan,
  ReviewPreamble,
  WorkspaceReader,
} from '@repo/core';
import { applyEvidenceGate } from './evidence-gate.js';
import type { BudgetEvent, InvestigateResult } from './investigate.js';
import { investigate } from './investigate.js';
import { planReview } from './plan.js';
import type { GetModel } from './reviewer.js';
import { synthesize } from './synthesize.js';
import { verifyFindings } from './verify.js';

/** Default cap on investigators running at once. */
export const DEFAULT_INVESTIGATOR_CONCURRENCY = 4;

/** Confidence band an `uncertain` verdict must fall in to trigger self-consistency reruns. */
export const SELF_CONSISTENCY_CONFIDENCE_LOW = 0.4;
export const SELF_CONSISTENCY_CONFIDENCE_HIGH = 0.7;
/** Extra fresh-context reruns a self-consistency check performs (majority of 1 + this wins). */
export const SELF_CONSISTENCY_RERUNS = 2;
/** Default ceiling on total investigator input+output tokens spent across one whole review. */
export const DEFAULT_GLOBAL_TOKEN_BUDGET = 300_000;

/** The four role prompts, loaded by the worker from `prompts/*.md`. */
export interface OrchestratedReviewPrompts {
  plan: string;
  investigate: string;
  synthesize: string;
  verify: string;
}

export interface RunOrchestratedReviewInput {
  /** Stage A's deterministic assembly (`buildReviewPreamble`). */
  preamble: ReviewPreamble;
  prompts: OrchestratedReviewPrompts;
}

export interface RunOrchestratedReviewDeps {
  getModel: GetModel;
  codeGraph: CodeGraph;
  workspace: WorkspaceReader;
  attribution?: CallAttribution;
  /** Max investigators run concurrently. Defaults to `DEFAULT_INVESTIGATOR_CONCURRENCY`. */
  concurrency?: number;
  /** Ceiling on total investigator input+output tokens for one review. Defaults to `DEFAULT_GLOBAL_TOKEN_BUDGET`. */
  globalTokenBudget?: number;
}

/** Per-hypothesis loop metadata, for the Task 0 `summarizeReview` aggregation. */
export interface InvestigatorRunSummary {
  hypothesisId: string;
  /** Total assistant turns spent on this hypothesis, including self-consistency reruns. */
  turns: number;
  /** Tool names invoked across every run of this hypothesis, in call order per run. */
  toolCallLog: string[];
}

/**
 * One context-budget event tagged with the stage it happened in, e.g.
 * `investigate:h1`. Shape matches `ReviewSummaryInput.budgetEvents` (Task 0's
 * `summarizeReview`) so the worker can feed this array straight through.
 */
export interface StagedBudgetEvent {
  type: string;
  stage?: string | null;
}

export interface OrchestratedReviewResult {
  findings: Finding[];
  /** The final plan, including any supplementary re-plan hypotheses. */
  plan: ReviewPlan;
  packets: EvidencePacket[];
  investigatorRuns: InvestigatorRunSummary[];
  /** Every investigator's budget events, tagged by stage, plus orchestrator-level skips. */
  budgetEvents: StagedBudgetEvent[];
  /** Total investigator input+output tokens actually spent (layer 4's running ledger). */
  tokensUsed: number;
}

/** Mutable running total of investigator tokens spent, threaded through every investigate stage. */
interface TokenLedger {
  used: number;
}

/** A packet plus loop metadata for a hypothesis that could not be investigated. */
function degradedResult(hypothesis: Hypothesis, reason: unknown): InvestigateResult {
  const message = reason instanceof Error ? reason.message : String(reason);
  return {
    packet: {
      hypothesisId: hypothesis.id,
      verdict: 'uncertain',
      confidence: 0,
      evidence: [],
      reasoning: `investigator failed: ${message}`,
      surfacedConcerns: [],
    },
    turns: 0,
    toolCallLog: [],
    usage: { inputTokens: 0, outputTokens: 0 },
    budgetEvents: [{ type: 'investigator_failed' }],
  };
}

/** A packet plus loop metadata for a hypothesis skipped because the global token budget ran out. */
function skippedForBudget(hypothesis: Hypothesis): InvestigateResult {
  return {
    packet: {
      hypothesisId: hypothesis.id,
      verdict: 'uncertain',
      confidence: 0,
      evidence: [],
      reasoning: 'skipped: global review token budget exhausted',
      surfacedConcerns: [],
    },
    turns: 0,
    toolCallLog: [],
    usage: { inputTokens: 0, outputTokens: 0 },
    budgetEvents: [{ type: 'global_budget_exhausted' }],
  };
}

/**
 * Run `run` over every hypothesis, batched to respect `concurrency`, via
 * `Promise.allSettled` — a rejected investigator degrades rather than sinking
 * the batch or the review.
 *
 * Layer 4 of the context-budget engine: before launching each batch, checks
 * `ledger.used` against `globalTokenBudget`. Once the budget is exhausted,
 * every hypothesis from that point on (in this batch and every later one, in
 * this call and every later call sharing the same `ledger`) is degraded to
 * `skippedForBudget` instead of actually being run — the ledger persists
 * across the initial round, self-consistency reruns, and the re-plan round,
 * so once it trips, it stays tripped for the rest of the review.
 *
 * Every investigator's first call shares a long identical prefix (system
 * prompt + the common fileChanges/diff preamble); only the tail (hypothesis
 * statement, materials, decisions) diverges. Firing the whole batch via
 * `Promise.all`-style parallel dispatch races every request against the
 * first one's prompt-cache write, so none of them land it — confirmed live
 * (Langfuse traces `8b3e420e`, `05b3085a`): every hypothesis's first call
 * showed zero cached tokens even with an 800ms-per-index stagger, because
 * the first investigator's own call takes several seconds end-to-end and the
 * cache isn't reliably readable until it's actually written. So the batch's
 * first hypothesis runs alone, in full, before the rest fire concurrently —
 * that guarantees a byte-identical cached prefix is in place (not just a
 * best-effort delay) at the cost of one investigator's latency per batch,
 * not any follow-on cost.
 */
async function investigateAll(
  hypotheses: Hypothesis[],
  concurrency: number,
  globalTokenBudget: number,
  ledger: TokenLedger,
  run: (hypothesis: Hypothesis) => Promise<InvestigateResult>,
): Promise<InvestigateResult[]> {
  const results: InvestigateResult[] = [];
  for (let i = 0; i < hypotheses.length; i += concurrency) {
    const batch = hypotheses.slice(i, i + concurrency);
    if (ledger.used >= globalTokenBudget) {
      for (const hypothesis of batch) results.push(skippedForBudget(hypothesis));
      continue;
    }
    const [first, ...rest] = batch as [Hypothesis, ...Hypothesis[]];
    const settled = [
      ...(await Promise.allSettled([run(first)])),
      ...(rest.length > 0 ? await Promise.allSettled(rest.map((h) => run(h))) : []),
    ];
    for (let j = 0; j < settled.length; j++) {
      const outcome = settled[j]!;
      const hypothesis = batch[j]!;
      const result =
        outcome.status === 'fulfilled' ? outcome.value : degradedResult(hypothesis, outcome.reason);
      ledger.used += result.usage.inputTokens + result.usage.outputTokens;
      results.push(result);
    }
  }
  return results;
}

/** Majority verdict across a hypothesis's original run plus its self-consistency reruns. */
function resolveMajority(results: InvestigateResult[]): InvestigateResult {
  const byVerdict = new Map<EvidencePacket['verdict'], InvestigateResult[]>();
  for (const r of results) {
    const list = byVerdict.get(r.packet.verdict) ?? [];
    list.push(r);
    byVerdict.set(r.packet.verdict, list);
  }
  let majorityVerdict = results[0]!.packet.verdict;
  let majorityCount = 0;
  for (const [verdict, list] of byVerdict) {
    if (list.length > majorityCount) {
      majorityCount = list.length;
      majorityVerdict = verdict;
    }
  }
  const majorityGroup = byVerdict.get(majorityVerdict) ?? results;
  // Representative packet: highest confidence within the winning verdict group.
  const representative = majorityGroup.reduce((best, cur) =>
    cur.packet.confidence > best.packet.confidence ? cur : best,
  );
  return {
    packet: representative.packet,
    // The budget actually spent on this hypothesis is the sum across every rerun.
    turns: results.reduce((n, r) => n + r.turns, 0),
    toolCallLog: results.flatMap((r) => r.toolCallLog),
    usage: results.reduce(
      (acc, r) => ({
        inputTokens: acc.inputTokens + r.usage.inputTokens,
        outputTokens: acc.outputTokens + r.usage.outputTokens,
      }),
      { inputTokens: 0, outputTokens: 0 },
    ),
    budgetEvents: results.flatMap((r) => r.budgetEvents),
  };
}

/** True when a packet's verdict is ambiguous enough to warrant self-consistency reruns. */
function needsSelfConsistency(packet: EvidencePacket): boolean {
  return (
    packet.verdict === 'uncertain' &&
    packet.confidence >= SELF_CONSISTENCY_CONFIDENCE_LOW &&
    packet.confidence <= SELF_CONSISTENCY_CONFIDENCE_HIGH
  );
}

export async function runOrchestratedReview(
  input: RunOrchestratedReviewInput,
  deps: RunOrchestratedReviewDeps,
): Promise<OrchestratedReviewResult> {
  const concurrency = Math.max(1, deps.concurrency ?? DEFAULT_INVESTIGATOR_CONCURRENCY);
  const globalTokenBudget = deps.globalTokenBudget ?? DEFAULT_GLOBAL_TOKEN_BUDGET;
  const ledger: TokenLedger = { used: 0 };

  const runInvestigator = (hypothesis: Hypothesis): Promise<InvestigateResult> =>
    investigate(hypothesis, {
      getModel: deps.getModel,
      codeGraph: deps.codeGraph,
      workspace: deps.workspace,
      systemPrompt: input.prompts.investigate,
      fileChanges: input.preamble.fileChanges,
      decisions: input.preamble.candidateDecisions,
      attribution: deps.attribution,
    });

  // Plan and synthesize are fixed, one-shot overhead — not sized by however
  // many hypotheses exist — so they are deliberately not budgeted here; only
  // the investigator stage below counts against `globalTokenBudget`.
  const plan = await planReview(
    { preamble: input.preamble, systemPrompt: input.prompts.plan },
    { getModel: deps.getModel, attribution: deps.attribution },
  );

  // Zero hypotheses is a valid, common outcome — short-circuit before any
  // investigator or synthesis call.
  if (plan.hypotheses.length === 0) {
    return {
      findings: [],
      plan,
      packets: [],
      investigatorRuns: [],
      budgetEvents: [],
      tokensUsed: 0,
    };
  }

  let hypotheses = plan.hypotheses;
  let results = await investigateAll(
    hypotheses,
    concurrency,
    globalTokenBudget,
    ledger,
    runInvestigator,
  );

  // Self-consistency: genuinely ambiguous packets get two fresh-context
  // reruns; the majority verdict across all three replaces the original.
  const ambiguousIndexes = results
    .map((r, i) => (needsSelfConsistency(r.packet) ? i : -1))
    .filter((i) => i >= 0);
  if (ambiguousIndexes.length > 0) {
    const rerunHypotheses = ambiguousIndexes.flatMap((i) =>
      Array.from({ length: SELF_CONSISTENCY_RERUNS }, () => hypotheses[i]!),
    );
    const reruns = await investigateAll(
      rerunHypotheses,
      concurrency,
      globalTokenBudget,
      ledger,
      runInvestigator,
    );
    for (let k = 0; k < ambiguousIndexes.length; k++) {
      const index = ambiguousIndexes[k]!;
      const own = reruns.slice(k * SELF_CONSISTENCY_RERUNS, (k + 1) * SELF_CONSISTENCY_RERUNS);
      results[index] = resolveMajority([results[index]!, ...own]);
    }
  }

  // Re-plan, once: any surfaced concern triggers exactly one supplementary
  // round, capped at 3 new hypotheses, deduped against the existing plan.
  const concerns = results.flatMap((r) => r.packet.surfacedConcerns);
  let finalPlan: ReviewPlan = plan;
  if (concerns.length > 0) {
    const supplement = await planReview(
      {
        preamble: input.preamble,
        systemPrompt: input.prompts.plan,
        supplement: { existingHypotheses: hypotheses, concerns },
      },
      { getModel: deps.getModel, attribution: deps.attribution },
    );
    if (supplement.hypotheses.length > 0) {
      const existingIds = new Set(hypotheses.map((h) => h.id));
      const newHypotheses = supplement.hypotheses.map((h, i) =>
        existingIds.has(h.id) ? { ...h, id: `${h.id}-supplement-${i}` } : h,
      );
      const newResults = await investigateAll(
        newHypotheses,
        concurrency,
        globalTokenBudget,
        ledger,
        runInvestigator,
      );
      hypotheses = [...hypotheses, ...newHypotheses];
      results = [...results, ...newResults];
    }
    finalPlan = { hypotheses };
  }

  const findings = await synthesize(
    {
      plan: finalPlan,
      packets: results.map((r) => r.packet),
      systemPrompt: input.prompts.synthesize,
    },
    { getModel: deps.getModel, attribution: deps.attribution },
  );

  // Mechanical evidence gate: drop any synthesized finding whose cited quotes
  // don't literally exist in the reviewed code. Post-synthesis, pre-return —
  // orchestrated-path only (see `evidence-gate.ts`'s scoping note).
  const gated = await applyEvidenceGate(findings, { workspace: deps.workspace });

  // Clean-context verify: one fresh, narrow-context judge call per surviving
  // finding, independently upholding or rejecting it (see `verify.ts`). This
  // is the last step before findings are returned to the caller for posting.
  const verified = await verifyFindings(
    { findings: gated.findings, preamble: input.preamble, systemPrompt: input.prompts.verify },
    { getModel: deps.getModel, attribution: deps.attribution },
  );

  const budgetEvents: StagedBudgetEvent[] = [
    ...results.flatMap((r) =>
      r.budgetEvents.map((e) => ({ type: e.type, stage: `investigate:${r.packet.hypothesisId}` })),
    ),
    // The gate is a mechanical post-check, not an LLM stage, so it's tagged `stage: null`.
    ...gated.events.map((e) => ({ type: e.type, stage: null })),
    ...verified.events.map((e) => ({ type: e.type, stage: 'verify' as const })),
  ];

  return {
    findings: verified.findings,
    plan: finalPlan,
    packets: results.map((r) => r.packet),
    investigatorRuns: results.map((r) => ({
      hypothesisId: r.packet.hypothesisId,
      turns: r.turns,
      toolCallLog: r.toolCallLog,
    })),
    budgetEvents,
    tokensUsed: ledger.used,
  };
}
