import { describe, expect, it } from 'vitest';
import {
  type RepoBranchConfig,
  matchesBranchGlob,
  repoBranchConfigSchema,
  shouldReviewBase,
} from './branch-targeting.js';

const config = (over: Partial<RepoBranchConfig> = {}): RepoBranchConfig => ({
  mode: 'default_only',
  patterns: [],
  ...over,
});

describe('shouldReviewBase', () => {
  it('default_only reviews only the default branch', () => {
    const c = config({ mode: 'default_only' });
    expect(shouldReviewBase('main', 'main', c)).toBe(true);
    expect(shouldReviewBase('develop', 'main', c)).toBe(false);
    expect(shouldReviewBase('feature/x', 'main', c)).toBe(false);
  });

  it('honors a non-main default branch', () => {
    const c = config({ mode: 'default_only' });
    expect(shouldReviewBase('trunk', 'trunk', c)).toBe(true);
    expect(shouldReviewBase('main', 'trunk', c)).toBe(false);
  });

  it('all reviews every base branch', () => {
    const c = config({ mode: 'all' });
    expect(shouldReviewBase('main', 'main', c)).toBe(true);
    expect(shouldReviewBase('develop', 'main', c)).toBe(true);
    expect(shouldReviewBase('any/thing', 'main', c)).toBe(true);
  });

  it('custom reviews the default branch plus matching patterns', () => {
    const c = config({ mode: 'custom', patterns: ['develop', 'release/*'] });
    // Default branch always reviewed, even if not in patterns.
    expect(shouldReviewBase('main', 'main', c)).toBe(true);
    expect(shouldReviewBase('develop', 'main', c)).toBe(true);
    expect(shouldReviewBase('release/1.2', 'main', c)).toBe(true);
    // Not listed → skipped.
    expect(shouldReviewBase('feature/x', 'main', c)).toBe(false);
    expect(shouldReviewBase('hotfix/y', 'main', c)).toBe(false);
  });

  it('custom cannot silence the default branch', () => {
    const c = config({ mode: 'custom', patterns: ['release/*'] });
    expect(shouldReviewBase('main', 'main', c)).toBe(true);
  });
});

describe('matchesBranchGlob', () => {
  it('* matches within a single path segment only', () => {
    expect(matchesBranchGlob('release/*', 'release/1.2')).toBe(true);
    expect(matchesBranchGlob('release/*', 'release/1.2/rc1')).toBe(false);
    expect(matchesBranchGlob('release/*', 'release/')).toBe(true);
  });

  it('** matches across path segments', () => {
    expect(matchesBranchGlob('release/**', 'release/1.2')).toBe(true);
    expect(matchesBranchGlob('release/**', 'release/1.2/rc1')).toBe(true);
  });

  it('matches exact names and escapes regex metacharacters', () => {
    expect(matchesBranchGlob('main', 'main')).toBe(true);
    expect(matchesBranchGlob('main', 'maintenance')).toBe(false);
    expect(matchesBranchGlob('v1.2.x', 'v1.2.x')).toBe(true);
    expect(matchesBranchGlob('v1.2.x', 'v1a2ax')).toBe(false);
  });

  it('collapses consecutive wildcards to a single token', () => {
    // `****` should behave like `**` (cross-segment), not compile to `.*.*.*.*`.
    expect(matchesBranchGlob('release/****', 'release/1.2/rc1')).toBe(true);
    expect(matchesBranchGlob('****', 'anything/at/all')).toBe(true);
  });

  it('stays linear against a pathological all-wildcard pattern (ReDoS guard)', () => {
    // Adjacent `.*` groups backtrack catastrophically; the run-collapsing compile
    // must keep this near-instant. A pre-fix compile hangs the process here.
    const pattern = '*'.repeat(60);
    const ref = 'a'.repeat(80);
    const start = Date.now();
    const result = matchesBranchGlob(pattern, ref);
    expect(Date.now() - start).toBeLessThan(1000);
    // A pure wildcard run matches anything — the point is it returns *fast*.
    expect(result).toBe(true);
  });

  it('stays linear when a literal suffix forces a non-match', () => {
    // `**...X` against a ref that lacks the trailing literal is the classic
    // backtracking trigger; must still return quickly.
    const pattern = `${'*'.repeat(40)}X`;
    const ref = 'a'.repeat(60);
    const start = Date.now();
    expect(matchesBranchGlob(pattern, ref)).toBe(false);
    expect(Date.now() - start).toBeLessThan(1000);
  });
});

describe('repoBranchConfigSchema', () => {
  it('accepts default_only / all with no patterns', () => {
    expect(repoBranchConfigSchema.safeParse({ mode: 'default_only', patterns: [] }).success).toBe(
      true,
    );
    expect(repoBranchConfigSchema.safeParse({ mode: 'all', patterns: [] }).success).toBe(true);
  });

  it('requires at least one pattern for custom', () => {
    expect(repoBranchConfigSchema.safeParse({ mode: 'custom', patterns: [] }).success).toBe(false);
    expect(
      repoBranchConfigSchema.safeParse({ mode: 'custom', patterns: ['develop'] }).success,
    ).toBe(true);
  });

  it('rejects blank patterns', () => {
    expect(repoBranchConfigSchema.safeParse({ mode: 'custom', patterns: ['  '] }).success).toBe(
      false,
    );
  });

  it('bounds per-pattern length (ReDoS guard) and array size', () => {
    expect(
      repoBranchConfigSchema.safeParse({ mode: 'custom', patterns: ['*'.repeat(201)] }).success,
    ).toBe(false);
    expect(
      repoBranchConfigSchema.safeParse({
        mode: 'custom',
        patterns: Array.from({ length: 51 }, () => 'x'),
      }).success,
    ).toBe(false);
  });
});
