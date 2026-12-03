import type { OctokitLike } from './reporting.js';

/**
 * App installation discovery + repo listing for the dashboard onboarding flow.
 *
 * These answer "which repos is the Tently App installed on for this account?"
 * without any user OAuth token: the App authenticates as itself to find the
 * installation for an account login, then uses a short-lived installation token
 * to list that installation's repositories. All GitHub API specifics stay here;
 * callers get plain typed data ({@link AppInstallationRepo}).
 */

/** Upper bound on pages we walk, so a misbehaving response can't loop forever. */
const MAX_PAGES = 20;
const PER_PAGE = 100;

/** A repo the App installation can access, in the shape onboarding needs. */
export interface AppInstallationRepo {
  githubRepoId: number;
  /** `owner/name` slug. */
  fullName: string;
  defaultBranch: string;
  /** Installation that grants access — persisted so the worker can mint tokens. */
  installationId: number;
  /** Stargazers on GitHub, when the listing carried it (not persisted). */
  stars?: number;
  /** Private on GitHub, when the listing carried it (not persisted). */
  private?: boolean;
}

/** Minimal shape of an entry from `GET /app/installations`. */
interface RawInstallation {
  id: number;
  account: { login?: string | null; type?: string | null } | null;
  /** The installation's settings page — where an owner picks its repositories. */
  html_url?: string | null;
  repository_selection?: string | null;
}

/** Minimal shape of a repo from `GET /installation/repositories`. */
interface RawRepo {
  id: number;
  full_name: string;
  default_branch?: string | null;
  stargazers_count?: number | null;
  private?: boolean | null;
}

/** The repo's stars and visibility, when GitHub sent them. */
function repoStats(repo: RawRepo): Pick<AppInstallationRepo, 'stars' | 'private'> {
  return {
    ...(typeof repo.stargazers_count === 'number' ? { stars: repo.stargazers_count } : {}),
    ...(typeof repo.private === 'boolean' ? { private: repo.private } : {}),
  };
}

/** Minimal shape of a branch from `GET /repos/{owner}/{repo}/branches`. */
interface RawBranch {
  name: string;
}

/** Minimal shape of a commit from `GET /repos/{owner}/{repo}/commits/{ref}`. */
interface RawCommit {
  sha: string;
  html_url?: string | null;
  commit?: { message?: string | null } | null;
}

/** A resolved commit: full sha, first-line message (subject), and its GitHub URL. */
export interface RepoCommit {
  sha: string;
  message: string;
  htmlUrl: string;
}

/**
 * Find the App installation id for a GitHub account login (org or user).
 *
 * Paginates `GET /app/installations` (app-authenticated) and matches
 * `account.login` case-insensitively. Returns `null` when the App is not
 * installed for that account. `appOctokit` must be the App-level Octokit.
 */
export async function findInstallationIdForAccount(
  appOctokit: OctokitLike,
  login: string,
): Promise<number | null> {
  const target = login.toLowerCase();
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { data } = await appOctokit.request('GET /app/installations', {
      per_page: PER_PAGE,
      page,
    });
    const installations = (data as RawInstallation[] | null) ?? [];
    for (const installation of installations) {
      if (installation.account?.login?.toLowerCase() === target) return installation.id;
    }
    if (installations.length < PER_PAGE) break;
  }
  return null;
}

/** An App installation matched to one of the caller's accounts. */
export interface MatchedInstallation {
  id: number;
  /** The account login the installation lives under. */
  login: string;
  accountType: 'User' | 'Organization';
  /** `all`: every repo of the account, present and future; `selected`: the ones picked. */
  repositorySelection: 'all' | 'selected';
  /**
   * The installation's settings page on GitHub, where its repositories are
   * picked. Only an org owner (or the user, for a personal account) can open it.
   */
  settingsUrl: string;
}

/** The caller's App installations and the repos they grant — the add-repo picker's source. */
export interface AccountInstallations {
  installations: MatchedInstallation[];
  /** Every repo the installations grant, deduped by `githubRepoId`. */
  repos: AppInstallationRepo[];
}

/**
 * The settings page of an installation: GitHub's `html_url`, or — when a
 * response leaves it out — the same URL built from the account.
 */
function settingsUrlFor(
  installation: RawInstallation,
  login: string,
  type: MatchedInstallation['accountType'],
): string {
  if (installation.html_url) return installation.html_url;
  return type === 'Organization'
    ? `https://github.com/organizations/${encodeURIComponent(login)}/settings/installations/${installation.id}`
    : `https://github.com/settings/installations/${installation.id}`;
}

/**
 * Find every App installation whose account login is in `logins` — the set of
 * GitHub accounts the caller can access (their personal login plus the orgs
 * they belong to). One paginated pass over `GET /app/installations`, matching
 * `account.login` case-insensitively, each with where its repositories are
 * picked on GitHub. Returns `[]` when `logins` is empty or no installation
 * matches. `appOctokit` must be the App-level Octokit.
 */
export async function findInstallationsForAccounts(
  appOctokit: OctokitLike,
  logins: readonly string[],
): Promise<MatchedInstallation[]> {
  const targets = new Set(logins.map((l) => l.toLowerCase()));
  if (targets.size === 0) return [];
  const matched: MatchedInstallation[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { data } = await appOctokit.request('GET /app/installations', {
      per_page: PER_PAGE,
      page,
    });
    const installations = (data as RawInstallation[] | null) ?? [];
    for (const installation of installations) {
      const login = installation.account?.login;
      if (login && targets.has(login.toLowerCase())) {
        const accountType = installation.account?.type === 'Organization' ? 'Organization' : 'User';
        matched.push({
          id: installation.id,
          login,
          accountType,
          repositorySelection: installation.repository_selection === 'all' ? 'all' : 'selected',
          settingsUrl: settingsUrlFor(installation, login, accountType),
        });
      }
    }
    if (installations.length < PER_PAGE) break;
  }
  return matched;
}

/**
 * List every repository an installation can access. `installationOctokit` must
 * be authenticated as the installation (see `GitHubApp.getInstallationOctokit`).
 */
export async function listInstallationRepositories(
  installationOctokit: OctokitLike,
  installationId: number,
): Promise<AppInstallationRepo[]> {
  const out: AppInstallationRepo[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { data } = await installationOctokit.request('GET /installation/repositories', {
      per_page: PER_PAGE,
      page,
    });
    const body = (data as { repositories?: RawRepo[] } | null) ?? {};
    const batch = body.repositories ?? [];
    for (const repo of batch) {
      out.push({
        githubRepoId: repo.id,
        fullName: repo.full_name,
        defaultBranch: repo.default_branch ?? 'main',
        installationId,
        ...repoStats(repo),
      });
    }
    if (batch.length < PER_PAGE) break;
  }
  return out;
}

/** The status of a failed Octokit request, if it has one. */
function statusOf(err: unknown): unknown {
  return (err as { status?: unknown } | null)?.status;
}

/**
 * The id of the App installation that covers `owner/name` (app-authenticated
 * `GET /repos/{owner}/{repo}/installation`), or null when the App isn't
 * installed on it (404). Other errors propagate. `appOctokit` must be the
 * App-level Octokit.
 */
export async function findRepoInstallationId(
  appOctokit: OctokitLike,
  fullName: string,
): Promise<number | null> {
  const [owner, repo] = fullName.split('/');
  if (!owner || !repo) return null;
  try {
    const { data } = await appOctokit.request('GET /repos/{owner}/{repo}/installation', {
      owner,
      repo,
    });
    const id = (data as { id?: unknown } | null)?.id;
    return typeof id === 'number' ? id : null;
  } catch (err) {
    if (statusOf(err) === 404) return null;
    throw err;
  }
}

/**
 * One repository as an installation sees it (`GET /repos/{owner}/{repo}`), or
 * null when it can't (404). Other errors propagate.
 */
export async function getInstallationRepository(
  installationOctokit: OctokitLike,
  installationId: number,
  fullName: string,
): Promise<AppInstallationRepo | null> {
  const [owner, repo] = fullName.split('/');
  if (!owner || !repo) return null;
  try {
    const { data } = await installationOctokit.request('GET /repos/{owner}/{repo}', {
      owner,
      repo,
    });
    const r = data as RawRepo | null;
    if (!r || typeof r.id !== 'number' || typeof r.full_name !== 'string') return null;
    return {
      githubRepoId: r.id,
      fullName: r.full_name,
      defaultBranch: r.default_branch ?? 'main',
      installationId,
      ...repoStats(r),
    };
  } catch (err) {
    if (statusOf(err) === 404) return null;
    throw err;
  }
}

/**
 * List a repository's branch names. `installationOctokit` must be authenticated
 * as the installation that can access `owner/name`. Paginates
 * `GET /repos/{owner}/{repo}/branches`; returns `[]` for a malformed full name.
 * Powers the settings picker for `custom` branch targeting.
 */
export async function listRepoBranches(
  installationOctokit: OctokitLike,
  fullName: string,
): Promise<string[]> {
  const [owner, repo] = fullName.split('/');
  if (!owner || !repo) return [];
  const out: string[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { data } = await installationOctokit.request('GET /repos/{owner}/{repo}/branches', {
      owner,
      repo,
      per_page: PER_PAGE,
      page,
    });
    const batch = (data as RawBranch[] | null) ?? [];
    for (const branch of batch) out.push(branch.name);
    if (batch.length < PER_PAGE) break;
  }
  return out;
}

/**
 * Resolve a single commit (by sha or ref) to its subject + GitHub URL.
 * `installationOctokit` must be able to access `owner/name`. Returns `null` for a
 * malformed full name or when the commit can't be fetched. Used to show the last
 * indexed commit as a readable link in the dashboard.
 */
export async function getRepoCommit(
  installationOctokit: OctokitLike,
  fullName: string,
  ref: string,
): Promise<RepoCommit | null> {
  const [owner, repo] = fullName.split('/');
  if (!owner || !repo) return null;
  const { data } = await installationOctokit.request('GET /repos/{owner}/{repo}/commits/{ref}', {
    owner,
    repo,
    ref,
  });
  const commit = data as RawCommit | null;
  if (!commit || typeof commit.sha !== 'string') return null;
  // The subject line only — commit bodies can be long and we render inline.
  const message = (commit.commit?.message ?? '').split('\n', 1)[0] ?? '';
  const htmlUrl = commit.html_url ?? `https://github.com/${fullName}/commit/${commit.sha}`;
  return { sha: commit.sha, message, htmlUrl };
}
