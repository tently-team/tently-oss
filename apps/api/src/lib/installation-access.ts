import type { Repo } from '@repo/core';
import { type AppInstallationRepo, type GitHubApp, canTriggerReview } from '@repo/github';

/**
 * The GitHub accounts whose installations the repo picker lists: the logins
 * captured at sign-in (personal login plus the orgs that had approved the
 * sign-in app then) and the owners of repos already connected to this
 * workspace. A listing aid only — connecting a repo checks the user's own
 * permission on it ({@link writableRepoIds}), which this snapshot can't decide:
 * an org that restricts OAuth apps never appears in it.
 */
export function accountLoginsFor(
  sessionLogins: readonly string[],
  connectedRepos: readonly Pick<Repo, 'fullName'>[],
): string[] {
  const owners = connectedRepos
    .map((r) => r.fullName.split('/')[0])
    .filter((owner): owner is string => owner !== undefined && owner !== '');
  return [...new Set([...sessionLogins, ...owners])];
}

/** Permission checks in flight at once. */
const CONCURRENCY = 10;

/**
 * The repos `username` may connect to a workspace: those they can write to
 * (write, maintain or admin — what `@tently review` also asks). Connecting a
 * repo indexes its history into the workspace, so it must never reach a repo
 * the user couldn't push to: a stranger squatting on a public repo, or a member
 * with access to one repo pulling in the rest of the org's. One permission
 * lookup per repo, ten at a time; a lookup GitHub fails is thrown, not read as
 * no access.
 */
export async function writableRepoIds(
  githubApp: Pick<GitHubApp, 'getRepoPermission'>,
  installationId: number,
  repos: readonly Pick<AppInstallationRepo, 'githubRepoId' | 'fullName'>[],
  username: string | undefined,
): Promise<Set<number>> {
  const writable = new Set<number>();
  if (!username) return writable;
  for (let i = 0; i < repos.length; i += CONCURRENCY) {
    await Promise.all(
      repos.slice(i, i + CONCURRENCY).map(async (repo) => {
        // No access is a 404, which `getRepoPermission` already answers with
        // `none`. Anything else (a rate limit, GitHub down) is thrown: it must
        // not read as "you can't push here".
        const permission = await githubApp.getRepoPermission(
          installationId,
          repo.fullName,
          username,
        );
        if (canTriggerReview(permission)) writable.add(repo.githubRepoId);
      }),
    );
  }
  return writable;
}
