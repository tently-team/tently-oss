import type { ApiKeySummary } from '@/lib/api';
import type { Decision, Finding, Repo } from '@/lib/types';
import { describe, expect, it } from 'vitest';
import {
  type SetupInput,
  findingsHref,
  queueTargets,
  setupSteps,
  soleRepoHref,
} from './overview-data';

const repo = (id: string, over: Partial<Repo> = {}): Repo => ({
  id,
  name: id,
  fullName: `acme/${id}`,
  defaultBranch: 'main',
  indexState: 'READY',
  prMiningLimit: 100,
  reviewBranchMode: 'default_only',
  reviewBranchPatterns: [],
  reviewTriggerMode: 'on_open_and_commit',
  reviewCheckMode: 'advisory',
  reviewDependencyPrs: false,
  services: [],
  enabled: true,
  lastIndexedSha: 'abc1234',
  ...over,
});

const proposal = (repoId: string, enforcement: Decision['enforcement']): Decision =>
  ({ id: `${repoId}-${Math.random()}`, repoId, repo: repoId, enforcement }) as Decision;

const finding = (repoId: string, state: Finding['state']): Finding =>
  ({ id: `${repoId}-${Math.random()}`, repoId, state }) as Finding;

const key = (over: Partial<ApiKeySummary> = {}): ApiKeySummary => ({
  id: 'k1',
  name: 'laptop',
  createdAt: '2026-10-01T00:00:00.000Z',
  revokedAt: null,
  lastUsedAt: null,
  createdByLogin: 'mona',
  ...over,
});

describe('queueTargets', () => {
  it('groups proposals by repo, busiest first, on the page that can fail a PR', () => {
    const targets = queueTargets([
      proposal('web', 'ADVISORY'),
      proposal('api', 'ADVISORY'),
      proposal('api', 'BLOCKING'),
    ]);
    expect(targets.map((t) => [t.repoId, t.count])).toEqual([
      ['api', 2],
      ['web', 1],
    ]);
    expect(targets[0]?.href).toBe('/repos/api/decisions?tab=queue');
    // Only patterns pending there: the queue opens on Patterns.
    expect(targets[1]?.href).toBe('/repos/web/patterns?tab=queue');
  });
});

describe('findingsHref', () => {
  it('goes to the repo with the most open findings', () => {
    const findings = [finding('a', 'POSTED'), finding('b', 'POSTED'), finding('b', 'POSTED')];
    expect(findingsHref(findings, [repo('a'), repo('b')])).toBe('/repos/b/findings');
  });

  it('falls back to the only repo, then to the hub', () => {
    expect(findingsHref([finding('a', 'RESOLVED')], [repo('a')])).toBe('/repos/a/findings');
    expect(findingsHref([], [repo('a'), repo('b')])).toBe('/repos');
  });
});

describe('soleRepoHref', () => {
  it('links into the only repo, else the hub', () => {
    expect(soleRepoHref([repo('a')], 'decisions')).toBe('/repos/a/decisions');
    expect(soleRepoHref([repo('a'), repo('b')], 'decisions')).toBe('/repos');
  });
});

describe('setupSteps', () => {
  const base: SetupInput = {
    repos: [],
    proposed: 0,
    queueHref: null,
    reviewedPr: false,
    keys: [],
    teamInvited: false,
    role: 'owner',
    live: true,
  };
  const byId = (input: SetupInput) => Object.fromEntries(setupSteps(input).map((s) => [s.id, s]));

  it('starts with every step open, and the owner can add a repository', () => {
    const steps = setupSteps(base);
    expect(steps.map((s) => s.id)).toEqual([
      'install',
      'index',
      'review',
      'firstPr',
      'connect',
      'invite',
    ]);
    expect(steps.every((s) => !s.done)).toBe(true);
    expect(steps[0]?.addRepo).toBe(true);
  });

  it('says adding a repository doesn’t index it', () => {
    const steps = byId({
      ...base,
      repos: [repo('a', { indexState: 'NOT_INDEXED', lastIndexedSha: undefined })],
    });
    expect(steps.install?.done).toBe(true);
    expect(steps.index?.done).toBe(false);
    expect(steps.index?.detail).toMatch(/doesn’t index it/);
    expect(steps.index?.link?.href).toBe('/repos');
  });

  it('shows an index in progress', () => {
    const indexing = repo('a', { indexState: 'INDEXING', lastIndexedSha: undefined });
    const steps = byId({ ...base, repos: [indexing] });
    expect(steps.index?.indexing).toBe(indexing);
    expect(steps.index?.link).toBeUndefined();
  });

  it('points the review step at the queue while proposals wait', () => {
    const steps = byId({
      ...base,
      repos: [repo('a')],
      proposed: 4,
      queueHref: '/repos/a/decisions?tab=queue',
    });
    expect(steps.review?.done).toBe(false);
    expect(steps.review?.detail).toMatch(/^4 waiting/);
    expect(steps.review?.link?.href).toBe('/repos/a/decisions?tab=queue');
    // Indexed with an empty queue: done.
    expect(byId({ ...base, repos: [repo('a')] }).review?.done).toBe(true);
  });

  it('links the first PR to GitHub live, and to the PR page in demo', () => {
    expect(byId({ ...base, repos: [repo('a')] }).firstPr?.link).toEqual({
      href: 'https://github.com/acme/a/pulls',
      label: 'Open on GitHub',
      external: true,
    });
    expect(byId({ ...base, repos: [repo('a')], live: false }).firstPr?.link?.href).toBe(
      '/repos/a/prs',
    );
  });

  it('ticks connect only once a key was used, and ignores revoked keys', () => {
    expect(byId({ ...base, keys: [key()] }).connect?.detail).toMatch(
      /Waiting for the first request/,
    );
    expect(
      byId({ ...base, keys: [key({ lastUsedAt: '2026-10-02T00:00:00Z' })] }).connect?.done,
    ).toBe(true);
    expect(
      byId({
        ...base,
        keys: [key({ lastUsedAt: '2026-10-02T00:00:00Z', revokedAt: '2026-10-03T00:00:00Z' })],
      }).connect?.done,
    ).toBe(false);
  });

  it('leaves the invite step out for non-owners and tells them to ask an owner', () => {
    const steps = byId({ ...base, role: 'viewer', teamInvited: null });
    expect(steps.invite).toBeUndefined();
    expect(steps.install?.addRepo).toBe(false);
    expect(steps.install?.detail).toMatch(/Ask a workspace owner/);
    expect(steps.connect?.detail).toMatch(/make you a member/);
  });
});
