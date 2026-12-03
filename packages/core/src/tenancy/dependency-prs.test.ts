import { describe, expect, it } from 'vitest';
import { DEFAULT_REVIEW_DEPENDENCY_PRS, isDependencyUpdatePr } from './dependency-prs.js';

describe('isDependencyUpdatePr', () => {
  it('matches update bots by author, whatever the branch', () => {
    for (const login of ['dependabot[bot]', 'renovate[bot]', 'Renovate-Bot', 'snyk-bot']) {
      expect(
        isDependencyUpdatePr({ authorLogin: login, headRef: 'chore/x', headInRepo: true }),
      ).toBe(true);
    }
  });

  it('matches the update tools’ branch naming in the repo itself', () => {
    expect(
      isDependencyUpdatePr({
        authorLogin: 'ops-user',
        headRef: 'renovate/react-19.x',
        headInRepo: true,
      }),
    ).toBe(true);
    expect(
      isDependencyUpdatePr({
        authorLogin: null,
        headRef: 'dependabot/npm_and_yarn/zod-4.1.0',
        headInRepo: true,
      }),
    ).toBe(true);
  });

  it('ignores the branch naming on a fork, so a contributor can’t skip review with it', () => {
    expect(
      isDependencyUpdatePr({ authorLogin: 'someone', headRef: 'renovate/x', headInRepo: false }),
    ).toBe(false);
  });

  it('leaves human PRs and other bots alone', () => {
    expect(
      isDependencyUpdatePr({
        authorLogin: 'octocat',
        headRef: 'feat/renovate-ui',
        headInRepo: true,
      }),
    ).toBe(false);
    expect(
      isDependencyUpdatePr({
        authorLogin: 'github-actions[bot]',
        headRef: 'release',
        headInRepo: true,
      }),
    ).toBe(false);
  });

  it('is off by default', () => {
    expect(DEFAULT_REVIEW_DEPENDENCY_PRS).toBe(false);
  });
});
