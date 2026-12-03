import { describe, expect, it } from 'vitest';
import { makeModel, textTurn } from './__test-support__/fake-model.js';
import type { DecisionSearchResult, DecisionStorePort } from './ports.js';
import { buildResponderPrompt, respondToMention } from './responder.js';

const DECISION: DecisionSearchResult = {
  id: 'dec-1',
  title: 'Persist timestamps in UTC',
  source: 'docs/adr/1.md',
  tier: 'explicit',
  body: 'All stored timestamps must be UTC.',
  distance: 0.1,
};

class FakeStore implements DecisionStorePort {
  readonly queries: string[] = [];
  constructor(private readonly rows: DecisionSearchResult[] = [DECISION]) {}
  async searchSimilar(query: string): Promise<DecisionSearchResult[]> {
    this.queries.push(query);
    return this.rows;
  }
}

describe('buildResponderPrompt', () => {
  it('includes prior findings, decisions, and the question', () => {
    const prompt = buildResponderPrompt(
      {
        question: 'why did you flag the auth change?',
        priorFindings: [
          {
            title: 'Local time used',
            severity: 'high',
            category: 'DRIFT',
            summary: 'switched to localNow()',
          },
        ],
      },
      [DECISION],
    );
    expect(prompt).toContain('FINDINGS TENTLY POSTED');
    expect(prompt).toContain('Local time used');
    expect(prompt).toContain('RELEVANT RECORDED DECISIONS');
    expect(prompt).toContain('Persist timestamps in UTC');
    expect(prompt).toContain('why did you flag the auth change?');
  });

  it('marks empty findings and decisions explicitly', () => {
    const prompt = buildResponderPrompt({ question: 'huh?' }, []);
    expect(prompt).toContain('## FINDINGS TENTLY POSTED ON THIS PR\n(none)');
    expect(prompt).toContain('(no matching decision found)');
  });
});

describe('respondToMention', () => {
  it('searches decisions with the question and returns the model answer', async () => {
    const store = new FakeStore();
    const result = await respondToMention(
      { question: 'is this a real problem?' },
      { model: makeModel([textTurn('Yes — it violates the UTC decision.')]).model, store },
    );
    expect(store.queries).toEqual(['is this a real problem?']);
    expect(result.answer).toBe('Yes — it violates the UTC decision.');
    expect(result.decisionsUsed).toBe(1);
  });
});
