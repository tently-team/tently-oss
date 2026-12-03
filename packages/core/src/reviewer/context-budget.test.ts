import { describe, expect, it } from 'vitest';
import {
  ContextBudgetExceeded,
  DEFAULT_BUDGET_FRACTION,
  assembleContext,
  checkContextBudget,
  estimateTokens,
  truncateToTokens,
} from './context-budget.js';

describe('estimateTokens', () => {
  it('returns 0 for an empty string', () => {
    expect(estimateTokens('')).toBe(0);
  });

  it('estimates ~4 chars per token, rounded up', () => {
    expect(estimateTokens('a')).toBe(1); // ceil(1/4)
    expect(estimateTokens('abcd')).toBe(1); // ceil(4/4)
    expect(estimateTokens('abcde')).toBe(2); // ceil(5/4)
    expect(estimateTokens('a'.repeat(400))).toBe(100);
  });
});

describe('truncateToTokens', () => {
  it('returns text unchanged when under budget', () => {
    const text = 'short text';
    const result = truncateToTokens(text, 1000, 'label');
    expect(result).toEqual({ text, truncated: false, droppedTokens: 0 });
  });

  it('returns text unchanged when exactly at budget', () => {
    const text = 'a'.repeat(40); // 10 tokens
    const result = truncateToTokens(text, 10, 'label');
    expect(result).toEqual({ text, truncated: false, droppedTokens: 0 });
  });

  it('truncates and appends an explicit marker when over budget', () => {
    const text = 'a'.repeat(400); // 100 tokens
    const result = truncateToTokens(text, 20, 'my-component');
    expect(result.truncated).toBe(true);
    expect(result.droppedTokens).toBe(80); // 100 - 20
    expect(result.text).toContain('[…truncated 80 tokens from my-component…]');
    // The retained prefix is the first maxTokens*4 chars.
    expect(result.text.startsWith('a'.repeat(80))).toBe(true);
  });
});

describe('assembleContext', () => {
  it('preserves order and joins with double newline', () => {
    const result = assembleContext([
      { name: 'a', text: 'first', maxTokens: 1000 },
      { name: 'b', text: 'second', maxTokens: 1000 },
      { name: 'c', text: 'third', maxTokens: 1000 },
    ]);
    expect(result.text).toBe('first\n\nsecond\n\nthird');
  });

  it('leaves components under their ceiling untouched', () => {
    const result = assembleContext([{ name: 'system', text: 'small prompt', maxTokens: 2000 }]);
    expect(result.components).toEqual([
      {
        name: 'system',
        tokens: estimateTokens('small prompt'),
        truncated: false,
        droppedTokens: 0,
      },
    ]);
    expect(result.text).toBe('small prompt');
  });

  it('truncates only the components exceeding their ceiling, with correct per-component accounting', () => {
    const bigText = 'x'.repeat(400); // 100 tokens
    const smallText = 'ok';

    const result = assembleContext([
      { name: 'preamble', text: bigText, maxTokens: 10 },
      { name: 'diff', text: smallText, maxTokens: 10 },
    ]);

    expect(result.components).toHaveLength(2);

    const preambleComponent = result.components[0]!;
    expect(preambleComponent.name).toBe('preamble');
    expect(preambleComponent.truncated).toBe(true);
    expect(preambleComponent.droppedTokens).toBe(90); // 100 - 10

    const diffComponent = result.components[1]!;
    expect(diffComponent.name).toBe('diff');
    expect(diffComponent.truncated).toBe(false);
    expect(diffComponent.droppedTokens).toBe(0);
    expect(diffComponent.tokens).toBe(estimateTokens(smallText));

    expect(result.text).toContain('[…truncated 90 tokens from preamble…]');
    expect(result.text).toContain(smallText);
    expect(result.totalTokens).toBe(estimateTokens(result.text));
  });
});

describe('checkContextBudget', () => {
  it('does not throw when under the budget threshold', () => {
    expect(() =>
      checkContextBudget({
        estimatedInputTokens: 1000,
        maxOutputTokens: 500,
        contextLimit: 200_000,
      }),
    ).not.toThrow();
  });

  it('does not throw exactly at the threshold', () => {
    const contextLimit = 1000;
    const budget = DEFAULT_BUDGET_FRACTION * contextLimit; // 850
    expect(() =>
      checkContextBudget({
        estimatedInputTokens: budget,
        maxOutputTokens: 0,
        contextLimit,
      }),
    ).not.toThrow();
  });

  it('throws ContextBudgetExceeded when over the budget threshold', () => {
    expect(() =>
      checkContextBudget({
        estimatedInputTokens: 900,
        maxOutputTokens: 200,
        contextLimit: 1000,
      }),
    ).toThrow(ContextBudgetExceeded);
  });

  it('carries the four readonly fields on the thrown error', () => {
    try {
      checkContextBudget({
        estimatedInputTokens: 900,
        maxOutputTokens: 200,
        contextLimit: 1000,
        budgetFraction: 0.85,
      });
      expect.unreachable('expected checkContextBudget to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ContextBudgetExceeded);
      const budgetErr = err as ContextBudgetExceeded;
      expect(budgetErr.name).toBe('ContextBudgetExceeded');
      expect(budgetErr.estimatedInputTokens).toBe(900);
      expect(budgetErr.maxOutputTokens).toBe(200);
      expect(budgetErr.contextLimit).toBe(1000);
      expect(budgetErr.budgetFraction).toBe(0.85);
    }
  });

  it('respects a custom budgetFraction', () => {
    expect(() =>
      checkContextBudget({
        estimatedInputTokens: 60,
        maxOutputTokens: 10,
        contextLimit: 100,
        budgetFraction: 0.5,
      }),
    ).toThrow(ContextBudgetExceeded);

    expect(() =>
      checkContextBudget({
        estimatedInputTokens: 40,
        maxOutputTokens: 10,
        contextLimit: 100,
        budgetFraction: 0.5,
      }),
    ).not.toThrow();
  });
});
