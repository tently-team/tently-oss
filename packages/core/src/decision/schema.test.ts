import { describe, expect, it } from 'vitest';
import {
  createDecisionSchema,
  decisionSchema,
  decisionScopeSchema,
  provenanceLinkSchema,
} from './schema.js';

describe('createDecisionSchema', () => {
  it('accepts a minimal EXPLICIT decision and fills defaults', () => {
    const parsed = createDecisionSchema.parse({
      title: 'api/ must not import db/ directly',
      tier: 'EXPLICIT',
    });
    expect(parsed.rationale).toBe('');
    expect(parsed.enforcement).toBe('ADVISORY');
    expect(parsed.scope).toEqual({ includePaths: [], excludePaths: [], modules: [] });
    expect(parsed.exemplars).toEqual([]);
    expect(parsed.provenance).toEqual([]);
  });

  it('rejects an empty title', () => {
    expect(() => createDecisionSchema.parse({ title: '', tier: 'EXPLICIT' })).toThrow();
  });

  it('rejects an unknown tier', () => {
    expect(() => createDecisionSchema.parse({ title: 'x', tier: 'GUESSED' })).toThrow();
  });

  it('preserves scope include/exclude paths', () => {
    const parsed = createDecisionSchema.parse({
      title: 'x',
      tier: 'MINED',
      scope: { includePaths: ['apps/api/**'], excludePaths: ['apps/api/legacy/**'] },
    });
    expect(parsed.scope.includePaths).toEqual(['apps/api/**']);
    expect(parsed.scope.excludePaths).toEqual(['apps/api/legacy/**']);
    expect(parsed.scope.modules).toEqual([]);
  });
});

describe('provenanceLinkSchema', () => {
  it('accepts a statistical receipt for an inferred decision', () => {
    const parsed = provenanceLinkSchema.parse({
      kind: 'INFERENCE',
      statistic: { conforming: 412, total: 412, note: 'all call sites go through repositories' },
    });
    expect(parsed.statistic?.conforming).toBe(412);
  });

  it('rejects a statistic with a non-positive total', () => {
    expect(() =>
      provenanceLinkSchema.parse({ kind: 'INFERENCE', statistic: { conforming: 0, total: 0 } }),
    ).toThrow();
  });
});

describe('decisionSchema', () => {
  it('round-trips a full decision and coerces date strings', () => {
    const parsed = decisionSchema.parse({
      id: '11111111-1111-1111-1111-111111111111',
      orgId: '22222222-2222-2222-2222-222222222222',
      repoId: '33333333-3333-3333-3333-333333333333',
      title: 'x',
      tier: 'EXPLICIT',
      status: 'ACTIVE',
      enforcement: 'BLOCKING',
      scope: { includePaths: ['a/**'], excludePaths: [], modules: [] },
      signals: {
        confidence: 0.9,
        reinforcement: 3,
        halfLifeDays: 180,
        acceptRate: 0.7,
      },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
    });
    expect(parsed.createdAt).toBeInstanceOf(Date);
    expect(parsed.version).toBe(1);
    expect(parsed.supersedesId).toBeNull();
  });

  it('rejects a confidence signal outside [0,1]', () => {
    const base = {
      id: '11111111-1111-1111-1111-111111111111',
      orgId: '22222222-2222-2222-2222-222222222222',
      repoId: '33333333-3333-3333-3333-333333333333',
      title: 'x',
      tier: 'EXPLICIT',
      status: 'ACTIVE',
      scope: { includePaths: [], excludePaths: [], modules: [] },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    expect(() => decisionSchema.parse({ ...base, signals: { confidence: 1.5 } })).toThrow();
  });
});

describe('decisionScopeSchema', () => {
  it('defaults all arrays to empty', () => {
    expect(decisionScopeSchema.parse({})).toEqual({
      includePaths: [],
      excludePaths: [],
      modules: [],
    });
  });
});
