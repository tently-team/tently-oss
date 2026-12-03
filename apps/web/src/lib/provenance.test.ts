import { describe, expect, it } from 'vitest';
import {
  findingGithubUrl,
  githubFileUrl,
  githubPathUrl,
  githubPrUrl,
  provenanceLinkLabel,
  provenanceUrl,
} from './provenance';
import type { Repo } from './types';

const repo = { fullName: 'acme/web', defaultBranch: 'main' } as Pick<
  Repo,
  'fullName' | 'defaultBranch'
>;

describe('provenanceUrl', () => {
  it('passes through an already-absolute ref', () => {
    expect(
      provenanceUrl({ kind: 'COMMIT', ref: 'https://github.com/a/b/commit/deadbeef' }, repo),
    ).toBe('https://github.com/a/b/commit/deadbeef');
  });

  it('builds a PR url from a bare number or #number', () => {
    expect(provenanceUrl({ kind: 'PR', ref: '33' }, repo)).toBe(
      'https://github.com/acme/web/pull/33',
    );
    expect(provenanceUrl({ kind: 'PR', ref: '#33' }, repo)).toBe(
      'https://github.com/acme/web/pull/33',
    );
  });

  it('builds an issue url from a number', () => {
    expect(provenanceUrl({ kind: 'ISSUE', ref: '7' }, repo)).toBe(
      'https://github.com/acme/web/issues/7',
    );
  });

  it('builds a commit url from a sha', () => {
    expect(
      provenanceUrl({ kind: 'COMMIT', ref: '1e0fe3decc902b0bb6ca8c714fb9a521a745b008' }, repo),
    ).toBe('https://github.com/acme/web/commit/1e0fe3decc902b0bb6ca8c714fb9a521a745b008');
  });

  it('builds a blob url for file-path provenance kinds', () => {
    expect(provenanceUrl({ kind: 'ADR', ref: 'docs/adr/014-repos.md' }, repo)).toBe(
      'https://github.com/acme/web/blob/main/docs/adr/014-repos.md',
    );
    expect(provenanceUrl({ kind: 'RULES_FILE', ref: 'CLAUDE.md' }, repo)).toBe(
      'https://github.com/acme/web/blob/main/CLAUDE.md',
    );
  });

  it('falls back to a blob url when any ref looks like a path', () => {
    expect(provenanceUrl({ kind: 'OTHER', ref: 'apps/api/lib/x.ts' }, repo)).toBe(
      'https://github.com/acme/web/blob/main/apps/api/lib/x.ts',
    );
  });

  it('returns null for empty/undefined refs', () => {
    expect(provenanceUrl({ kind: 'PR' }, repo)).toBeNull();
    expect(provenanceUrl({ kind: 'PR', ref: '  ' }, repo)).toBeNull();
  });

  it('returns null for non-addressable refs (inference notes)', () => {
    expect(provenanceUrl({ kind: 'INFERENCE', ref: '412/412 call sites' }, repo)).toBeNull();
  });

  it('only resolves absolute refs when the repo is unknown', () => {
    expect(provenanceUrl({ kind: 'PR', ref: '33' }, undefined)).toBeNull();
    expect(provenanceUrl({ kind: 'PR', ref: 'https://github.com/a/b/pull/1' }, undefined)).toBe(
      'https://github.com/a/b/pull/1',
    );
  });
});

describe('githubPathUrl', () => {
  it('strips leading slashes from the path', () => {
    expect(githubPathUrl(repo, '/src/index.ts')).toBe(
      'https://github.com/acme/web/blob/main/src/index.ts',
    );
  });
});

describe('provenanceLinkLabel', () => {
  it('maps kinds to human labels', () => {
    expect(provenanceLinkLabel('PR')).toBe('View pull request');
    expect(provenanceLinkLabel('COMMIT')).toBe('View commit');
    expect(provenanceLinkLabel('DOC')).toBe('View file');
    expect(provenanceLinkLabel('OTHER')).toBe('Open source');
  });
});

describe('GitHub links for PRs and findings', () => {
  it('links a PR, and a file at a line or range on a commit', () => {
    expect(githubPrUrl('acme/app', 12)).toBe('https://github.com/acme/app/pull/12');
    expect(githubFileUrl('acme/app', 'abc1234', 'src/a b.ts', 4)).toBe(
      'https://github.com/acme/app/blob/abc1234/src/a%20b.ts#L4',
    );
    expect(githubFileUrl('acme/app', 'abc1234', '/src/x.ts', 4, 9)).toBe(
      'https://github.com/acme/app/blob/abc1234/src/x.ts#L4-L9',
    );
    expect(githubFileUrl('acme/app', 'abc1234', 'README.md')).toBe(
      'https://github.com/acme/app/blob/abc1234/README.md',
    );
  });

  it('a posted finding links its review comment, else the line it was raised on', () => {
    const finding = {
      prNumber: 7,
      commitSha: 'deadbee',
      location: { path: 'src/x.ts', line: 3 },
    };
    expect(findingGithubUrl({ ...finding, githubCommentId: '99' }, 'acme/app')).toBe(
      'https://github.com/acme/app/pull/7#discussion_r99',
    );
    expect(findingGithubUrl({ ...finding, githubCommentId: null }, 'acme/app')).toBe(
      'https://github.com/acme/app/blob/deadbee/src/x.ts#L3',
    );
  });
});
