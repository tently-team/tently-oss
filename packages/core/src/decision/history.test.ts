import { describe, expect, it } from 'vitest';
import { decisionEditAuditData, decisionEditAuditDataSchema } from './history.js';

const before = {
  title: 'api/ must not import db/ directly',
  rationale: 'Repository interfaces only.',
  enforcement: 'ADVISORY' as const,
  scope: { includePaths: ['apps/api/**'], excludePaths: [], modules: [] },
  exemplars: [{ path: 'apps/api/src/routes/decisions.ts' }],
};

describe('decisionEditAuditData', () => {
  it('records only the fields that changed, with a compact before → after', () => {
    const data = decisionEditAuditData(before, {
      title: 'api/ never imports db/',
      enforcement: 'BLOCKING',
      // Unchanged values are not edits.
      rationale: before.rationale,
      scope: { ...before.scope },
    });
    expect(data).toEqual({
      fields: ['title', 'enforcement'],
      title: { from: before.title, to: 'api/ never imports db/' },
      enforcement: { from: 'ADVISORY', to: 'BLOCKING' },
    });
    expect(decisionEditAuditDataSchema.safeParse(data).success).toBe(true);
  });

  it('notes a rationale change by length, never as a diff', () => {
    const data = decisionEditAuditData(before, { rationale: 'x'.repeat(5000) });
    expect(data).toEqual({
      fields: ['rationale'],
      rationale: { fromLength: before.rationale.length, toLength: 5000 },
    });
  });

  it('captures scope and exemplar changes, capping paths and strings', () => {
    const many = Array.from({ length: 30 }, (_, i) => `packages/p${i}/${'a'.repeat(300)}/**`);
    const data = decisionEditAuditData(before, {
      scope: { includePaths: many, excludePaths: ['legacy/**'], modules: [] },
      exemplars: [],
    });
    expect(data?.fields).toEqual(['scope', 'exemplars']);
    expect(data?.scope?.from.includePaths).toEqual(['apps/api/**']);
    expect(data?.scope?.to.includePaths).toHaveLength(10);
    expect(data?.scope?.to.includePaths[0]?.length).toBeLessThanOrEqual(201);
    expect(data?.scope?.to.excludePaths).toEqual(['legacy/**']);
    expect(data?.exemplars).toEqual({ from: 1, to: 0 });
    expect(decisionEditAuditDataSchema.safeParse(data).success).toBe(true);
  });

  it('is null when nothing editable changed', () => {
    expect(decisionEditAuditData(before, {})).toBeNull();
    expect(decisionEditAuditData(before, { status: 'ACTIVE' })).toBeNull();
    expect(
      decisionEditAuditData(before, {
        title: before.title,
        exemplars: [{ path: 'apps/api/src/routes/decisions.ts' }],
      }),
    ).toBeNull();
  });
});
