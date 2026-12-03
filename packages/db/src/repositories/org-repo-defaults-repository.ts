import {
  BUILT_IN_REPO_DEFAULTS,
  type OrgRepoDefaultsRepository,
  type RepoDefaults,
  repoDefaultsSchema,
} from '@repo/core';
import type { DbClient } from '../client.js';
import type { OrgRepoDefaults as Row } from '../generated/prisma/client.js';

/**
 * A workspace's defaults for new repositories (core's `repoDefaultsSchema`): one
 * row per org, RLS-scoped like every tenant table. No row reads as the built-in
 * defaults.
 */
export class PgOrgRepoDefaultsRepository implements OrgRepoDefaultsRepository {
  constructor(private readonly client: DbClient) {}

  async get(orgId: string): Promise<{ defaults: RepoDefaults; saved: boolean }> {
    return this.client.withOrgScope(orgId, async (tx) => {
      const row = await tx.orgRepoDefaults.findFirst({ where: { orgId } });
      return row
        ? { defaults: mapRow(row), saved: true }
        : { defaults: BUILT_IN_REPO_DEFAULTS, saved: false };
    });
  }

  async put(orgId: string, input: RepoDefaults): Promise<RepoDefaults> {
    const d = repoDefaultsSchema.parse(input);
    const data = {
      newRepoEnabled: d.newRepoEnabled,
      reviewTriggerMode: d.reviewTriggerMode,
      reviewCheckMode: d.reviewCheckMode,
      reviewBranchMode: d.reviewBranchMode,
      // Patterns only mean something in `custom` mode.
      reviewBranchPatterns: d.reviewBranchMode === 'custom' ? d.reviewBranchPatterns : [],
      reviewDependencyPrs: d.reviewDependencyPrs,
      prMiningLimit: d.prMiningLimit,
      updatedAt: new Date(),
    };
    return this.client.withOrgScope(orgId, async (tx) => {
      const row = await tx.orgRepoDefaults.upsert({
        where: { orgId },
        create: { orgId, ...data },
        update: data,
      });
      return mapRow(row);
    });
  }
}

function mapRow(row: Row): RepoDefaults {
  return repoDefaultsSchema.parse({
    newRepoEnabled: row.newRepoEnabled,
    reviewTriggerMode: row.reviewTriggerMode,
    reviewCheckMode: row.reviewCheckMode,
    reviewBranchMode: row.reviewBranchMode,
    reviewBranchPatterns: row.reviewBranchPatterns,
    reviewDependencyPrs: row.reviewDependencyPrs,
    prMiningLimit: row.prMiningLimit,
  });
}
