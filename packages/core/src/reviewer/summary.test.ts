import { describe, expect, it } from 'vitest';
import { type ReviewSummaryInput, reviewSummarySchema, summarizeReview } from './summary.js';

describe('summarizeReview', () => {
  // A representative review run: five stages (plan, two investigators,
  // synthesize, verify) plus one call with no stage attribution, several tool
  // calls across tools, two investigators with different turn counts, and a
  // mix of stage-tagged and stage-less budget events.
  const input: ReviewSummaryInput = {
    llmCalls: [
      { stage: 'plan', inputTokens: 1000, outputTokens: 200, costUsd: 0.01 },
      { stage: 'investigate:h1', inputTokens: 2000, outputTokens: 500, costUsd: 0.05 },
      { stage: 'investigate:h1', inputTokens: 1500, outputTokens: 300, costUsd: 0.03 },
      { stage: 'investigate:h2', inputTokens: 800, outputTokens: 150, costUsd: 0.02 },
      { stage: 'synthesize', inputTokens: 3000, outputTokens: 800, costUsd: 0.08 },
      { stage: 'verify', inputTokens: 1200, outputTokens: 100, costUsd: 0.015 },
      // No stage → bucketed under 'unattributed'.
      { inputTokens: 50, outputTokens: 10, costUsd: 0.001 },
    ],
    toolCalls: [
      { tool: 'read_file', stage: 'investigate:h1' },
      { tool: 'read_file', stage: 'investigate:h2' },
      { tool: 'grep', stage: 'investigate:h1' },
      { tool: 'search_decisions', stage: 'investigate:h1' },
      { tool: 'read_file', stage: 'investigate:h1' },
    ],
    investigators: [
      { hypothesisId: 'h2', turns: 3 },
      { hypothesisId: 'h1', turns: 5 },
    ],
    budgetEvents: [
      { type: 'warning', stage: 'investigate:h1' },
      { type: 'warning', stage: 'investigate:h1' },
      { type: 'truncation' },
      { type: 'truncation', stage: null },
      { type: 'warning', stage: 'investigate:h2' },
    ],
  };

  const result = summarizeReview(input);

  it('produces a result that validates against reviewSummarySchema', () => {
    expect(reviewSummarySchema.safeParse(result).success).toBe(true);
  });

  it('computes correct totals', () => {
    expect(result.totalInputTokens).toBe(1000 + 2000 + 1500 + 800 + 3000 + 1200 + 50);
    expect(result.totalOutputTokens).toBe(200 + 500 + 300 + 150 + 800 + 100 + 10);
    expect(result.totalTokens).toBe(result.totalInputTokens + result.totalOutputTokens);
    expect(result.totalCostUsd).toBeCloseTo(0.01 + 0.05 + 0.03 + 0.02 + 0.08 + 0.015 + 0.001, 10);
  });

  it('buckets by stage, sorted ascending, with the stage-less call under unattributed', () => {
    expect(result.byStage.map((s) => s.stage)).toEqual([
      'investigate:h1',
      'investigate:h2',
      'plan',
      'synthesize',
      'unattributed',
      'verify',
    ]);

    const h1 = result.byStage.find((s) => s.stage === 'investigate:h1');
    expect(h1).toEqual({
      stage: 'investigate:h1',
      calls: 2,
      inputTokens: 2000 + 1500,
      outputTokens: 500 + 300,
      costUsd: expect.closeTo(0.05 + 0.03, 10),
    });

    const unattributed = result.byStage.find((s) => s.stage === 'unattributed');
    expect(unattributed).toEqual({
      stage: 'unattributed',
      calls: 1,
      inputTokens: 50,
      outputTokens: 10,
      costUsd: expect.closeTo(0.001, 10),
    });
  });

  it('counts tool calls per tool, sorted ascending by tool name', () => {
    expect(result.toolCalls).toEqual([
      { tool: 'grep', count: 1 },
      { tool: 'read_file', count: 3 },
      { tool: 'search_decisions', count: 1 },
    ]);
  });

  it('counts investigators and reports turns per investigator sorted by hypothesisId', () => {
    expect(result.investigatorCount).toBe(2);
    expect(result.turnsPerInvestigator).toEqual([
      { hypothesisId: 'h1', turns: 5 },
      { hypothesisId: 'h2', turns: 3 },
    ]);
  });

  it('aggregates budget events by (type, stage), with null stage for stage-less events', () => {
    expect(result.budgetEvents).toEqual([
      { type: 'truncation', stage: null, count: 2 },
      { type: 'warning', stage: 'investigate:h1', count: 2 },
      { type: 'warning', stage: 'investigate:h2', count: 1 },
    ]);
  });
});

describe('summarizeReview with empty input', () => {
  it('produces a valid, all-zero summary', () => {
    const result = summarizeReview({
      llmCalls: [],
      toolCalls: [],
      investigators: [],
      budgetEvents: [],
    });
    expect(reviewSummarySchema.safeParse(result).success).toBe(true);
    expect(result.totalInputTokens).toBe(0);
    expect(result.totalOutputTokens).toBe(0);
    expect(result.totalTokens).toBe(0);
    expect(result.totalCostUsd).toBe(0);
    expect(result.byStage).toEqual([]);
    expect(result.toolCalls).toEqual([]);
    expect(result.investigatorCount).toBe(0);
    expect(result.turnsPerInvestigator).toEqual([]);
    expect(result.budgetEvents).toEqual([]);
  });
});
