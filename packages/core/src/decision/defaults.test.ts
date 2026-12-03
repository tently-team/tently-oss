import { describe, expect, it } from 'vitest';
import {
  applyCreateDefaults,
  buildSignals,
  defaultConfidenceForTier,
  defaultStatusForTier,
  effectiveWeight,
  recencyDecay,
  restoredStatus,
  tierOnApproval,
} from './defaults.js';
import type { Decision } from './schema.js';

describe('curation transitions', () => {
  it('approving ratifies a PROPOSED-tier inference as EXPLICIT and keeps other origins', () => {
    expect(tierOnApproval('PROPOSED')).toBe('EXPLICIT');
    expect(tierOnApproval('MINED')).toBe('MINED');
    expect(tierOnApproval('MANUAL')).toBe('MANUAL');
    expect(tierOnApproval('EXPLICIT')).toBe('EXPLICIT');
  });

  it('restore undoes reject (back to the queue) and archive (back to active)', () => {
    expect(restoredStatus('REJECTED')).toBe('PROPOSED');
    expect(restoredStatus('ARCHIVED')).toBe('ACTIVE');
  });

  it('has nothing to restore for live or superseded decisions', () => {
    expect(restoredStatus('ACTIVE')).toBeNull();
    expect(restoredStatus('PROPOSED')).toBeNull();
    expect(restoredStatus('SUPERSEDED')).toBeNull();
  });
});

describe('tier defaults', () => {
  it('PROPOSED decisions default to PROPOSED status; others to ACTIVE', () => {
    expect(defaultStatusForTier('PROPOSED')).toBe('PROPOSED');
    expect(defaultStatusForTier('EXPLICIT')).toBe('ACTIVE');
    expect(defaultStatusForTier('MINED')).toBe('ACTIVE');
  });

  it('confidence baselines descend EXPLICIT > MINED > PROPOSED', () => {
    expect(defaultConfidenceForTier('EXPLICIT')).toBeGreaterThan(defaultConfidenceForTier('MINED'));
    expect(defaultConfidenceForTier('MINED')).toBeGreaterThan(defaultConfidenceForTier('PROPOSED'));
  });
});

describe('buildSignals', () => {
  it('fills tier defaults when unspecified', () => {
    const s = buildSignals('EXPLICIT');
    expect(s.confidence).toBe(0.9);
    expect(s.reinforcement).toBe(0);
    expect(s.halfLifeDays).toBe(180);
    expect(s.acceptRate).toBeNull();
  });

  it('respects a provided partial override', () => {
    const s = buildSignals('MINED', { confidence: 0.42, acceptRate: 0.8 });
    expect(s.confidence).toBe(0.42);
    expect(s.acceptRate).toBe(0.8);
  });
});

describe('applyCreateDefaults', () => {
  it('derives status and signals from the tier', () => {
    const { status, signals } = applyCreateDefaults({
      title: 'x',
      rationale: '',
      tier: 'PROPOSED',
      enforcement: 'ADVISORY',
      scope: { includePaths: [], excludePaths: [], modules: [] },
      exemplars: [],
      provenance: [],
    });
    expect(status).toBe('PROPOSED');
    expect(signals.confidence).toBe(0.5);
  });
});

describe('recencyDecay', () => {
  it('is 1 at age 0 and 0.5 at one half-life', () => {
    expect(recencyDecay(0, 180)).toBe(1);
    expect(recencyDecay(180, 180)).toBeCloseTo(0.5, 6);
    expect(recencyDecay(360, 180)).toBeCloseTo(0.25, 6);
  });
});

describe('effectiveWeight', () => {
  const now = new Date('2026-06-01T00:00:00.000Z');

  function decisionWith(signals: Partial<Decision['signals']>, createdAt: Date): Decision {
    return {
      signals: {
        confidence: 0.9,
        reinforcement: 0,
        halfLifeDays: 180,
        acceptRate: null,
        ...signals,
      },
      createdAt,
    } as Decision;
  }

  it('is bounded to [0,1]', () => {
    const d = decisionWith({ confidence: 1, reinforcement: 100, acceptRate: 1 }, now);
    const w = effectiveWeight(d, now);
    expect(w).toBeGreaterThanOrEqual(0);
    expect(w).toBeLessThanOrEqual(1);
  });

  it('decays with age', () => {
    const fresh = effectiveWeight(decisionWith({}, now), now);
    const old = effectiveWeight(decisionWith({}, new Date('2025-06-01T00:00:00.000Z')), now);
    expect(fresh).toBeGreaterThan(old);
  });

  it('a high accept-rate lifts weight above a low accept-rate', () => {
    const high = effectiveWeight(decisionWith({ acceptRate: 0.9 }, now), now);
    const low = effectiveWeight(decisionWith({ acceptRate: 0.1 }, now), now);
    expect(high).toBeGreaterThan(low);
  });
});
