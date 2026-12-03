import { describe, expect, it } from 'vitest';
import type { FindingRow } from '../schema/findings.js';
import {
  feedbackSignalToDecisionFeedback,
  mapFindingRow,
  mapPrRow,
  stateForFeedbackSignal,
  summarizePr,
} from './finding-repository.js';

/** A fully-populated findings row stand-in for the mapping tests (no DB needed). */
function makeRow(overrides: Partial<FindingRow> = {}): FindingRow {
  return {
    id: '11111111-1111-1111-1111-111111111111',
    orgId: '22222222-2222-2222-2222-222222222222',
    repoId: '33333333-3333-3333-3333-333333333333',
    prNumber: 42,
    commitSha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
    category: 'DRIFT',
    severity: 'HIGH',
    confidence: 0.82,
    title: 'apps/api imports @repo/db directly',
    body: 'This violates the layering decision; go through the repository interface.',
    location: { path: 'apps/api/src/routes/get.ts', line: 12 },
    evidence: [
      {
        path: 'apps/api/src/routes/get.ts',
        startLine: 12,
        quote: 'import { db } from "@repo/db";',
      },
    ],
    decisionId: '44444444-4444-4444-4444-444444444444',
    impactedSymbolUids: ['sym:apps/api/src/routes/get.ts#handler'],
    githubCommentId: null,
    author: null,
    prTitle: null,
    state: 'POSTED',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-02T00:00:00Z'),
    ...overrides,
  };
}

describe('mapFindingRow', () => {
  it('maps a row onto a validated StoredFinding', () => {
    const finding = mapFindingRow(makeRow());
    expect(finding.id).toBe('11111111-1111-1111-1111-111111111111');
    expect(finding.category).toBe('DRIFT');
    expect(finding.severity).toBe('HIGH');
    expect(finding.confidence).toBeCloseTo(0.82, 5);
    expect(finding.prNumber).toBe(42);
    expect(finding.decisionId).toBe('44444444-4444-4444-4444-444444444444');
    expect(finding.location.line).toBe(12);
    expect(finding.state).toBe('POSTED');
    expect(finding.createdAt).toBeInstanceOf(Date);
    expect(finding.evidence).toEqual([
      {
        path: 'apps/api/src/routes/get.ts',
        startLine: 12,
        quote: 'import { db } from "@repo/db";',
      },
    ]);
  });

  it('maps a historical row with no evidence to an empty array (predates the column)', () => {
    const finding = mapFindingRow(makeRow({ evidence: [] }));
    expect(finding.evidence).toEqual([]);
  });

  it('normalises a null decision_id to undefined (regression findings cite none)', () => {
    const finding = mapFindingRow(makeRow({ category: 'REGRESSION', decisionId: null }));
    expect(finding.decisionId).toBeUndefined();
  });

  it('defaults feedback to null and surfaces the passed thumbs reaction', () => {
    expect(mapFindingRow(makeRow()).feedback).toBeNull();
    expect(mapFindingRow(makeRow(), 'THUMBS_UP').feedback).toBe('THUMBS_UP');
    expect(mapFindingRow(makeRow(), 'THUMBS_DOWN').feedback).toBe('THUMBS_DOWN');
  });

  it('carries the PR author + title (null when the row has none)', () => {
    const withCtx = mapFindingRow(makeRow({ author: 'octocat', prTitle: 'Rename foo' }));
    expect(withCtx.author).toBe('octocat');
    expect(withCtx.prTitle).toBe('Rename foo');
    const withoutCtx = mapFindingRow(makeRow());
    expect(withoutCtx.author).toBeNull();
    expect(withoutCtx.prTitle).toBeNull();
  });

  it('rejects a row with an invalid severity', () => {
    expect(() => mapFindingRow(makeRow({ severity: 'BOGUS' }))).toThrow();
  });

  it('rejects a row with an out-of-range confidence', () => {
    expect(() => mapFindingRow(makeRow({ confidence: 1.5 }))).toThrow();
  });
});

describe('stateForFeedbackSignal', () => {
  it('DISMISSED and RESOLVED name their target state', () => {
    expect(stateForFeedbackSignal('DISMISSED')).toBe('DISMISSED');
    expect(stateForFeedbackSignal('RESOLVED')).toBe('RESOLVED');
  });

  it('thumbs are opinions, not lifecycle moves', () => {
    expect(stateForFeedbackSignal('THUMBS_UP')).toBeNull();
    expect(stateForFeedbackSignal('THUMBS_DOWN')).toBeNull();
    expect(stateForFeedbackSignal('CLEARED')).toBeNull();
  });
});

describe('CLEARED', () => {
  it('takes a vote back without calibrating the cited decision', () => {
    expect(feedbackSignalToDecisionFeedback('CLEARED')).toBeNull();
  });
});

describe('PR summaries', () => {
  const row = {
    repoId: '33333333-3333-3333-3333-333333333333',
    prNumber: 7,
    prTitle: 'Retry the import',
    author: 'dana',
    headSha: 'b'.repeat(40),
    total: 0,
    posted: 0,
    resolved: 0,
    dismissed: 0,
    maxOpenRank: null,
    lastStatus: 'failed',
    lastHeadSha: 'b'.repeat(40),
    lastFinishedAt: new Date('2026-01-03T00:00:00Z'),
    lastFindingsCount: null,
    latestActivityAt: new Date('2026-01-03T00:00:00Z'),
  };

  it('a recently failed last review needs attention, even with no findings — for a week', () => {
    const recent = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    const pr = mapPrRow({ ...row, lastFinishedAt: recent, latestActivityAt: recent });
    expect(pr.needsAttention).toBe(true);
    expect(pr.lastReview).toMatchObject({ status: 'failed', findingsCount: null });
    // Weeks old (merged or closed by now, or failing on every re-run): no longer.
    expect(mapPrRow(row).needsAttention).toBe(false);
  });

  it('a clean review is clear; a PR from before the ledger has no last review', () => {
    expect(mapPrRow({ ...row, lastStatus: 'completed', lastFindingsCount: 0 }).needsAttention).toBe(
      false,
    );
    const legacy = mapPrRow({
      ...row,
      total: 1,
      posted: 1,
      maxOpenRank: 3,
      lastStatus: null,
      lastHeadSha: null,
      lastFinishedAt: null,
    });
    expect(legacy.lastReview).toBeNull();
    expect(legacy.needsAttention).toBe(true);
    expect(legacy.maxOpenSeverity).toBe('HIGH');
  });

  it('summarizes a PR reviewed clean from its run alone', () => {
    const finishedAt = new Date('2026-01-04T00:00:00Z');
    const pr = summarizePr(row.repoId, 7, [], {
      status: 'completed',
      headSha: 'c'.repeat(40),
      finishedAt,
      findingsCount: 0,
      prTitle: 'Clean',
      prAuthor: 'erin',
    });
    expect(pr).toMatchObject({
      prTitle: 'Clean',
      author: 'erin',
      headSha: 'c'.repeat(40),
      total: 0,
      needsAttention: false,
      lastReview: { status: 'completed', findingsCount: 0 },
    });
    expect(pr.latestActivityAt).toEqual(finishedAt);
  });

  it('the later of the run and the findings is the last activity', () => {
    const finding = mapFindingRow(
      makeRow({ state: 'POSTED', updatedAt: new Date('2026-01-09T00:00:00Z') }),
    );
    const pr = summarizePr(row.repoId, 42, [finding], {
      status: 'completed',
      headSha: 'd'.repeat(40),
      finishedAt: new Date('2026-01-05T00:00:00Z'),
      findingsCount: 1,
      prTitle: null,
      prAuthor: null,
    });
    expect(pr.latestActivityAt).toEqual(new Date('2026-01-09T00:00:00Z'));
    expect(pr.headSha).toBe('d'.repeat(40)); // the last review's commit
    expect(pr.needsAttention).toBe(true);
    expect(pr.maxOpenSeverity).toBe('HIGH');
  });
});

describe('feedbackSignalToDecisionFeedback', () => {
  it('agreement and action reinforce the cited decision', () => {
    expect(feedbackSignalToDecisionFeedback('THUMBS_UP')).toBe('accept');
    expect(feedbackSignalToDecisionFeedback('RESOLVED')).toBe('accept');
  });

  it('disagreement and dismissal pull the cited decision down', () => {
    expect(feedbackSignalToDecisionFeedback('THUMBS_DOWN')).toBe('dismiss');
    expect(feedbackSignalToDecisionFeedback('DISMISSED')).toBe('dismiss');
  });
});
