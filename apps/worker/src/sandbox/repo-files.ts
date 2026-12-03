/**
 * Sandbox sizing input: how many files a repo tracks, from ONE recursive Git
 * Trees API call. File count is what the indexer's memory tracks — GitHub's
 * repo `size` counts the whole history and overstates old repos badly.
 */
import { type GitHubApp, type OctokitLike, parseRepoTarget } from '@repo/github';
import type { RepoFileCounter } from './e2b-workspace.js';

/** A {@link RepoFileCounter} over the App's installation token. Never throws. */
export function createRepoFileCounter(
  app: Pick<GitHubApp, 'getInstallationOctokit'>,
): RepoFileCounter {
  return async (installationId, fullName, ref) => {
    try {
      const octokit = (await app.getInstallationOctokit(installationId)) as unknown as OctokitLike;
      const { data } = await octokit.request('GET /repos/{owner}/{repo}/git/trees/{tree_sha}', {
        ...parseRepoTarget(fullName),
        // A branch name is accepted here, including one containing `/`.
        tree_sha: ref,
        recursive: '1',
      });
      const tree = data as { tree?: Array<{ type?: string }>; truncated?: boolean };
      return {
        files: (tree.tree ?? []).filter((e) => e.type === 'blob').length,
        // GitHub cuts the listing at ~100k entries / 7 MB — a very large repo.
        truncated: tree.truncated === true,
      };
    } catch {
      return null;
    }
  };
}
