import { describe, expect, it } from 'vitest';
import { demoKeys } from './api-keys';

describe('demoKeys', () => {
  it('shows an owner every key, with creators and last use', () => {
    const keys = demoKeys('me', 'owner');
    expect(keys.map((k) => k.createdByLogin)).toEqual(['me', 'alice', null, 'me']);
    expect(keys.some((k) => k.lastUsedAt && !k.revokedAt)).toBe(true);
    expect(keys.some((k) => k.revokedAt)).toBe(true);
  });

  it('shows a member only their own keys', () => {
    expect(demoKeys('me', 'member').every((k) => k.createdByLogin === 'me')).toBe(true);
  });

  it('shows a viewer none (viewers can’t mint keys)', () => {
    expect(demoKeys('me', 'viewer')).toEqual([]);
  });
});
