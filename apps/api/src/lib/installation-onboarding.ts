import { type JobQueue, type Repo, newRepoSettings } from '@repo/core';
import type { AppInstallationRepo, GitHubApp } from '@repo/github';
import type { Repositories } from '../plugins/db.js';
import { writableRepoIds } from './installation-access.js';
import { byFullName } from './repo-activation.js';
import { workspaceRepoDefaults } from './repo-defaults.js';

/**
 * GitHub sends `installation_repositories` as it redirects the owner here, so
 * the webhook may already have registered a just-granted repo (with the
 * workspace's defaults, perhaps turned on). One that recent with nothing indexed
 * yet is still the owner's to decide in onboarding.
 */
export const JUST_GRANTED_MS = 15 * 60 * 1000;

/** None of the installation's repos is one the signed-in user may connect. */
export class InstallationNotAccessibleError extends Error {
  constructor() {
    super("You can't write to any of the repositories this installation adds.");
    this.name = 'InstallationNotAccessibleError';
  }
}

export interface InstallationSync {
  /** The workspace's repos under this installation, by name. */
  repos: Repo[];
  /** Of those, the ones this install brought in: the owner decides them now. */
  newIds: Set<string>;
  /** New repos left out: the user can't write to them on GitHub. */
  inaccessible: number;
  /** Repos on the installation already connected to another workspace (left there). */
  claimedElsewhere: number;
}

/**
 * Bring a GitHub App installation's repos into the workspace for onboarding —
 * every one **off**, so nothing is reviewed or indexed until the owner picks.
 * Idempotent: running it again refreshes names, branches and the installation
 * id of the repos already here and adds the rest.
 *
 * - The installation id is a URL parameter anyone can type, so a repo new to
 *   the workspace comes in only if the signed-in user can write to it on GitHub
 *   (`writableRepoIds`). One connected to another workspace is never taken.
 * - Every page of the installation's repos is read (an org can have hundreds).
 * - New repos take the workspace's repository defaults (their review mode is
 *   set when the owner starts).
 * - A repo the install webhook registered moments ago, and no owner has decided
 *   since (`decidedAt`), counts as new: anything it started (a queued index)
 *   is undone, and it is off again.
 */
export async function syncInstallationRepos(
  deps: {
    repositories: Repositories;
    jobs: Pick<JobQueue, 'purgeForRepo'>;
    githubApp: Pick<GitHubApp, 'listInstallationRepos' | 'getRepoPermission'>;
  },
  input: { orgId: string; installationId: number; githubLogin: string | undefined },
): Promise<InstallationSync> {
  const { repositories, jobs, githubApp } = deps;
  const { orgId, installationId } = input;
  const existing = await repositories.repos.listByOrg(orgId);
  const states = new Map(
    (await repositories.indexState.listByOrg(orgId)).map((s) => [s.repoId, s]),
  );
  // Registered moments ago and not yet decided by an owner: a repo the owner
  // turned on (or left off) — here, with the switch, Add or Index now — is
  // theirs, never undone.
  const justGranted = (r: Repo) => {
    if (r.decidedAt !== null) return false;
    if (Date.now() - r.createdAt.getTime() >= JUST_GRANTED_MS) return false;
    const state = states.get(r.id);
    return !state || (state.status === 'PENDING' && !state.lastIndexedSha);
  };
  const byGithubId = new Map(existing.map((r) => [r.githubRepoId, r] as const));

  const listed = await githubApp.listInstallationRepos(installationId);
  const known: AppInstallationRepo[] = [];
  const unclaimed: AppInstallationRepo[] = [];
  let claimedElsewhere = 0;
  for (const r of listed) {
    const mine = byGithubId.get(r.githubRepoId);
    if (mine && !justGranted(mine)) {
      known.push(r);
      continue;
    }
    if (!mine) {
      // Connected to another workspace: never taken (the global unique is the backstop).
      const owner = await repositories.repos.findByGithubRepoId(r.githubRepoId);
      if (owner && owner.orgId !== orgId) {
        claimedElsewhere++;
        continue;
      }
    }
    unclaimed.push(r);
  }
  const writable = await writableRepoIds(githubApp, installationId, unclaimed, input.githubLogin);
  const fresh = unclaimed.filter((r) => writable.has(r.githubRepoId));
  if (known.length === 0 && unclaimed.length > 0 && fresh.length === 0) {
    throw new InstallationNotAccessibleError();
  }

  // Repos already here keep their settings, state and on/off; only their
  // name, branch and installation are brought up to date.
  for (const r of known) {
    await repositories.repos.upsertByGithubRepoId({
      orgId,
      githubRepoId: r.githubRepoId,
      fullName: r.fullName,
      defaultBranch: r.defaultBranch,
      installationId,
    });
  }

  const defaults = await workspaceRepoDefaults(repositories, orgId);
  const newIds = new Set<string>();
  for (const r of fresh) {
    const previous = byGithubId.get(r.githubRepoId);
    if (previous && (previous.enabled || states.has(previous.id))) {
      // Undo what the install webhook started (turned on: a queued index).
      await jobs.purgeForRepo(previous.id);
      if (states.has(previous.id)) await repositories.indexState.reset(orgId, previous.id);
    }
    const repo = await repositories.repos.upsertByGithubRepoId({
      orgId,
      githubRepoId: r.githubRepoId,
      fullName: r.fullName,
      defaultBranch: r.defaultBranch,
      installationId,
      ...newRepoSettings(defaults),
      enabled: false,
    });
    newIds.add(repo.id);
  }

  const listedIds = new Set(listed.map((r) => r.githubRepoId));
  const repos = (await repositories.repos.listByOrg(orgId))
    .filter((r) => r.installationId === installationId && listedIds.has(r.githubRepoId))
    .sort(byFullName);
  return { repos, newIds, inaccessible: unclaimed.length - fresh.length, claimedElsewhere };
}
