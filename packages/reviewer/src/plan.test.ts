import { describe, expect, it } from 'vitest';
import { arrayTurn, fakePreamble, makeScriptedGetModel } from './__test-support__/fake-model.js';
import { MAX_DIFF_TOKENS, planReview } from './plan.js';

describe('planReview', () => {
  it('always includes seeded candidates, even when the model returns none', async () => {
    // Acceptance test 1: a preamble with a preSeededCandidate must always
    // surface as a hypothesis, regardless of what the model proposes.
    const preamble = fakePreamble({
      preSeededCandidates: [
        {
          symbol: 'loadConfig',
          filePath: 'pkg/config.ts',
          survivingReferences: [{ path: 'pkg/router.ts', line: 21, text: 'loadConfig(a)' }],
        },
      ],
    });
    const { getModel, tiers, attributions } = makeScriptedGetModel([arrayTurn([])]);

    const plan = await planReview({ preamble, systemPrompt: 'PLAN' }, { getModel });

    expect(plan.hypotheses).toHaveLength(1);
    expect(plan.hypotheses[0]!.category).toBe('regression');
    expect(plan.hypotheses[0]!.materials.symbols).toEqual(['loadConfig']);
    expect(plan.hypotheses[0]!.statement).toContain('loadConfig');
    // Judge tier, and the plan stage is tagged for cost attribution.
    expect(tiers).toEqual(['judge']);
    expect(attributions[0]?.stage).toBe('plan');
  });

  it('merges seeded and model-generated hypotheses without duplication', async () => {
    const preamble = fakePreamble({
      preSeededCandidates: [
        { symbol: 'loadConfig', filePath: 'pkg/config.ts', survivingReferences: [] },
      ],
    });
    const { getModel } = makeScriptedGetModel([
      arrayTurn([
        {
          id: 'h1',
          category: 'regression',
          statement: 'buildRouter breaks',
          targetHunks: ['pkg/router.ts'],
          materials: { symbols: ['buildRouter'], decisionIds: [], files: ['pkg/router.ts'] },
          killCriteria: 'buildRouter has no callers',
        },
      ]),
    ]);

    const plan = await planReview({ preamble, systemPrompt: 'PLAN' }, { getModel });

    expect(plan.hypotheses).toHaveLength(2);
    expect(plan.hypotheses.map((h) => h.id)).toEqual(
      expect.arrayContaining(['h1', 'seed:pkg/config.ts:loadConfig']),
    );
  });

  it('caps a fresh plan at 8 hypotheses, keeping every seeded one', async () => {
    const preamble = fakePreamble();
    const { getModel } = makeScriptedGetModel([
      arrayTurn(
        Array.from({ length: 12 }, (_, i) => ({
          id: `h${i}`,
          category: 'regression' as const,
          statement: `statement ${i}`,
          targetHunks: [],
          materials: { symbols: [`sym${i}`], decisionIds: [], files: [] },
          killCriteria: 'no callers',
        })),
      ),
    ]);

    const plan = await planReview({ preamble, systemPrompt: 'PLAN' }, { getModel });

    expect(plan.hypotheses).toHaveLength(8);
  });

  it('supplement mode caps new hypotheses at 3 and never repeats existing ones', async () => {
    const preamble = fakePreamble();
    const existing = [
      {
        id: 'h1',
        category: 'regression' as const,
        statement: 'existing hypothesis',
        targetHunks: [],
        materials: { symbols: [], decisionIds: [], files: [] },
        killCriteria: 'n/a',
      },
    ];
    const { getModel } = makeScriptedGetModel([
      arrayTurn([
        ...existing, // the model may re-propose an already-planned one — must be dropped
        ...Array.from({ length: 5 }, (_, i) => ({
          id: `new${i}`,
          category: 'regression' as const,
          statement: `new statement ${i}`,
          targetHunks: [],
          materials: { symbols: [`newsym${i}`], decisionIds: [], files: [] },
          killCriteria: 'no callers',
        })),
      ]),
    ]);

    const plan = await planReview(
      {
        preamble,
        systemPrompt: 'PLAN',
        supplement: { existingHypotheses: existing, concerns: ['something looked risky'] },
      },
      { getModel },
    );

    expect(plan.hypotheses).toHaveLength(3);
    expect(plan.hypotheses.every((h) => h.id.startsWith('new'))).toBe(true);
  });

  it('caps the diff shown to a fresh plan call, never sending it unbounded', async () => {
    // Regression test: a live multi-file PR sent 30k+ diff tokens into one
    // fresh-plan call (over a third of a whole review's LLM cost). Plan's job
    // is triage — fileChanges/candidateDecisions carry most of the signal —
    // so the diff is truncated to MAX_DIFF_TOKENS, never sent whole.
    const hugeDiff = 'x'.repeat(MAX_DIFF_TOKENS * 4 * 3); // 3x over the cap
    const preamble = fakePreamble({ strippedDiff: hugeDiff });
    const { getModel, calls } = makeScriptedGetModel([arrayTurn([])]);

    await planReview({ preamble, systemPrompt: 'PLAN' }, { getModel });

    const sentPrompt = JSON.stringify(calls[0].prompt);
    expect(sentPrompt.length).toBeLessThan(hugeDiff.length);
    expect(sentPrompt).toContain('truncated');
  });

  it('does not truncate a diff already under the cap', async () => {
    const smallDiff = 'diff --git a/x.ts b/x.ts\n+small change';
    const preamble = fakePreamble({ strippedDiff: smallDiff });
    const { getModel, calls } = makeScriptedGetModel([arrayTurn([])]);

    await planReview({ preamble, systemPrompt: 'PLAN' }, { getModel });

    expect(JSON.stringify(calls[0].prompt)).toContain('small change');
  });

  it('zero model-generated hypotheses and no seeds is a valid empty plan', async () => {
    const preamble = fakePreamble();
    const { getModel } = makeScriptedGetModel([arrayTurn([])]);

    const plan = await planReview({ preamble, systemPrompt: 'PLAN' }, { getModel });

    expect(plan.hypotheses).toEqual([]);
  });

  it('falls back to seeded-only when the model call throws (e.g. NoObjectGeneratedError)', async () => {
    // Regression test: a busy diff can push the judge tier's reasoning spend
    // past the output-token ceiling, and generateObject throws instead of
    // returning a plan. That must degrade to the seeded candidates, not crash
    // the whole review.
    const preamble = fakePreamble({
      preSeededCandidates: [
        { symbol: 'loadConfig', filePath: 'pkg/config.ts', survivingReferences: [] },
      ],
    });
    const { getModel } = makeScriptedGetModel([
      { throwError: new Error('No object generated: the model did not return a response.') },
    ]);

    const plan = await planReview({ preamble, systemPrompt: 'PLAN' }, { getModel });

    expect(plan.hypotheses).toHaveLength(1);
    expect(plan.hypotheses[0]!.id).toBe('seed:pkg/config.ts:loadConfig');
  });

  it('supplement mode returns the existing plan unchanged when the model call throws', async () => {
    const preamble = fakePreamble();
    const existing = [
      {
        id: 'h1',
        category: 'regression' as const,
        statement: 'existing hypothesis',
        targetHunks: [],
        materials: { symbols: [], decisionIds: [], files: [] },
        killCriteria: 'n/a',
      },
    ];
    const { getModel } = makeScriptedGetModel([
      { throwError: new Error('No object generated: the model did not return a response.') },
    ]);

    const plan = await planReview(
      {
        preamble,
        systemPrompt: 'PLAN',
        supplement: { existingHypotheses: existing, concerns: ['something looked risky'] },
      },
      { getModel },
    );

    expect(plan.hypotheses).toEqual([]);
  });
});
