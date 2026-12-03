import { describe, expect, it } from 'vitest';
import { globMatch, globReachesDir, globToRegExp, scopeMatchesPaths } from './scope-match';

// Copied with the matcher from @repo/db (decision-repository.test.ts) to lock
// parity with the reviewer. Keep the two in sync.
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
