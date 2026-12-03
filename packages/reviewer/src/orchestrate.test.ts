import type { ModelTier } from '@repo/core';
import type { LanguageModel } from 'ai';
import { describe, expect, it } from 'vitest';
import {
  FakeCodeGraph,
  FakeWorkspace,
  arrayTurn,
  fakePreamble,
  makeScriptedGetModel,
  objectTurn,
} from './__test-support__/fake-model.js';
import { runOrchestratedReview } from './orchestrate.js';
import type { GetModel } from './reviewer.js';

const HYPOTHESIS = {
  id: 'h1',
  category: 'regression' as const,
  statement: 'buildRouter still calls loadConfig with the old signature',
  targetHunks: ['pkg/router.ts'],
  materials: { symbols: ['buildRouter'], decisionIds: [], files: ['pkg/router.ts'] },
  killCriteria: 'buildRouter has no remaining callers of the old signature',
};

const FINDING = {
  category: 'REGRESSION' as const,
  severity: 'HIGH' as const,
  confidence: 0.9,
  title: 'buildRouter breaks after loadConfig signature change',
  body: 'buildRouter calls loadConfig(a) but the new signature requires (a, b).',
  location: { path: 'pkg/router.ts', line: 5 },
  impactedSymbolUids: [],
  evidence: [{ path: 'pkg/router.ts', startLine: 5, quote: 'loadConfig(a)' }],
};

const prompts = {
  plan: 'PLAN',
  investigate: 'INVESTIGATE',
  synthesize: 'SYNTHESIZE',
  verify: 'VERIFY',
};

/** A scripted verify turn that upholds whatever finding it's given. */
const UPHOLD_VERIFY_TURN = objectTurn({
  verdict: 'uphold',
  confidence: 0.9,
  reason: 'evidence and hunk both back the claim',
});
/** A scripted verify turn that rejects whatever finding it's given. */
const REJECT_VERIFY_TURN = objectTurn({
  verdict: 'reject',
  confidence: 0.1,
  reason: 'evidence does not actually show the break',
});

// The evidence gate (post-synthesis, wired into `runOrchestratedReview`) reads
// the actual file content, so any test expecting `FINDING` to survive needs a
// workspace whose file text contains its evidence quote.
const workspaceWithRouterFile = () =>
  new FakeWorkspace({ 'pkg/router.ts': 'function buildRouter() {\n  loadConfig(a);\n}\n' });

describe('runOrchestratedReview', () => {
  it('short-circuits with no investigator or synthesis calls when the plan is empty', async () => {
    // Acceptance test 5.
    const { getModel, tiers } = makeScriptedGetModel([arrayTurn([])]);

    const result = await runOrchestratedReview(
      { preamble: fakePreamble(), prompts },
      { getModel, codeGraph: new FakeCodeGraph(), workspace: new FakeWorkspace() },
    );

    expect(result).toEqual({
      findings: [],
      plan: { hypotheses: [] },
      packets: [],
      investigatorRuns: [],
      budgetEvents: [],
      tokensUsed: 0,
    });
    // Only the one planning call happened — no investigator, no synthesis.
    expect(tiers).toEqual(['judge']);
  });

  it('re-plans exactly once when a packet surfaces a concern', async () => {
    // Acceptance test 4: assert planReview is called twice, never a third time,
    // even though the supplementary round's own packets (there are none here,
    // since the supplement plan is empty) could in principle surface more.
    const { getModel, attributions } = makeScriptedGetModel([
      arrayTurn([HYPOTHESIS]), // initial plan
      { finish: 'stop' }, // investigator gathering loop: concludes without tools
      objectTurn({
        hypothesisId: 'h1',
        verdict: 'confirmed',
        confidence: 0.9,
        evidence: [{ path: 'pkg/router.ts', startLine: 5, quote: 'loadConfig(a)' }],
        reasoning: 'buildRouter still calls the old signature.',
        surfacedConcerns: [
          'pkg/other.ts nearby also changed and looks unrelated to this hypothesis',
        ],
      }),
      arrayTurn([]), // supplementary re-plan: no new hypotheses
      arrayTurn([FINDING]), // synthesize
      UPHOLD_VERIFY_TURN, // verify: uphold the one surviving finding
    ]);

    const result = await runOrchestratedReview(
      { preamble: fakePreamble(), prompts },
      { getModel, codeGraph: new FakeCodeGraph(), workspace: workspaceWithRouterFile() },
    );

    const planCalls = attributions.filter((a) => a?.stage === 'plan').length;
    expect(planCalls).toBe(2);
    expect(result.findings).toHaveLength(1);
    expect(result.packets).toHaveLength(1);
    expect(result.plan.hypotheses).toHaveLength(1);
  });

  it('degrades a rejected investigator to an uncertain packet instead of crashing the review', async () => {
    const { getModel: planAndSynthGetModel } = makeScriptedGetModel([
      arrayTurn([HYPOTHESIS]),
      arrayTurn([]), // synthesize: nothing to report given an uncertain packet
    ]);
    let planCalls = 0;
    let synthCalls = 0;
    const getModel: GetModel = (tier: ModelTier, attribution) => {
      if (tier === 'classification') {
        // Every investigator call fails outright.
        return {
          specificationVersion: 'v4',
          provider: 'mock',
          modelId: 'mock',
          supportedUrls: {},
          async doGenerate() {
            throw new Error('model unavailable');
          },
          async doStream() {
            throw new Error('not used');
          },
        } as unknown as LanguageModel;
      }
      if (attribution?.stage === 'plan') planCalls += 1;
      if (attribution?.stage === 'synthesize') synthCalls += 1;
      return planAndSynthGetModel(tier, attribution);
    };

    const result = await runOrchestratedReview(
      { preamble: fakePreamble(), prompts },
      { getModel, codeGraph: new FakeCodeGraph(), workspace: new FakeWorkspace() },
    );

    expect(planCalls).toBe(1);
    expect(synthCalls).toBe(1);
    expect(result.packets).toHaveLength(1);
    expect(result.packets[0]!.verdict).toBe('uncertain');
    expect(result.packets[0]!.confidence).toBe(0);
    expect(result.packets[0]!.reasoning).toContain('investigator failed');
    expect(result.findings).toEqual([]);
  });

  it('runs the full plan → investigate → synthesize flow with no concerns and one plan call', async () => {
    const { getModel, tiers, attributions } = makeScriptedGetModel([
      arrayTurn([HYPOTHESIS]),
      { finish: 'stop' },
      objectTurn({
        hypothesisId: 'h1',
        verdict: 'confirmed',
        confidence: 0.95,
        evidence: [{ path: 'pkg/router.ts', startLine: 5, quote: 'loadConfig(a)' }],
        reasoning: 'buildRouter still calls the old signature.',
        surfacedConcerns: [],
      }),
      arrayTurn([FINDING]),
      UPHOLD_VERIFY_TURN, // verify: uphold the one surviving finding
    ]);

    const result = await runOrchestratedReview(
      { preamble: fakePreamble(), prompts },
      { getModel, codeGraph: new FakeCodeGraph(), workspace: workspaceWithRouterFile() },
    );

    expect(result.findings).toHaveLength(1);
    expect(result.investigatorRuns).toEqual([{ hypothesisId: 'h1', turns: 1, toolCallLog: [] }]);
    expect(attributions.filter((a) => a?.stage === 'plan')).toHaveLength(1);
    expect(tiers.filter((t) => t === 'classification')).toHaveLength(2); // gathering + forced final call
    // The default global token budget is never tripped by a fake model reporting zero usage.
    expect(result.tokensUsed).toBe(0);
    expect(result.budgetEvents).toEqual([]);
  });

  it('skips every investigator once the global token budget is exhausted, but still synthesizes', async () => {
    // Layer 4: `globalTokenBudget: 0` means the check before the very first
    // investigator batch already trips, so no investigator model call
    // happens at all — only the plan and synthesize calls below run.
    const { getModel } = makeScriptedGetModel([
      arrayTurn([HYPOTHESIS]), // plan
      arrayTurn([FINDING]), // synthesize
      UPHOLD_VERIFY_TURN, // verify: uphold the one surviving finding
    ]);

    const result = await runOrchestratedReview(
      { preamble: fakePreamble(), prompts },
      {
        getModel,
        codeGraph: new FakeCodeGraph(),
        workspace: workspaceWithRouterFile(),
        globalTokenBudget: 0,
      },
    );

    expect(result.packets).toHaveLength(1);
    expect(result.packets[0]).toEqual({
      hypothesisId: 'h1',
      verdict: 'uncertain',
      confidence: 0,
      evidence: [],
      reasoning: 'skipped: global review token budget exhausted',
      surfacedConcerns: [],
    });
    expect(result.tokensUsed).toBe(0);
    expect(result.budgetEvents).toContainEqual({
      type: 'global_budget_exhausted',
      stage: 'investigate:h1',
    });
    // The review still proceeds to synthesize and return, never aborting.
    expect(result.findings).toHaveLength(1);
  });

  it('drops a synthesized finding whose cited quote is not in the reviewed code', async () => {
    // The mechanical evidence gate runs post-synthesis: a workspace whose file
    // content does NOT contain the finding's quote must not survive.
    const { getModel } = makeScriptedGetModel([
      arrayTurn([HYPOTHESIS]),
      { finish: 'stop' },
      objectTurn({
        hypothesisId: 'h1',
        verdict: 'confirmed',
        confidence: 0.95,
        evidence: [{ path: 'pkg/router.ts', startLine: 5, quote: 'loadConfig(a)' }],
        reasoning: 'buildRouter still calls the old signature.',
        surfacedConcerns: [],
      }),
      arrayTurn([FINDING]),
    ]);
    const workspace = new FakeWorkspace({
      'pkg/router.ts': 'function buildRouter() {\n  somethingUnrelated();\n}\n',
    });

    const result = await runOrchestratedReview(
      { preamble: fakePreamble(), prompts },
      { getModel, codeGraph: new FakeCodeGraph(), workspace },
    );

    expect(result.findings).toEqual([]);
    expect(result.budgetEvents).toContainEqual({ type: 'evidence_gate_failed', stage: null });
  });

  it('runs a batch’s first hypothesis to completion before firing the rest, so later ones can reuse its prompt cache', async () => {
    // Regression test: every investigator's first call shares an identical
    // system prompt (and often a large identical fileChanges block), so it's
    // cacheable — but two separate live runs showed every hypothesis's first
    // call landing with zero cached tokens: parallel dispatch (and later, a
    // fixed per-index stagger) both fired h2/h3/h4 before h1's own call had
    // actually finished writing its cache. The batch's first hypothesis must
    // now run alone, in full, before the rest of the batch fires — proven
    // here by h1's gathering + final calls landing strictly before h2's.
    const HYPOTHESIS_2 = {
      id: 'h2',
      category: 'regression' as const,
      statement: 'a second, unrelated hypothesis about a different file entirely',
      targetHunks: [],
      materials: { symbols: [], decisionIds: [], files: [] },
      killCriteria: 'n/a',
    };
    const { getModel, calls } = makeScriptedGetModel([
      arrayTurn([HYPOTHESIS, HYPOTHESIS_2]), // plan
      { finish: 'stop' }, // h1 gathering
      objectTurn({
        hypothesisId: 'h1',
        verdict: 'refuted',
        confidence: 0.9,
        evidence: [{ path: 'pkg/router.ts', startLine: 1, quote: 'x' }],
        reasoning: 'n/a',
        surfacedConcerns: [],
      }),
      { finish: 'stop' }, // h2 gathering
      objectTurn({
        hypothesisId: 'h2',
        verdict: 'refuted',
        confidence: 0.9,
        evidence: [{ path: 'pkg/router.ts', startLine: 1, quote: 'x' }],
        reasoning: 'n/a',
        surfacedConcerns: [],
      }),
      arrayTurn([]), // synthesize: nothing confirmed
    ]);

    await runOrchestratedReview(
      { preamble: fakePreamble(), prompts },
      { getModel, codeGraph: new FakeCodeGraph(), workspace: new FakeWorkspace() },
    );

    // calls[0] is plan. h1 runs alone to completion first, so its gathering +
    // final calls (calls[1], calls[2]) must both land before h2's
    // (calls[3], calls[4]) — proven by which hypothesis's statement appears
    // in each call's prompt.
    const promptAt = (i: number) => JSON.stringify(calls[i]?.prompt ?? '');
    expect(promptAt(1)).toContain(HYPOTHESIS.statement);
    expect(promptAt(2)).toContain(HYPOTHESIS.statement);
    expect(promptAt(3)).toContain(HYPOTHESIS_2.statement);
    expect(promptAt(4)).toContain(HYPOTHESIS_2.statement);
  });

  it('drops a finding the clean-context verifier rejects, and records a tagged event', async () => {
    // The finding survives synthesis and the mechanical evidence gate (the
    // workspace's file text contains its quote), but the verifier rejects it —
    // it must not appear in the final findings, and the event must be tagged
    // `stage: 'verify'` like the gate's events are tagged `stage: null`.
    const { getModel } = makeScriptedGetModel([
      arrayTurn([HYPOTHESIS]),
      { finish: 'stop' },
      objectTurn({
        hypothesisId: 'h1',
        verdict: 'confirmed',
        confidence: 0.95,
        evidence: [{ path: 'pkg/router.ts', startLine: 5, quote: 'loadConfig(a)' }],
        reasoning: 'buildRouter still calls the old signature.',
        surfacedConcerns: [],
      }),
      arrayTurn([FINDING]), // synthesize
      REJECT_VERIFY_TURN, // verify: reject the one surviving finding
    ]);

    const result = await runOrchestratedReview(
      { preamble: fakePreamble(), prompts },
      { getModel, codeGraph: new FakeCodeGraph(), workspace: workspaceWithRouterFile() },
    );

    expect(result.findings).toEqual([]);
    expect(result.budgetEvents).toContainEqual({ type: 'verify_rejected', stage: 'verify' });
  });
});
