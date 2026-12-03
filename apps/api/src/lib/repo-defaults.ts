import { BUILT_IN_REPO_DEFAULTS, type RepoDefaults } from '@repo/core';
import type { Repositories } from '../plugins/db.js';

/** The workspace's defaults for new repositories, or the built-in ones. */
export async function workspaceRepoDefaults(
  repositories: Pick<Repositories, 'repoDefaults'>,
  orgId: string,
): Promise<RepoDefaults> {
  if (!repositories.repoDefaults) return BUILT_IN_REPO_DEFAULTS;
  return (await repositories.repoDefaults.get(orgId)).defaults;
}
