import type { DecisionSearchHit } from '@repo/core';
import { describe, expect, it } from 'vitest';
import { decisionBody } from './decision-store-adapter.js';

type StoredDecision = DecisionSearchHit['decision'];
const decision = (over: Partial<StoredDecision>) =>
  ({
    rationale: 'All writes go through repositories.',
    scope: { includePaths: [], excludePaths: [], modules: [] },
    exemplars: [],
    provenance: [],
    ...over,
  }) as StoredDecision;

describe('decisionBody', () => {
  it('gives the judge the scope and the code that follows the decision', () => {
    const body = decisionBody(
      decision({
        scope: { includePaths: ['apps/api/**'], excludePaths: ['apps/api/legacy/**'], modules: [] },
        exemplars: [{ path: 'apps/api/users.ts', symbol: 'UserRepo', note: 'canonical repo' }],
      }),
    );
    expect(body).toBe(
      'All writes go through repositories.\n' +
        'Applies to: apps/api/**; except apps/api/legacy/**.\n' +
        'Code that follows it: apps/api/users.ts#UserRepo (canonical repo).',
    );
  });

  it('is just the rationale for an unscoped decision without exemplars', () => {
    expect(decisionBody(decision({}))).toBe('All writes go through repositories.');
  });
});
