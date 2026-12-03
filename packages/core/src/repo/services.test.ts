import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { type ServiceManifest, serviceKeyForPaths, serviceManifestSchema } from './services.js';

const manifest: ServiceManifest = [
  { key: 'frontend', label: 'Frontend', description: '', globs: ['apps/web/**'] },
  {
    key: 'backend',
    label: 'Backend',
    description: '',
    globs: ['apps/api/**', 'apps/worker/**'],
  },
  { key: 'agent', label: 'PR Review Agent', description: '', globs: ['packages/reviewer/**'] },
  { key: 'shared', label: 'Shared packages', description: '', globs: ['packages/**'] },
];

describe('serviceKeyForPaths', () => {
  it('matches a decision whose path equals a service glob', () => {
    expect(serviceKeyForPaths(['apps/web/**'], manifest)).toBe('frontend');
  });

  it('matches a decision nested inside a service', () => {
    expect(serviceKeyForPaths(['apps/api/src/routes/**'], manifest)).toBe('backend');
  });

  it('groups a multi-glob service correctly', () => {
    expect(serviceKeyForPaths(['apps/worker/src/**'], manifest)).toBe('backend');
  });

  it('prefers the most specific service when several match', () => {
    // packages/reviewer/** is more specific than packages/** — agent wins.
    expect(serviceKeyForPaths(['packages/reviewer/src/loop.ts'], manifest)).toBe('agent');
    // A different package only matches the broad `shared` service.
    expect(serviceKeyForPaths(['packages/core/src/**'], manifest)).toBe('shared');
  });

  it('returns null for a decision with no include paths', () => {
    expect(serviceKeyForPaths([], manifest)).toBeNull();
  });

  it('returns null for a repo-wide glob', () => {
    expect(serviceKeyForPaths(['**'], manifest)).toBeNull();
  });

  it('returns null when the path falls outside every service', () => {
    expect(serviceKeyForPaths(['docs/adr/0001.md'], manifest)).toBeNull();
  });

  it('returns null when the decision is broader than any single service', () => {
    // `apps/**` spans multiple services and matches no single service anchor.
    expect(serviceKeyForPaths(['apps/**'], manifest)).toBeNull();
  });

  it('homes on the broadest include path when a decision has several', () => {
    // The broadest path (apps/api/**) homes it in backend, not the file leaf.
    expect(serviceKeyForPaths(['apps/api/src/x.ts', 'apps/api/**'], manifest)).toBe('backend');
  });

  it('applies schema defaults for description and globs', () => {
    const parsed = serviceManifestSchema.parse([{ key: 'k', label: 'L' }]);
    expect(parsed[0]).toEqual({ key: 'k', label: 'L', description: '', globs: [] });
  });
});

/**
 * The dashboard re-implements this rule in `apps/web/src/lib/services.ts` — web
 * depends on no `@repo/*` package, so the code is copied, and a silent divergence
 * would put a decision under one service in the tree and another in the picker.
 * Both suites read the same fixture, so a divergence fails here or there.
 */
describe('service grouping parity fixture', () => {
  const { manifest: fixtureManifest, cases } = JSON.parse(
    readFileSync(new URL('./__fixtures__/service-grouping.json', import.meta.url), 'utf8'),
  ) as {
    manifest: ServiceManifest;
    cases: { name: string; includePaths: string[]; expected: string | null }[];
  };

  for (const c of cases) {
    it(c.name, () => {
      expect(serviceKeyForPaths(c.includePaths, fixtureManifest)).toBe(c.expected);
    });
  }
});
