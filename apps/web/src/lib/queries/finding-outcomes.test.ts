import { describe, expect, it } from 'vitest';
import type { Finding } from '../types';
import { acceptRate, tallyOutcomes } from './finding-outcomes';

const now = new Date('2026-10-18T12:00:00.000Z');
const daysAgo = (d: number) => new Date(now.getTime() - d * 86_400_000).toISOString();
const finding = (over: Partial<Finding>): Finding =>
  ({
    id: Math.random().toString(),
    state: 'POSTED',
    feedback: null,
    createdAt: daysAgo(1),
    ...over,
  }) as Finding;

describe('tallyOutcomes', () => {
  const findings = [
    finding({ feedback: 'THUMBS_UP' }),
    finding({ feedback: 'THUMBS_DOWN', state: 'DISMISSED' }),
    finding({ state: 'RESOLVED' }),
    finding({ feedback: 'THUMBS_UP', createdAt: daysAgo(30) }),
  ];

  it('counts raised, resolved and votes over every finding', () => {
    expect(tallyOutcomes(findings, undefined, now)).toEqual({
      total: 4,
      resolved: 1,
      helpful: 2,
      notHelpful: 1,
    });
  });

  it('narrows to findings raised in the window', () => {
    expect(tallyOutcomes(findings, 7, now)).toEqual({
      total: 3,
      resolved: 1,
      helpful: 1,
      notHelpful: 1,
    });
  });
});

describe('acceptRate', () => {
  it('is the 👍 share of voted findings', () => {
    expect(acceptRate({ helpful: 3, notHelpful: 1 })).toBe(75);
  });

  it('is null until someone votes (shown as —, not 0%)', () => {
    expect(acceptRate({ helpful: 0, notHelpful: 0 })).toBeNull();
  });
});
