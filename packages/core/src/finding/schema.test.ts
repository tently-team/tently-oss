import { describe, expect, it } from 'vitest';
import { clampSeverityForEnforcement, findingSchema } from './schema.js';

describe('findingSchema', () => {
  const base = {
    category: 'REGRESSION',
    severity: 'HIGH',
    confidence: 0.9,
    title: 'Caller not updated for new required parameter',
    body: 'user-insert-api.ts added a required `tenantId`; 3 callers still pass 2 args.',
    location: { path: 'apps/api/src/routes/users.ts', line: 42 },
    evidence: [
      { path: 'apps/api/src/routes/users.ts', startLine: 42, quote: 'insertUser(db, name, email)' },
    ],
  };

  it('parses a valid regression finding and defaults impactedSymbolUids to []', () => {
    const f = findingSchema.parse(base);
    expect(f.category).toBe('REGRESSION');
    expect(f.impactedSymbolUids).toEqual([]);
    expect(f.decisionId).toBeUndefined();
  });

  it('accepts a drift finding citing a decision', () => {
    const f = findingSchema.parse({
      ...base,
      category: 'DRIFT',
      severity: 'MEDIUM',
      decisionId: '11111111-1111-1111-1111-111111111111',
      impactedSymbolUids: undefined,
    });
    expect(f.decisionId).toBe('11111111-1111-1111-1111-111111111111');
  });

  it('rejects confidence outside [0,1]', () => {
    expect(() => findingSchema.parse({ ...base, confidence: 1.5 })).toThrow();
  });

  it('rejects an unknown category', () => {
    expect(() => findingSchema.parse({ ...base, category: 'STYLE' })).toThrow();
  });

  it('rejects a non-uuid decisionId', () => {
    expect(() => findingSchema.parse({ ...base, category: 'DRIFT', decisionId: 'nope' })).toThrow();
  });

  it('rejects a finding with no evidence', () => {
    expect(() => findingSchema.parse({ ...base, evidence: [] })).toThrow();
  });
});

describe('clampSeverityForEnforcement', () => {
  it('caps an ADVISORY decision at LOW — the 305-lines-vs-300 case', () => {
    expect(clampSeverityForEnforcement('CRITICAL', 'ADVISORY')).toBe('LOW');
    expect(clampSeverityForEnforcement('HIGH', 'ADVISORY')).toBe('LOW');
    expect(clampSeverityForEnforcement('MEDIUM', 'ADVISORY')).toBe('LOW');
  });

  it('never raises a severity that is already at or below the ceiling', () => {
    expect(clampSeverityForEnforcement('LOW', 'ADVISORY')).toBe('LOW');
    expect(clampSeverityForEnforcement('INFO', 'ADVISORY')).toBe('INFO');
  });

  it('leaves BLOCKING decisions uncapped', () => {
    expect(clampSeverityForEnforcement('CRITICAL', 'BLOCKING')).toBe('CRITICAL');
    expect(clampSeverityForEnforcement('HIGH', 'BLOCKING')).toBe('HIGH');
  });

  it('leaves findings that cite no decision alone (regressions)', () => {
    expect(clampSeverityForEnforcement('HIGH', undefined)).toBe('HIGH');
    expect(clampSeverityForEnforcement('CRITICAL', undefined)).toBe('CRITICAL');
  });
});
