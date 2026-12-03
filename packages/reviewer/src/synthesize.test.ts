import type { EvidencePacket, ReviewPlan } from '@repo/core';
import { describe, expect, it } from 'vitest';
import { arrayTurn, makeScriptedGetModel } from './__test-support__/fake-model.js';
import { synthesize } from './synthesize.js';

const PLAN: ReviewPlan = {
  hypotheses: [
    {
      id: 'h1',
      category: 'regression',
      statement: 'buildRouter breaks',
      targetHunks: ['pkg/router.ts'],
      materials: { symbols: ['buildRouter'], decisionIds: [], files: ['pkg/router.ts'] },
      killCriteria: 'buildRouter has no callers',
    },
  ],
};

const CONFIRMED_PACKET: EvidencePacket = {
  hypothesisId: 'h1',
  verdict: 'confirmed',
  confidence: 0.9,
  evidence: [{ path: 'pkg/router.ts', startLine: 5, quote: 'loadConfig(a)' }],
  reasoning: 'buildRouter still calls the old signature.',
  surfacedConcerns: [],
};

const FINDING = {
  category: 'REGRESSION' as const,
  severity: 'HIGH' as const,
  confidence: 0.9,
  title: 'buildRouter breaks after loadConfig signature change',
  body: 'buildRouter (pkg/router.ts:5) calls loadConfig(a) but the new signature requires (a, b).',
  location: { path: 'pkg/router.ts', line: 5 },
  impactedSymbolUids: [],
  evidence: [{ path: 'pkg/router.ts', startLine: 5, quote: 'loadConfig(a)' }],
};

describe('synthesize', () => {
  it('turns a confirmed packet into a finding, on the judge tier', async () => {
    const { getModel, tiers, attributions } = makeScriptedGetModel([arrayTurn([FINDING])]);

    const findings = await synthesize(
      { plan: PLAN, packets: [CONFIRMED_PACKET], systemPrompt: 'SYNTHESIZE' },
      { getModel },
    );

    expect(findings).toHaveLength(1);
    expect(findings[0]!.title).toBe(FINDING.title);
    expect(tiers).toEqual(['judge']);
    expect(attributions[0]?.stage).toBe('synthesize');
  });

  it('reports nothing when given no packets', async () => {
    const { getModel } = makeScriptedGetModel([arrayTurn([])]);

    const findings = await synthesize(
      { plan: { hypotheses: [] }, packets: [], systemPrompt: 'SYNTHESIZE' },
      { getModel },
    );

    expect(findings).toEqual([]);
  });

  it('drops a finding with no evidence (the mechanical evidence gate)', async () => {
    const { getModel } = makeScriptedGetModel([arrayTurn([{ ...FINDING, evidence: [] }])]);

    const findings = await synthesize(
      { plan: PLAN, packets: [CONFIRMED_PACKET], systemPrompt: 'SYNTHESIZE' },
      { getModel },
    );

    expect(findings).toEqual([]);
  });

  it('drops evidence entries missing a path or quote', async () => {
    const { getModel } = makeScriptedGetModel([
      arrayTurn([
        {
          ...FINDING,
          evidence: [
            { path: 'pkg/router.ts', startLine: 5, quote: 'loadConfig(a)' },
            { path: '', startLine: 5, quote: 'loadConfig(a)' },
            { path: 'pkg/router.ts', startLine: 5, quote: '' },
          ],
        },
      ]),
    ]);

    const findings = await synthesize(
      { plan: PLAN, packets: [CONFIRMED_PACKET], systemPrompt: 'SYNTHESIZE' },
      { getModel },
    );

    expect(findings).toHaveLength(1);
    expect(findings[0]!.evidence).toEqual([
      { path: 'pkg/router.ts', startLine: 5, quote: 'loadConfig(a)' },
    ]);
  });
});
