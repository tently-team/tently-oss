import { describe, expect, it } from 'vitest';
import { type ReviewPreamble, reviewPreambleSchema } from './preamble.js';

describe('reviewPreambleSchema', () => {
  it('round-trips a representative preamble', () => {
    const preamble: ReviewPreamble = {
      changedExportedSymbols: [
        {
          uid: 'Function:pkg/billing.ts:computeCost',
          name: 'computeCost',
          kind: 'Function',
          filePath: 'pkg/billing.ts',
          startLine: 10,
          endLine: 20,
        },
      ],
      affectedProcesses: [{ name: 'checkout', risk: 'HIGH' }],
      risk: 'HIGH',
      preSeededCandidates: [
        {
          symbol: 'computeCost',
          filePath: 'pkg/billing.ts',
          survivingReferences: [{ path: 'pkg/invoice.ts', line: 42, text: 'computeCost(x)' }],
        },
      ],
      candidateDecisions: [
        {
          id: 'd1',
          title: 'Billing must round half-up',
          rationale: 'Avoids penny drift.',
          similarity: 0.8,
        },
      ],
      fileChanges: [
        {
          path: 'pkg/billing.ts',
          additions: 3,
          deletions: 5,
          gist: 'MODIFIED pkg/billing.ts (touches computeCost)',
        },
      ],
      strippedDiff: 'diff --git a/pkg/billing.ts b/pkg/billing.ts\n...',
      strippedPaths: ['pnpm-lock.yaml'],
    };

    expect(reviewPreambleSchema.parse(preamble)).toEqual(preamble);
  });

  it('rejects more than 5 candidate decisions', () => {
    const tooMany = Array.from({ length: 6 }, (_, i) => ({
      id: `d${i}`,
      title: 't',
      rationale: 'r',
      similarity: null,
    }));

    expect(() =>
      reviewPreambleSchema.parse({
        changedExportedSymbols: [],
        affectedProcesses: [],
        risk: 'LOW',
        preSeededCandidates: [],
        candidateDecisions: tooMany,
        fileChanges: [],
        strippedDiff: '',
        strippedPaths: [],
      }),
    ).toThrow();
  });
});
