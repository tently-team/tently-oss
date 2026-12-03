import type { ServiceManifest } from '@repo/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type DbClient, createClient } from '../src/client.js';
import { PgOrgRepository } from '../src/repositories/org-repository.js';
import { PgRepoRepository } from '../src/repositories/repo-repository.js';

/**
 * Repo service-manifest integration test — against a real Postgres with RLS
 * applied. Proves: (1) updateServices persists and findById reads it back under
 * withOrgScope, and (2) a cross-org updateServices fails closed (RLS hides the
 * row; the explicit orgId filter reports not-found instead of writing).
 *
 * Run via `pnpm --filter @repo/db test:integration`.
 */

let client: DbClient;
let orgRepo: PgOrgRepository;
let repoRepo: PgRepoRepository;

const marker = `svc-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
let orgA: string;
let orgB: string;
let repoA: string;
const GH_REPO = 3_000_000 + Math.floor(Math.random() * 1e6);

const manifest: ServiceManifest = [
  { key: 'backend', label: 'Backend API', description: 'Fastify API', globs: ['apps/api/**'] },
  { key: 'frontend', label: 'Frontend', description: 'Next.js', globs: ['apps/web/**'] },
];

beforeAll(async () => {
  client = createClient();
  orgRepo = new PgOrgRepository(client);
  repoRepo = new PgRepoRepository(client);

  orgA = (await orgRepo.create({ name: `${marker}-A`, githubLogin: `${marker}-a` })).id;
  orgB = (await orgRepo.create({ name: `${marker}-B`, githubLogin: `${marker}-b` })).id;
  repoA = (
    await repoRepo.create({
      orgId: orgA,
      githubRepoId: GH_REPO,
      fullName: `${marker}/app`,
      defaultBranch: 'main',
      installationId: null,
    })
  ).id;
});

afterAll(async () => {
  if (!client) return;
  for (const id of [orgA, orgB]) if (id) await orgRepo.remove(id);
  await client.close();
});

describe('PgRepoRepository.updateServices (integration)', () => {
  it('defaults to an empty manifest before detection runs', async () => {
    const repo = await repoRepo.findById(orgA, repoA);
    expect(repo?.services).toEqual([]);
  });

  it('persists a manifest and reads it back through findById', async () => {
    const updated = await repoRepo.updateServices(orgA, repoA, manifest);
    expect(updated.services).toEqual(manifest);

    const reread = await repoRepo.findById(orgA, repoA);
    expect(reread?.services).toEqual(manifest);
  });

  it('replaces the manifest wholesale on re-detection', async () => {
    const next: ServiceManifest = [
      { key: 'shared', label: 'Shared', description: '', globs: ['packages/**'] },
    ];
    await repoRepo.updateServices(orgA, repoA, next);
    expect((await repoRepo.findById(orgA, repoA))?.services).toEqual(next);
  });

  it('fails closed for a cross-org write and leaves the manifest untouched', async () => {
    await expect(repoRepo.updateServices(orgB, repoA, manifest)).rejects.toThrow();
    // Manifest from the previous test is still intact (not overwritten).
    const reread = await repoRepo.findById(orgA, repoA);
    expect(reread?.services).toEqual([
      { key: 'shared', label: 'Shared', description: '', globs: ['packages/**'] },
    ]);
  });
});

describe('PgRepoRepository.bulkUpdateSettings (integration)', () => {
  it("changes every repo of the org it's scoped to, and never another org's", async () => {
    const repoB = (
      await repoRepo.create({
        orgId: orgB,
        githubRepoId: GH_REPO + 1,
        fullName: `${marker}/other`,
        defaultBranch: 'main',
        installationId: null,
      })
    ).id;

    expect(await repoRepo.bulkUpdateSettings(orgA, 'all', { reviewTriggerMode: 'manual' })).toBe(1);
    expect((await repoRepo.findById(orgA, repoA))?.reviewTriggerMode).toBe('manual');
    // Already on it: nothing changes, nothing is counted.
    expect(await repoRepo.bulkUpdateSettings(orgA, 'all', { reviewTriggerMode: 'manual' })).toBe(0);
    expect((await repoRepo.findById(orgB, repoB))?.reviewTriggerMode).toBe('on_open_and_commit');

    // Naming another org's repo id from org A's scope touches nothing.
    expect(await repoRepo.bulkUpdateSettings(orgA, [repoB], { reviewCheckMode: 'blocking' })).toBe(
      0,
    );
    expect((await repoRepo.findById(orgB, repoB))?.reviewCheckMode).toBe('advisory');
  });

  it('sets branch targeting and the PR budget; another mode clears custom patterns', async () => {
    const custom = {
      reviewBranchMode: 'custom' as const,
      reviewBranchPatterns: ['release/*'],
      prMiningLimit: 40,
    };
    expect(await repoRepo.bulkUpdateSettings(orgA, [repoA], custom)).toBe(1);
    expect(await repoRepo.findById(orgA, repoA)).toMatchObject(custom);
    // Same again: unchanged, not counted.
    expect(await repoRepo.bulkUpdateSettings(orgA, [repoA], custom)).toBe(0);
    // Only the patterns differ: counted.
    expect(
      await repoRepo.bulkUpdateSettings(orgA, [repoA], {
        ...custom,
        reviewBranchPatterns: ['hotfix/*'],
      }),
    ).toBe(1);
    expect(
      await repoRepo.bulkUpdateSettings(orgA, [repoA], {
        reviewBranchMode: 'all',
        reviewBranchPatterns: ['ignored/*'],
      }),
    ).toBe(1);
    expect(await repoRepo.findById(orgA, repoA)).toMatchObject({
      reviewBranchMode: 'all',
      reviewBranchPatterns: [],
      prMiningLimit: 40,
    });
  });
});
