import { type JobQueue, type Repo, newRepoSettings } from '@repo/core';
import type { GitHubApp, ParsedInstallationEvent } from '@repo/github';
import type { FastifyBaseLogger } from 'fastify';
import type { Repositories } from '../plugins/db.js';
import { turnReposOn } from './repo-activation.js';
import { workspaceRepoDefaults } from './repo-defaults.js';

/** Index-state error shown on a repo Tently lost access to on GitHub. */
export const NO_GITHUB_ACCESS_MESSAGE = 'Tently no longer has access to this repository on GitHub.';

export interface InstallationSyncResult {
  /** Known repos whose installation id or name was brought up to date. */
  refreshed: number;
  /** Disconnected repos whose access came back. */
  restored: number;
  /** Repos marked disconnected because access was removed. */
  disconnected: number;
  /** Added repos registered in the installation's workspace, with its defaults. */
  registered: number;
  /** Of those, turned on (the workspace's new repos start on). */
  turnedOn: number;
  /**
   * Added repos left unregistered: the installation's workspace isn't known yet
   * (the setup callback registers them) or is ambiguous.
   */
  unknown: number;
}

function ownerOf(fullName: string): string {
  return (fullName.split('/')[0] ?? '').toLowerCase();
}

/**
 * Apply an `installation` / `installation_repositories` webhook to the repos
 * we know. Starts no index: re-granting 200 repos must not index 200 repos. A
 * repo is indexed when its owner turns it on, or when a review or mention first
 * needs it.
 *
 * - **Added, known repo:** its installation id and name are refreshed — only
 *   when the event's installation is the one the repo was registered under, or
 *   lives under the same GitHub account (a reinstall gets a new id). A repo
 *   transferred to another account stays with its first workspace untouched. A
 *   disconnected repo comes back: to READY when it had an index, otherwise to
 *   "not indexed".
 * - **Added, new repo:** registered in the workspace that holds the
 *   installation's other repos (only when exactly one does), with the
 *   workspace's defaults, **off** — unless the workspace's new repos start on;
 *   then it's turned on like the dashboard's switch (a spaced background index
 *   if it reviews on its own).
 * - **Removed:** queued work for the repo is dropped and it shows as
 *   disconnected; its decisions stay. Only for a repo registered under
 *   this installation, so a stale event can't disconnect a repo that has since
 *   moved.
 */
export async function syncInstallationEvent(
  deps: {
    repositories: Repositories;
    jobs: JobQueue;
    log: FastifyBaseLogger;
    githubApp?: Pick<GitHubApp, 'listInstallationRepos'> | null;
  },
  event: ParsedInstallationEvent,
): Promise<InstallationSyncResult> {
  const { repositories, jobs, log } = deps;
  const result: InstallationSyncResult = {
    refreshed: 0,
    restored: 0,
    disconnected: 0,
    registered: 0,
    turnedOn: 0,
    unknown: 0,
  };
  const account = event.accountLogin?.toLowerCase() ?? null;
  const unknown: number[] = [];

  for (const ref of event.reposAdded) {
    const repo = await repositories.repos.findByGithubRepoId(ref.githubId);
    if (!repo) {
      unknown.push(ref.githubId);
      continue;
    }
    const sameInstallation = repo.installationId === event.installationId;
    if (!sameInstallation && (account === null || ownerOf(repo.fullName) !== account)) {
      log.warn(
        { repoId: repo.id, installationId: event.installationId, fullName: ref.fullName },
        'webhook: repo granted under another account — left with its workspace as is',
      );
      continue;
    }
    if (!sameInstallation || repo.fullName !== ref.fullName) {
      await repositories.repos.upsertByGithubRepoId({
        orgId: repo.orgId,
        githubRepoId: repo.githubRepoId,
        fullName: ref.fullName,
        defaultBranch: repo.defaultBranch,
        installationId: event.installationId,
      });
      result.refreshed++;
    }
    const state = await repositories.indexState.get(repo.orgId, repo.id);
    if (state?.status === 'DISCONNECTED') {
      if (state.lastIndexedSha) {
        await repositories.indexState.update(repo.orgId, repo.id, {
          status: 'READY',
          error: null,
        });
      } else {
        await repositories.indexState.reset(repo.orgId, repo.id);
      }
      result.restored++;
    }
  }

  if (unknown.length > 0) {
    const fresh = await registerGranted(deps, event.installationId, unknown);
    result.registered = fresh.repos.length;
    result.turnedOn = fresh.turnedOn;
    result.unknown = unknown.length - fresh.repos.length;
  }

  for (const ref of event.reposRemoved) {
    const repo = await repositories.repos.findByGithubRepoId(ref.githubId);
    if (!repo || repo.installationId !== event.installationId) continue;
    await jobs.purgeForRepo(repo.id);
    await repositories.indexState.ensure(repo.orgId, repo.id);
    await repositories.indexState.update(repo.orgId, repo.id, {
      status: 'DISCONNECTED',
      error: NO_GITHUB_ACCESS_MESSAGE,
      progress: null,
    });
    result.disconnected++;
  }

  return result;
}

/**
 * Register repos granted on GitHub after install in the installation's workspace,
 * with its defaults: off, or on when the workspace's new repos start on. One
 * paginated listing for the names and default branches (the event carries
 * neither branch nor enough to trust a name), so 200 granted repos stay well
 * inside GitHub's webhook timeout.
 */
async function registerGranted(
  deps: {
    repositories: Repositories;
    jobs: JobQueue;
    log: FastifyBaseLogger;
    githubApp?: Pick<GitHubApp, 'listInstallationRepos'> | null;
  },
  installationId: number,
  githubIds: readonly number[],
): Promise<{ repos: Repo[]; turnedOn: number }> {
  const { repositories, jobs, log, githubApp } = deps;
  if (!githubApp) return { repos: [], turnedOn: 0 };
  const orgId = await repositories.repos.orgForInstallation(installationId);
  if (!orgId) {
    log.info(
      { installationId, repos: githubIds.length },
      'webhook: granted repos left unregistered — no single workspace holds the installation',
    );
    return { repos: [], turnedOn: 0 };
  }
  const wanted = new Set(githubIds);
  const granted = (await githubApp.listInstallationRepos(installationId)).filter((r) =>
    wanted.has(r.githubRepoId),
  );
  const defaults = await workspaceRepoDefaults(repositories, orgId);
  const repos: Repo[] = [];
  for (const r of granted) {
    try {
      repos.push(
        await repositories.repos.upsertByGithubRepoId({
          orgId,
          githubRepoId: r.githubRepoId,
          fullName: r.fullName,
          defaultBranch: r.defaultBranch,
          installationId,
          ...newRepoSettings(defaults),
          enabled: false,
        }),
      );
    } catch (err) {
      // Claimed by another workspace in the meantime (the global unique).
      log.warn({ err, installationId, githubRepoId: r.githubRepoId }, 'webhook: register failed');
    }
  }
  if (!defaults.newRepoEnabled || repos.length === 0) return { repos, turnedOn: 0 };
  const results = await turnReposOn({ repositories, jobs }, orgId, repos);
  return { repos, turnedOn: results.filter((r) => r.enabled && !r.skipped).length };
}
