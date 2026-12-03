import type { Finding, ReviewPreamble } from '@repo/core';
import { estimateTokens } from '@repo/core';
import { describe, expect, it } from 'vitest';
import { fakePreamble, makeScriptedGetModel, objectTurn } from './__test-support__/fake-model.js';
import {
  MAX_HUNK_TOKENS,
  buildVerifyPrompt,
  extractConcernedHunks,
  verifyFindings,
} from './verify.js';

function makeFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    category: 'REGRESSION',
    severity: 'HIGH',
    confidence: 0.9,
    title: 'buildRouter breaks after loadConfig signature change',
    body: 'buildRouter (pkg/router.ts:5) calls loadConfig(a) but the new signature requires (a, b).',
    location: { path: 'pkg/router.ts', line: 5 },
    impactedSymbolUids: [],
    evidence: [{ path: 'pkg/router.ts', startLine: 5, quote: 'loadConfig(a)' }],
    ...overrides,
  };
}

// Two files, two hunks in the first — enough to check hunk isolation both by
// path and by line.
const DIFF = [
  'diff --git a/pkg/router.ts b/pkg/router.ts',
  'index 1111111..2222222 100644',
  '--- a/pkg/router.ts',
  '+++ b/pkg/router.ts',
  '@@ -3,4 +3,4 @@ function setup() {',
  ' line2',
  ' line3',
  '-loadConfig(a)',
  '+loadConfig(a, b)',
  ' line4',
  '@@ -50,3 +50,3 @@ function teardown() {',
  ' lineA',
  '-lineB',
  '+lineB2',
  ' lineC',
  'diff --git a/pkg/other.ts b/pkg/other.ts',
  'index 3333333..4444444 100644',
  '--- a/pkg/other.ts',
  '+++ b/pkg/other.ts',
  '@@ -1,3 +1,3 @@',
  ' foo',
  '-bar',
  '+baz',
  ' qux',
].join('\n');

describe('extractConcernedHunks', () => {
  it('returns the hunk covering a given line for the right file, not the other hunk or file', () => {
    const result = extractConcernedHunks(DIFF, 'pkg/router.ts', 5);

    expect(result).toContain('diff --git a/pkg/router.ts b/pkg/router.ts');
    expect(result).toContain('loadConfig(a, b)');
    // The other hunk in the same file, and the other file entirely, must not leak in.
    expect(result).not.toContain('lineB2');
    expect(result).not.toContain('baz');
  });

  it("returns the file's whole section when line is undefined", () => {
    const result = extractConcernedHunks(DIFF, 'pkg/router.ts', undefined);

    expect(result).toContain('loadConfig(a, b)');
    expect(result).toContain('lineB2');
    expect(result).not.toContain('baz');
  });

  it("returns the file's whole section when no hunk matches the given line", () => {
    const result = extractConcernedHunks(DIFF, 'pkg/router.ts', 9999);

    expect(result).toContain('loadConfig(a, b)');
    expect(result).toContain('lineB2');
  });

  it('returns an empty string for an unknown path', () => {
    expect(extractConcernedHunks(DIFF, 'pkg/unknown.ts', 5)).toBe('');
  });

  it('returns an empty string for an empty diff', () => {
    expect(extractConcernedHunks('', 'pkg/router.ts', 5)).toBe('');
  });

  it('truncates a huge file section with an explicit marker', () => {
    const hugeLines = Array.from({ length: 6000 }, (_, i) => ` line${i}`).join('\n');
    const hugeDiff = [
      'diff --git a/pkg/huge.ts b/pkg/huge.ts',
      '--- a/pkg/huge.ts',
      '+++ b/pkg/huge.ts',
      '@@ -1,6000 +1,6000 @@',
      hugeLines,
    ].join('\n');

    const result = extractConcernedHunks(hugeDiff, 'pkg/huge.ts', undefined);

    expect(result).toContain('…truncated');
    expect(estimateTokens(result)).toBeLessThanOrEqual(MAX_HUNK_TOKENS + 50);
  });
});

describe('buildVerifyPrompt (the <5k acceptance)', () => {
  it('builds a narrow per-finding prompt under 5000 estimated tokens', () => {
    const preamble: ReviewPreamble = fakePreamble({
      strippedDiff: DIFF,
      candidateDecisions: [
        {
          id: '11111111-1111-1111-1111-111111111111',
          title: 'Config loading takes an explicit env argument',
          rationale:
            'All config loaders must accept an explicit environment argument so tests can ' +
            'inject a fixture environment instead of reading process.env directly.',
          similarity: 0.8,
        },
      ],
    });
    const finding = makeFinding({
      decisionId: '11111111-1111-1111-1111-111111111111',
    });

    const prompt = buildVerifyPrompt(finding, preamble);

    expect(prompt).toContain(finding.title);
    expect(prompt).toContain('loadConfig(a, b)');
    expect(prompt).toContain('Config loading takes an explicit env argument');
    expect(estimateTokens(prompt)).toBeLessThan(5000);
  });

  it('never includes the full strippedDiff beyond the concerned file', () => {
    const bigDiff = `${DIFF}\ndiff --git a/pkg/unrelated.ts b/pkg/unrelated.ts\n--- a/pkg/unrelated.ts\n+++ b/pkg/unrelated.ts\n@@ -1,1 +1,1 @@\n-UNRELATED_MARKER_OLD\n+UNRELATED_MARKER_NEW\n`;
    const preamble = fakePreamble({ strippedDiff: bigDiff });
    const finding = makeFinding();

    const prompt = buildVerifyPrompt(finding, preamble);

    expect(prompt).not.toContain('UNRELATED_MARKER');
  });
});

describe('verifyFindings', () => {
  it('drops a rejected finding and emits a verify_rejected event', async () => {
    const { getModel, tiers, attributions } = makeScriptedGetModel([
      objectTurn({
        verdict: 'reject',
        confidence: 0.1,
        reason: 'evidence does not show the break',
      }),
    ]);
    const finding = makeFinding();

    const result = await verifyFindings(
      {
        findings: [finding],
        preamble: fakePreamble({ strippedDiff: DIFF }),
        systemPrompt: 'VERIFY',
      },
      { getModel },
    );

    expect(result.findings).toEqual([]);
    expect(result.events).toEqual([{ type: 'verify_rejected' }]);
    expect(tiers).toEqual(['judge']);
    expect(attributions[0]?.stage).toBe('verify');
  });

  it('keeps an upheld finding with confidence replaced by the verifier own estimate', async () => {
    const { getModel } = makeScriptedGetModel([
      objectTurn({ verdict: 'uphold', confidence: 0.42, reason: 'quote backs the claim' }),
    ]);
    const finding = makeFinding({ confidence: 0.9 });

    const result = await verifyFindings(
      {
        findings: [finding],
        preamble: fakePreamble({ strippedDiff: DIFF }),
        systemPrompt: 'VERIFY',
      },
      { getModel },
    );

    expect(result.events).toEqual([]);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]!.confidence).toBe(0.42);
    expect(result.findings[0]!.title).toBe(finding.title);
  });

  it('clamps an out-of-range verifier confidence into [0,1]', async () => {
    const { getModel } = makeScriptedGetModel([
      objectTurn({ verdict: 'uphold', confidence: 1.7, reason: 'overconfident model' }),
    ]);
    const finding = makeFinding();

    const result = await verifyFindings(
      {
        findings: [finding],
        preamble: fakePreamble({ strippedDiff: DIFF }),
        systemPrompt: 'VERIFY',
      },
      { getModel },
    );

    expect(result.findings[0]!.confidence).toBe(1);
  });

  it('upholds with the original confidence when the model call throws (defensive default)', async () => {
    const { getModel } = makeScriptedGetModel([{ throwError: new Error('verifier unavailable') }]);
    const finding = makeFinding({ confidence: 0.77 });

    const result = await verifyFindings(
      {
        findings: [finding],
        preamble: fakePreamble({ strippedDiff: DIFF }),
        systemPrompt: 'VERIFY',
      },
      { getModel },
    );

    expect(result.events).toEqual([]);
    expect(result.findings).toEqual([finding]);
  });

  it('preserves input order across independently-resolved findings', async () => {
    const findingA = makeFinding({ title: 'A', location: { path: 'pkg/router.ts', line: 5 } });
    const findingB = makeFinding({ title: 'B', location: { path: 'pkg/other.ts', line: 2 } });
    const { getModel } = makeScriptedGetModel([
      objectTurn({ verdict: 'uphold', confidence: 0.5, reason: 'a ok' }),
      objectTurn({ verdict: 'uphold', confidence: 0.6, reason: 'b ok' }),
    ]);

    const result = await verifyFindings(
      {
        findings: [findingA, findingB],
        preamble: fakePreamble({ strippedDiff: DIFF }),
        systemPrompt: 'VERIFY',
      },
      { getModel },
    );

    expect(result.findings.map((f) => f.title)).toEqual(['A', 'B']);
  });

  it('reports nothing when given no findings, with no model call', async () => {
    const { getModel, calls } = makeScriptedGetModel([]);

    const result = await verifyFindings(
      { findings: [], preamble: fakePreamble(), systemPrompt: 'VERIFY' },
      { getModel },
    );

    expect(result).toEqual({ findings: [], events: [] });
    expect(calls).toEqual([]);
  });
});
