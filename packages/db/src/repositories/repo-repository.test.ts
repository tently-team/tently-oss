import { describe, expect, it } from 'vitest';
import type { repos } from '../schema/tenancy.js';
import { mapRepo } from './repo-repository.js';

type RepoRow = typeof repos.$inferSelect;

function makeRow(overrides: Partial<RepoRow> = {}): RepoRow {
  return {
    id: '11111111-1111-1111-1111-111111111111',
    orgId: '22222222-2222-2222-2222-222222222222',
    githubRepoId: 4242,
    fullName: 'octo/app',
    defaultBranch: 'main',
    installationId: 99,
    prMiningLimit: 100,
    reviewBranchMode: 'default_only',
    reviewBranchPatterns: [],
    reviewTriggerMode: 'on_open_and_commit',
    reviewCheckMode: 'advisory',
    reviewDependencyPrs: false,
    services: [],
    createdAt: new Date('2026-01-02T00:00:00Z'),
    ...overrides,
  };
}

describe('mapRepo', () => {
  it('maps a row onto Repo, carrying installationId through', () => {
    const repo = mapRepo(makeRow());
    expect(repo.id).toBe('11111111-1111-1111-1111-111111111111');
    expect(repo.orgId).toBe('22222222-2222-2222-2222-222222222222');
    expect(repo.githubRepoId).toBe(4242);
    expect(repo.fullName).toBe('octo/app');
    expect(repo.defaultBranch).toBe('main');
    expect(repo.installationId).toBe(99);
    expect(repo.prMiningLimit).toBe(100);
    expect(repo.createdAt).toBeInstanceOf(Date);
  });

  it('carries a custom prMiningLimit through', () => {
    expect(mapRepo(makeRow({ prMiningLimit: 500 })).prMiningLimit).toBe(500);
  });

  it('carries a null installationId (repo predating the onboarding flow)', () => {
    const repo = mapRepo(makeRow({ installationId: null }));
    expect(repo.installationId).toBeNull();
  });

  it('carries branch-targeting config through', () => {
    const repo = mapRepo(
      makeRow({ reviewBranchMode: 'custom', reviewBranchPatterns: ['release/*', 'develop'] }),
    );
    expect(repo.reviewBranchMode).toBe('custom');
    expect(repo.reviewBranchPatterns).toEqual(['release/*', 'develop']);
  });

  it('carries the review trigger mode through', () => {
    expect(mapRepo(makeRow({ reviewTriggerMode: 'on_open' })).reviewTriggerMode).toBe('on_open');
    expect(mapRepo(makeRow({ reviewTriggerMode: 'manual' })).reviewTriggerMode).toBe('manual');
  });

  it('carries the review check mode through', () => {
    expect(mapRepo(makeRow({ reviewCheckMode: 'blocking' })).reviewCheckMode).toBe('blocking');
    expect(mapRepo(makeRow()).reviewCheckMode).toBe('advisory');
  });

  it('carries the dependency-PR switch through', () => {
    expect(mapRepo(makeRow()).reviewDependencyPrs).toBe(false);
    expect(mapRepo(makeRow({ reviewDependencyPrs: true })).reviewDependencyPrs).toBe(true);
  });

  it('defaults services to an empty array when the column is null/absent', () => {
    expect(mapRepo(makeRow()).services).toEqual([]);
  });

  it('parses a stored service manifest through', () => {
    const services = [
      { key: 'backend', label: 'Backend', description: 'API + worker', globs: ['apps/api/**'] },
    ];
    expect(mapRepo(makeRow({ services })).services).toEqual(services);
  });
});
