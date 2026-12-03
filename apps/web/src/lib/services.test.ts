import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { RepoService } from '@/lib/types';
import { describe, expect, it } from 'vitest';
import { globAnchor, serviceKeyForPaths } from './services';

const MANIFEST: RepoService[] = [
  { key: 'backend', label: 'Backend', description: '', globs: ['apps/api/**', 'apps/worker/**'] },
  { key: 'frontend', label: 'Frontend', description: '', globs: ['apps/web/**'] },
  { key: 'agent', label: 'Agent', description: '', globs: ['packages/reviewer/**'] },
  { key: 'shared', label: 'Shared', description: '', globs: ['packages/**'] },
];

describe('globAnchor', () => {
  it('returns the concrete folder prefix before a wildcard', () => {
    expect(globAnchor('apps/api/**')).toEqual({ segments: ['apps', 'api'], isFile: false });
  });

  it('treats a fully concrete dotted leaf as a file', () => {
    expect(globAnchor('apps/api/lib/api-key.ts')).toEqual({
      segments: ['apps', 'api', 'lib', 'api-key.ts'],
      isFile: true,
    });
  });

  it('returns null for repo-wide globs', () => {
    expect(globAnchor('**')).toBeNull();
    expect(globAnchor('')).toBeNull();
  });
});

describe('serviceKeyForPaths', () => {
  it('matches a service that exactly owns the path', () => {
    expect(serviceKeyForPaths(['apps/api/**'], MANIFEST)).toBe('backend');
  });

  it('matches on containment, not string equality — a narrower path still belongs', () => {
    // This is the case the old exact-equality picker got wrong: the tree filed it
    // under Backend while the picker read "Custom paths…".
    expect(serviceKeyForPaths(['apps/api/src/routes/**'], MANIFEST)).toBe('backend');
    expect(serviceKeyForPaths(['apps/web/app/page.tsx'], MANIFEST)).toBe('frontend');
  });

  it('prefers the most specific service when two claim the path', () => {
    // `packages/**` (shared) and `packages/reviewer/**` (agent) both match.
    expect(serviceKeyForPaths(['packages/reviewer/loop.ts'], MANIFEST)).toBe('agent');
    expect(serviceKeyForPaths(['packages/core/src/**'], MANIFEST)).toBe('shared');
  });

  it('homes a multi-path scope on its broadest path', () => {
    expect(serviceKeyForPaths(['apps/web/**', 'apps/api/deep/file.ts'], MANIFEST)).toBe('frontend');
  });

  it('returns null for repo-wide and unclaimed scopes', () => {
    expect(serviceKeyForPaths([], MANIFEST)).toBeNull();
    expect(serviceKeyForPaths(['**'], MANIFEST)).toBeNull();
    expect(serviceKeyForPaths(['docs/adr/0001.md'], MANIFEST)).toBeNull();
    expect(serviceKeyForPaths(['apps/api/**'], [])).toBeNull();
  });
});

/**
 * The same fixture `@repo/core`'s `serviceKeyForPaths` suite runs. This module is
 * a deliberate copy of that rule (web depends on no `@repo/*` package), and the
 * only thing keeping the copy honest is that both suites assert the same table —
 * so add cases to the fixture, never to one suite alone.
 */
describe('service grouping parity fixture', () => {
  // Resolved from the package root (vitest's cwd) — under jsdom `import.meta.url`
  // is an http URL, so it can't anchor a filesystem read.
  const { manifest, cases } = JSON.parse(
    readFileSync(
      resolve(process.cwd(), '../../packages/core/src/repo/__fixtures__/service-grouping.json'),
      'utf8',
    ),
  ) as {
    manifest: RepoService[];
    cases: { name: string; includePaths: string[]; expected: string | null }[];
  };

  for (const c of cases) {
    it(c.name, () => {
      expect(serviceKeyForPaths(c.includePaths, manifest)).toBe(c.expected);
    });
  }
});
