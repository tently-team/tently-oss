import { ContextBudgetExceeded } from '@repo/core';
import type { Hypothesis, PreambleFileChange } from '@repo/core';
import { describe, expect, it } from 'vitest';
import {
  FakeCodeGraph,
  FakeWorkspace,
  makeScriptedGetModel,
  objectTurn,
  toolTurn,
} from './__test-support__/fake-model.js';
import { DEFAULT_MAX_TURNS, INVESTIGATOR_TOOL_NAMES, investigate } from './investigate.js';
import { DEFAULT_MODEL_MAX_RETRIES } from './reviewer.js';

/** A representative `ContextBudgetExceeded`, as `@repo/llm`'s `buildLanguageModel` would throw. */
function budgetError(): ContextBudgetExceeded {
  return new ContextBudgetExceeded({
    estimatedInputTokens: 100_000,
    maxOutputTokens: 4096,
    contextLimit: 100_000,
    budgetFraction: 0.85,
  });
}

const HYPOTHESIS: Hypothesis = {
  id: 'h1',
  category: 'regression',
  statement: 'buildRouter (pkg/router.ts) still calls loadConfig with its old 1-arg signature.',
  targetHunks: ['pkg/config.ts'],
  materials: { symbols: ['loadConfig'], decisionIds: [], files: ['pkg/config.ts'] },
  killCriteria: 'buildRouter has no remaining callers of the old signature.',
};

const VALID_PACKET_OBJECT = {
  hypothesisId: 'wrong-id-should-be-overridden',
  verdict: 'refuted',
  confidence: 0.7,
  evidence: [{ path: 'pkg/router.ts', startLine: 21, quote: 'buildRouter(cfg, extra)' }],
  reasoning: 'buildRouter was updated in the same PR, in a different hunk.',
  surfacedConcerns: [],
};

describe('investigate', () => {
  it('is cut off at the turn budget and still emits a valid packet', async () => {
    // Acceptance test 2: a fake model that keeps requesting tools past the
    // budget must still be cut off and produce a valid EvidencePacket via the
    // forced final call.
    const script = [
      ...Array.from({ length: DEFAULT_MAX_TURNS + 2 }, (_, i) =>
        toolTurn(`c${i}`, INVESTIGATOR_TOOL_NAMES.grep, { pattern: 'loadConfig' }),
      ),
    ];
    // Insert the forced-final-call response right after the turns the budget allows.
    script[DEFAULT_MAX_TURNS] = objectTurn(VALID_PACKET_OBJECT);
    const { getModel, calls } = makeScriptedGetModel(script);

    const result = await investigate(HYPOTHESIS, {
      getModel,
      codeGraph: new FakeCodeGraph(),
      workspace: new FakeWorkspace(),
      systemPrompt: 'INVESTIGATE',
      fileChanges: [],
      decisions: [],
    });

    expect(result.turns).toBe(DEFAULT_MAX_TURNS);
    expect(result.packet.hypothesisId).toBe('h1');
    expect(result.packet.verdict).toBe('refuted');
    // Exactly one call beyond the turn budget: the forced final emission.
    expect(calls).toHaveLength(DEFAULT_MAX_TURNS + 1);
  });

  it('is cut off at the tool-call budget even under a looser turn budget', async () => {
    const script = Array.from({ length: 10 }, (_, i) =>
      toolTurn(`c${i}`, INVESTIGATOR_TOOL_NAMES.grep, { pattern: 'loadConfig' }),
    );
    script[3] = objectTurn(VALID_PACKET_OBJECT);
    const { getModel } = makeScriptedGetModel(script);

    const result = await investigate(HYPOTHESIS, {
      getModel,
      codeGraph: new FakeCodeGraph(),
      workspace: new FakeWorkspace(),
      systemPrompt: 'INVESTIGATE',
      fileChanges: [],
      decisions: [],
      maxTurns: 100,
      maxToolCalls: 3,
    });

    expect(result.turns).toBe(3);
    expect(result.packet.hypothesisId).toBe('h1');
  });

  it('yields refuted for a scripted cross-hunk case (the consumer was updated in another hunk)', async () => {
    // Acceptance test 3: the hypothesis's own target hunk doesn't show the
    // consumer being fixed, but the whole-diff change summary does — the
    // investigator (and the prompt it receives) must carry that signal.
    const fileChanges: PreambleFileChange[] = [
      {
        path: 'pkg/config.ts',
        additions: 2,
        deletions: 1,
        gist: 'MODIFIED pkg/config.ts (touches loadConfig)',
      },
      {
        path: 'pkg/router.ts',
        additions: 3,
        deletions: 1,
        gist: 'MODIFIED pkg/router.ts (touches buildRouter)',
      },
    ];
    const { getModel, calls } = makeScriptedGetModel([
      { finish: 'stop' }, // the model concludes without needing tools
      objectTurn({
        hypothesisId: 'h1',
        verdict: 'refuted',
        confidence: 0.8,
        evidence: [{ path: 'pkg/router.ts', startLine: 5, quote: 'buildRouter(cfg, extra)' }],
        reasoning:
          'pkg/router.ts was modified in the same PR (see change summary) to match the new signature.',
        surfacedConcerns: [],
      }),
    ]);

    const result = await investigate(HYPOTHESIS, {
      getModel,
      codeGraph: new FakeCodeGraph(),
      workspace: new FakeWorkspace(),
      systemPrompt: 'INVESTIGATE',
      fileChanges,
      decisions: [],
    });

    expect(result.packet.verdict).toBe('refuted');
    // The cross-hunk guard material (the whole-diff change summary) actually
    // reached the investigator's context.
    const gatheringPrompt = JSON.stringify(calls[0].prompt);
    expect(gatheringPrompt).toContain('pkg/router.ts (touches buildRouter)');
  });

  it('restates the hypothesis in the forced final packet-emission call', async () => {
    const { getModel, calls } = makeScriptedGetModel([
      { finish: 'stop' },
      objectTurn(VALID_PACKET_OBJECT),
    ]);

    await investigate(HYPOTHESIS, {
      getModel,
      codeGraph: new FakeCodeGraph(),
      workspace: new FakeWorkspace(),
      systemPrompt: 'INVESTIGATE',
      fileChanges: [],
      decisions: [],
    });

    // calls[1] is the separate generateObject final call — it must re-state the
    // hypothesis (statement + kill criteria) so the model can render a grounded
    // verdict rather than defaulting to `uncertain` for "not knowing the claim".
    const finalPrompt = JSON.stringify(calls[1].prompt);
    expect(finalPrompt).toContain(HYPOTHESIS.statement);
    expect(finalPrompt).toContain(HYPOTHESIS.killCriteria);
  });

  it("filters decision texts down to the hypothesis's own materials.decisionIds", async () => {
    const { getModel, calls } = makeScriptedGetModel([
      { finish: 'stop' },
      objectTurn(VALID_PACKET_OBJECT),
    ]);
    const hypothesisWithDecision: Hypothesis = {
      ...HYPOTHESIS,
      materials: { ...HYPOTHESIS.materials, decisionIds: ['d1'] },
    };

    await investigate(hypothesisWithDecision, {
      getModel,
      codeGraph: new FakeCodeGraph(),
      workspace: new FakeWorkspace(),
      systemPrompt: 'INVESTIGATE',
      fileChanges: [],
      decisions: [
        { id: 'd1', title: 'Relevant decision', rationale: 'applies here', similarity: 0.9 },
        { id: 'd2', title: 'Irrelevant decision', rationale: 'does not apply', similarity: 0.1 },
      ],
    });

    const gatheringPrompt = JSON.stringify(calls[0].prompt);
    expect(gatheringPrompt).toContain('Relevant decision');
    expect(gatheringPrompt).not.toContain('Irrelevant decision');
  });

  it('retries the final call once after a ContextBudgetExceeded and returns a valid packet', async () => {
    const { getModel, calls } = makeScriptedGetModel([
      { finish: 'stop', usage: { inputTokens: 200, outputTokens: 20 } }, // gathering: no tools
      { throwError: budgetError() }, // final call, attempt 1: over budget
      { ...objectTurn(VALID_PACKET_OBJECT), usage: { inputTokens: 500, outputTokens: 50 } }, // retry succeeds
    ]);

    const result = await investigate(HYPOTHESIS, {
      getModel,
      codeGraph: new FakeCodeGraph(),
      workspace: new FakeWorkspace(),
      systemPrompt: 'INVESTIGATE',
      fileChanges: [],
      decisions: [],
    });

    expect(result.packet.verdict).toBe('refuted');
    expect(result.packet.hypothesisId).toBe('h1');
    expect(result.budgetEvents).toContainEqual({ type: 'final_budget_exceeded' });
    // Gathering + failed final attempt + successful retry.
    expect(calls).toHaveLength(3);
  });

  it('returns a degraded uncertain packet when the final call exceeds budget on both attempts', async () => {
    const { getModel } = makeScriptedGetModel([
      { finish: 'stop' }, // gathering: no tools
      { throwError: budgetError() }, // final call, attempt 1
      { throwError: budgetError() }, // final call, retry
    ]);

    const result = await investigate(HYPOTHESIS, {
      getModel,
      codeGraph: new FakeCodeGraph(),
      workspace: new FakeWorkspace(),
      systemPrompt: 'INVESTIGATE',
      fileChanges: [],
      decisions: [],
    });

    expect(result.packet).toEqual({
      hypothesisId: 'h1',
      verdict: 'uncertain',
      confidence: 0,
      evidence: [],
      reasoning:
        'budget exhausted — investigation could not be concluded within the context budget',
      surfacedConcerns: [],
    });
    expect(result.budgetEvents).toContainEqual({ type: 'final_budget_exceeded' });
    expect(result.budgetEvents).toContainEqual({ type: 'investigator_budget_exhausted' });
  });

  it('catches a ContextBudgetExceeded from the gathering call and still emits a packet', async () => {
    const { getModel } = makeScriptedGetModel([
      { throwError: budgetError() }, // gathering call itself is over budget
      objectTurn(VALID_PACKET_OBJECT), // final call still runs, over whatever log there is
    ]);

    const result = await investigate(HYPOTHESIS, {
      getModel,
      codeGraph: new FakeCodeGraph(),
      workspace: new FakeWorkspace(),
      systemPrompt: 'INVESTIGATE',
      fileChanges: [],
      decisions: [],
    });

    expect(result.packet.hypothesisId).toBe('h1');
    expect(result.packet.verdict).toBe('refuted');
    expect(result.budgetEvents).toContainEqual({ type: 'gathering_budget_exceeded' });
    expect(result.turns).toBe(0);
  });

  it('aggregates usage across the gathering and final calls on the happy path', async () => {
    const { getModel } = makeScriptedGetModel([
      { finish: 'stop', usage: { inputTokens: 200, outputTokens: 20 } },
      { ...objectTurn(VALID_PACKET_OBJECT), usage: { inputTokens: 500, outputTokens: 50 } },
    ]);

    const result = await investigate(HYPOTHESIS, {
      getModel,
      codeGraph: new FakeCodeGraph(),
      workspace: new FakeWorkspace(),
      systemPrompt: 'INVESTIGATE',
      fileChanges: [],
      decisions: [],
    });

    expect(result.usage).toEqual({ inputTokens: 700, outputTokens: 70 });
    expect(result.budgetEvents).toEqual([]);
  });
});
