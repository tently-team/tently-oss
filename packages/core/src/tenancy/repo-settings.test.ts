import { describe, expect, it } from 'vitest';
import {
  BUILT_IN_REPO_DEFAULTS,
  newRepoSettings,
  repoBulkSettingsSchema,
  repoDefaultsSchema,
  suggestOnboardingMode,
} from './repo-settings.js';

describe('repoDefaultsSchema', () => {
  it('accepts the built-in defaults', () => {
    expect(repoDefaultsSchema.parse(BUILT_IN_REPO_DEFAULTS)).toEqual(BUILT_IN_REPO_DEFAULTS);
  });

  it('needs a pattern for custom branch targeting, like a repo does', () => {
    const custom = { ...BUILT_IN_REPO_DEFAULTS, reviewBranchMode: 'custom' as const };
    expect(repoDefaultsSchema.safeParse(custom).success).toBe(false);
    expect(
      repoDefaultsSchema.safeParse({ ...custom, reviewBranchPatterns: ['release/*'] }).success,
    ).toBe(true);
  });

  it('bounds the PR budget to 1–1000', () => {
    for (const [prMiningLimit, ok] of [
      [0, false],
      [1, true],
      [1000, true],
      [1001, false],
    ] as const) {
      expect(
        repoDefaultsSchema.safeParse({ ...BUILT_IN_REPO_DEFAULTS, prMiningLimit }).success,
      ).toBe(ok);
    }
  });
});

describe('newRepoSettings', () => {
  it('copies every repo setting, and only them (not "new repos start on")', () => {
    const settings = newRepoSettings({
      ...BUILT_IN_REPO_DEFAULTS,
      newRepoEnabled: true,
      reviewTriggerMode: 'manual',
      reviewCheckMode: 'blocking',
      reviewDependencyPrs: true,
      prMiningLimit: 30,
    });
    expect(settings).toEqual({
      reviewTriggerMode: 'manual',
      reviewCheckMode: 'blocking',
      reviewBranchMode: 'default_only',
      reviewBranchPatterns: [],
      reviewDependencyPrs: true,
      prMiningLimit: 30,
    });
  });

  it('keeps branch patterns only in custom mode', () => {
    expect(
      newRepoSettings({
        ...BUILT_IN_REPO_DEFAULTS,
        reviewBranchMode: 'all',
        reviewBranchPatterns: ['stale/*'],
      }).reviewBranchPatterns,
    ).toEqual([]);
    expect(
      newRepoSettings({
        ...BUILT_IN_REPO_DEFAULTS,
        reviewBranchMode: 'custom',
        reviewBranchPatterns: ['release/*'],
      }).reviewBranchPatterns,
    ).toEqual(['release/*']);
  });

  it('is a valid bulk settings patch ("apply to all")', () => {
    expect(repoBulkSettingsSchema.safeParse(newRepoSettings(BUILT_IN_REPO_DEFAULTS)).success).toBe(
      true,
    );
  });
});

describe('repoBulkSettingsSchema', () => {
  it('takes branch patterns only with a mode, and custom only with a pattern', () => {
    const parse = (s: object) => repoBulkSettingsSchema.safeParse(s).success;
    expect(parse({ reviewBranchPatterns: ['release/*'] })).toBe(false);
    expect(parse({ reviewBranchMode: 'custom' })).toBe(false);
    expect(parse({ reviewBranchMode: 'custom', reviewBranchPatterns: ['release/*'] })).toBe(true);
    expect(parse({ reviewBranchMode: 'all' })).toBe(true);
    expect(parse({ prMiningLimit: 0 })).toBe(false);
    expect(parse({})).toBe(false);
  });
});

describe('suggestOnboardingMode', () => {
  const base = { picked: null, newRepos: 3, defaultMode: 'on_open' } as const;

  it('keeps the mode picked before installing', () => {
    expect(suggestOnboardingMode({ ...base, picked: 'on_open_and_commit', newRepos: 200 })).toBe(
      'on_open_and_commit',
    );
  });

  it("uses the workspace's default for a few repos", () => {
    expect(suggestOnboardingMode(base)).toBe('on_open');
    expect(suggestOnboardingMode({ ...base, newRepos: 10 })).toBe('on_open');
  });

  it('goes mention-only for a big install', () => {
    expect(suggestOnboardingMode({ ...base, newRepos: 11 })).toBe('manual');
  });
});
