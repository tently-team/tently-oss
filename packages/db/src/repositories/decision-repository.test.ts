import type { DecisionSignals } from '@repo/core';
import { describe, expect, it } from 'vitest';
import type { DecisionRow } from '../schema/decisions.js';
import {
  applyFeedbackToSignals,
  clamp01,
  decisionFilterConds,
  escapeLike,
  globMatch,
  globReachesDir,
  globToRegExp,
  mapDecisionRow,
  revertFeedbackOnSignals,
  scopeMatchesPaths,
} from './decision-repository.js';

/** A fully-populated row stand-in for the mapping tests (no DB needed). */
function makeRow(overrides: Partial<DecisionRow> = {}): DecisionRow {
  return {
    id: '11111111-1111-1111-1111-111111111111',
    orgId: '22222222-2222-2222-2222-222222222222',
    repoId: '33333333-3333-3333-3333-333333333333',
    title: 'api/ must not import db/ directly',
    rationale: 'Keep the layering hexagonal.',
    tier: 'EXPLICIT',
    status: 'ACTIVE',
    kind: 'BOUNDARY',
    scope: { includePaths: ['apps/api/**'], excludePaths: [], modules: [] },
    exemplars: [{ path: 'apps/api/src/index.ts' }],
    provenance: [{ kind: 'ADR', label: 'ADR-014' }],
    signals: {
      confidence: 0.9,
      reinforcement: 2,
      halfLifeDays: 180,
      acceptRate: null,
    },
    includePaths: ['apps/api/**'],
    excludePaths: [],
    embedding: null,
    version: 1,
    supersedesId: null,
    supersededById: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-02T00:00:00Z'),
    ...overrides,
  };
}

describe('mapDecisionRow', () => {
  it('maps a row onto a validated Decision', () => {
    const decision = mapDecisionRow(makeRow());
    expect(decision.id).toBe('11111111-1111-1111-1111-111111111111');
    expect(decision.tier).toBe('EXPLICIT');
    expect(decision.status).toBe('ACTIVE');
    expect(decision.scope.includePaths).toEqual(['apps/api/**']);
    expect(decision.signals.confidence).toBe(0.9);
    expect(decision.createdAt).toBeInstanceOf(Date);
  });

  it('coerces timestamp strings to Date', () => {
    const decision = mapDecisionRow(
      makeRow({ createdAt: '2026-01-01T00:00:00Z' as unknown as Date }),
    );
    expect(decision.createdAt).toBeInstanceOf(Date);
    expect(decision.createdAt.getUTCFullYear()).toBe(2026);
  });

  it('rejects a row with an invalid tier', () => {
    expect(() => mapDecisionRow(makeRow({ tier: 'BOGUS' }))).toThrow();
  });
});

describe('globToRegExp / globMatch', () => {
  it('`*` stays within a segment', () => {
    expect(globMatch('apps/*', 'apps/api')).toBe(true);
    expect(globMatch('apps/*', 'apps/api/index.ts')).toBe(false);
  });

  it('`**` crosses segments, including zero', () => {
    expect(globMatch('apps/api/**', 'apps/api/index.ts')).toBe(true);
    expect(globMatch('apps/api/**', 'apps/api/routes/v1/get.ts')).toBe(true);
    expect(globMatch('apps/api/**', 'apps/web/index.ts')).toBe(false);
  });

  it('handles mid-path wildcards and suffix globs', () => {
    expect(globMatch('packages/*/src/**', 'packages/db/src/client.ts')).toBe(true);
    expect(globMatch('packages/*/src/**', 'packages/db/dist/client.ts')).toBe(false);
    expect(globMatch('**/*.test.ts', 'a/b/c.test.ts')).toBe(true);
    expect(globMatch('**/*.test.ts', 'c.test.ts')).toBe(true);
    expect(globMatch('**/*.test.ts', 'c.ts')).toBe(false);
  });

  it('escapes regex metacharacters in literals', () => {
    expect(globToRegExp('a.b').test('axb')).toBe(false);
    expect(globMatch('a.b', 'a.b')).toBe(true);
  });
});

describe('scopeMatchesPaths', () => {
  const scope = { includePaths: ['apps/api/**'], excludePaths: ['apps/api/legacy/**'] };

  it('matches when an includePath glob hits a path', () => {
    expect(scopeMatchesPaths(scope, ['apps/api/routes/get.ts'])).toBe(true);
  });

  it('does not match when no includePath hits', () => {
    expect(scopeMatchesPaths(scope, ['apps/web/index.ts'])).toBe(false);
  });

  it('is vetoed when an excludePath matches', () => {
    expect(scopeMatchesPaths(scope, ['apps/api/legacy/old.ts'])).toBe(false);
  });

  it('still matches through the other paths when one path is exempt', () => {
    expect(scopeMatchesPaths(scope, ['apps/api/legacy/old.ts', 'apps/api/routes/get.ts'])).toBe(
      true,
    );
  });

  it('matches everything when no paths are supplied', () => {
    expect(scopeMatchesPaths(scope, [])).toBe(true);
  });

  it('treats empty includePaths as repo-wide (matches any path)', () => {
    expect(scopeMatchesPaths({ includePaths: [], excludePaths: [] }, ['apps/web/index.ts'])).toBe(
      true,
    );
  });

  it('still honors excludePaths on an unscoped decision', () => {
    expect(
      scopeMatchesPaths({ includePaths: [], excludePaths: ['apps/api/legacy/**'] }, [
        'apps/api/legacy/old.ts',
      ]),
    ).toBe(false);
  });

  describe('directory paths', () => {
    const reviewer = { includePaths: ['packages/reviewer/**'], excludePaths: [] };

    it('matches a bare directory against a glob scoped to it', () => {
      expect(scopeMatchesPaths(reviewer, ['packages/reviewer'])).toBe(true);
      expect(scopeMatchesPaths(reviewer, ['packages/reviewer/'])).toBe(true);
      expect(scopeMatchesPaths(reviewer, ['./packages/reviewer'])).toBe(true);
    });

    it('matches a parent directory and a subdirectory of the scope', () => {
      expect(scopeMatchesPaths(reviewer, ['packages'])).toBe(true);
      expect(scopeMatchesPaths(reviewer, ['packages/reviewer/src'])).toBe(true);
    });

    it('does not match a sibling directory', () => {
      expect(scopeMatchesPaths(reviewer, ['packages/core'])).toBe(false);
      expect(scopeMatchesPaths(reviewer, ['packages/reviewers'])).toBe(false);
    });

    it('is vetoed only when an excludePath covers the whole directory', () => {
      expect(scopeMatchesPaths(scope, ['apps/api/legacy'])).toBe(false);
      expect(
        scopeMatchesPaths({ includePaths: ['apps/api/**'], excludePaths: ['apps/api/*.ts'] }, [
          'apps/api',
        ]),
      ).toBe(true);
    });

    it('leaves file paths on exact glob matching', () => {
      expect(
        scopeMatchesPaths({ includePaths: ['src/**/*.test.ts'], excludePaths: [] }, ['src/a.ts']),
      ).toBe(false);
    });

    it('keeps an exact-name exclude on an extension-less file', () => {
      const makefile = { includePaths: ['apps/api/**'], excludePaths: ['apps/api/Makefile'] };
      expect(scopeMatchesPaths(makefile, ['apps/api/Makefile'])).toBe(false);
      expect(
        scopeMatchesPaths({ includePaths: ['**/Dockerfile'], excludePaths: [] }, ['Dockerfile']),
      ).toBe(true);
    });

    it('reads a trailing slash as a directory only', () => {
      const dotted = { includePaths: ['packages/foo.js/**'], excludePaths: [] };
      expect(scopeMatchesPaths(dotted, ['packages/foo.js'])).toBe(false);
      expect(scopeMatchesPaths(dotted, ['packages/foo.js/'])).toBe(true);
    });

    it('treats the repo root as a directory every glob reaches', () => {
      for (const root of ['.', './', '']) {
        expect(scopeMatchesPaths(reviewer, [root])).toBe(true);
      }
      expect(scopeMatchesPaths({ includePaths: ['**'], excludePaths: ['**'] }, ['.'])).toBe(false);
    });

    it('lets a one-level exclude veto the directory', () => {
      expect(
        scopeMatchesPaths({ includePaths: ['apps/api/**'], excludePaths: ['apps/api/legacy/*'] }, [
          'apps/api/legacy',
        ]),
      ).toBe(false);
    });
  });
});

describe('globReachesDir', () => {
  it('follows wildcard segments and stops at **', () => {
    expect(globReachesDir('packages/*/src/**', 'packages/reviewer')).toBe(true);
    expect(globReachesDir('**/*.ts', 'packages/reviewer')).toBe(true);
    expect(globReachesDir('packages/reviewer/src/a.ts', 'packages/reviewer')).toBe(true);
  });

  it('rejects globs that stop above or miss the directory', () => {
    expect(globReachesDir('*.md', 'docs')).toBe(false);
    expect(globReachesDir('packages', 'packages/reviewer')).toBe(false);
    expect(globReachesDir('packages/core/**', 'packages/reviewer')).toBe(false);
  });
});

describe('decisionFilterConds', () => {
  const ORG = '22222222-2222-2222-2222-222222222222';

  /** Flatten the fragments to one inspectable SQL string + its bound values. */
  function textCond(query: string) {
    const conds = decisionFilterConds({ orgId: ORG, query });
    // [0] is always the org scope; the text predicate is the last fragment.
    const cond = conds[conds.length - 1]!;
    return { sql: cond.sql, values: cond.values };
  }

  it('searches every column the dashboard renders, provenance included', () => {
    const { sql } = textCond('frontend-data-requests.md');
    expect(sql).toContain('title ILIKE');
    expect(sql).toContain('rationale ILIKE');
    expect(sql).toContain('array_to_string(include_paths');
    expect(sql).toContain('array_to_string(exclude_paths');
    // The path the UI shows for a repo-wide decision lives in provenance.
    expect(sql).toContain("link->>'ref' ILIKE");
    expect(sql).toContain("link->>'label' ILIKE");
  });

  it('reads provenance per element, never as serialized jsonb', () => {
    // `provenance::text ILIKE '%ref%'` would match the JSON keys and the `kind`
    // enum, so every decision would match `ref`/`label`/`doc`.
    const { sql } = textCond('ref');
    expect(sql).not.toContain('provenance::text');
    expect(sql).toContain('jsonb_array_elements');
    // A non-array jsonb value must not blow the whole query up.
    expect(sql).toContain("jsonb_typeof(provenance) = 'array'");
  });

  it('binds the slash-stripped pattern to the path and provenance tests', () => {
    const { values } = textCond('/src/core');
    // Title/rationale keep the raw needle; path-ish tests drop leading slashes.
    expect(values).toContain('%/src/core%');
    expect(values.filter((v) => v === '%src/core%')).toHaveLength(4);
  });

  it('escapes LIKE wildcards so a literal % or _ cannot widen the match', () => {
    expect(escapeLike('100%_raw')).toBe('100\\%\\_raw');
    const { values } = textCond('a%b');
    expect(values).toContain('%a\\%b%');
  });

  it('omits the text predicate entirely for a blank query', () => {
    expect(decisionFilterConds({ orgId: ORG, query: '   ' })).toHaveLength(1);
    expect(decisionFilterConds({ orgId: ORG })).toHaveLength(1);
  });
});

describe('revertFeedbackOnSignals', () => {
  const base: DecisionSignals = {
    confidence: 0.8,
    reinforcement: 1,
    halfLifeDays: 180,
    acceptRate: 0.6,
  };

  it('undoes a vote exactly: apply then revert is where it started', () => {
    for (const vote of ['accept', 'dismiss'] as const) {
      const back = revertFeedbackOnSignals(applyFeedbackToSignals(base, vote), vote);
      expect(back.reinforcement).toBe(base.reinforcement);
      expect(back.acceptRate).toBeCloseTo(0.6, 10);
    }
  });

  it('never takes reinforcement below zero, and leaves other feedback alone', () => {
    expect(revertFeedbackOnSignals({ ...base, reinforcement: 0 }, 'accept').reinforcement).toBe(0);
    expect(revertFeedbackOnSignals(base, 'flag')).toEqual(base);
  });
});

describe('applyFeedbackToSignals', () => {
  const base: DecisionSignals = {
    confidence: 0.8,
    reinforcement: 1,
    halfLifeDays: 180,
    acceptRate: null,
  };

  it('accept reinforces and lifts accept-rate from the 0.5 seed', () => {
    const next = applyFeedbackToSignals(base, 'accept');
    expect(next.reinforcement).toBe(2);
    expect(next.acceptRate).toBeCloseTo(0.65, 5);
  });

  it('dismiss pulls accept-rate down without touching reinforcement', () => {
    const next = applyFeedbackToSignals(base, 'dismiss');
    expect(next.reinforcement).toBe(1);
    expect(next.acceptRate).toBeCloseTo(0.35, 5);
  });

  it('override dents confidence and lowers accept-rate', () => {
    const next = applyFeedbackToSignals(base, 'override');
    expect(next.confidence).toBeCloseTo(0.75, 5);
    expect(next.acceptRate).toBeCloseTo(0.35, 5);
  });

  it('flag only dents confidence', () => {
    const next = applyFeedbackToSignals(base, 'flag');
    expect(next.confidence).toBeCloseTo(0.7, 5);
    expect(next.acceptRate).toBeNull();
  });

  it('keeps all signals in range', () => {
    const low: DecisionSignals = { ...base, confidence: 0.02, acceptRate: 0.98 };
    const next = applyFeedbackToSignals(low, 'flag');
    expect(next.confidence).toBe(0);
    expect(clamp01(next.acceptRate ?? 0)).toBe(next.acceptRate);
  });
});
