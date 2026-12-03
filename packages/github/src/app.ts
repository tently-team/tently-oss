import { App } from '@octokit/app';
import {
  type AccountInstallations,
  type AppInstallationRepo,
  type RepoCommit,
  findInstallationIdForAccount,
  findInstallationsForAccounts,
  findRepoInstallationId,
  getInstallationRepository,
  getRepoCommit,
  listInstallationRepositories,
  listRepoBranches,
} from './installations.js';
import { type GitHubRequestPolicy, octokitFor } from './rate-limit.js';
import {
  type CollaboratorPermission,
  type OctokitLike,
  getCollaboratorPermission,
  parseRepoTarget,
} from './reporting.js';

/**
 * GitHub App authentication.
 *
 * We are a GitHub App, not an OAuth app: every repo touch happens through a
 * short-lived *installation token* minted from the App's private key. Tokens
 * expire in ~1h and are scoped to a single installation, which is exactly the
 * "ephemeral source only" guarantee (CLAUDE.md §6) — we clone with a token that
 * dies, never with stored credentials.
 *
 * This module is I/O-capable (it mints tokens over the network); the pure
 * webhook/reporting logic lives in `webhooks.ts` / `reporting.ts`.
 */

/** Typed App config, loaded from env. */
export interface GitHubConfig {
  /** `GITHUB_APP_ID` — numeric App id (kept as string; Octokit accepts either). */
  appId: string;
  /** `GITHUB_APP_PRIVATE_KEY` — PEM. `\n` escapes are unescaped on load. */
  privateKey: string;
  /** `GITHUB_WEBHOOK_SECRET` — HMAC secret for signature verification. */
  webhookSecret: string;
}

/** The installation Octokit type, derived from `@octokit/app` so we never import `@octokit/core` directly. */
export type InstallationOctokit = Awaited<ReturnType<App['getInstallationOctokit']>>;

/** A minted installation token plus helpers for cloning with it. */
export interface InstallationToken {
  /** The short-lived `ghs_…` token. Treat as a secret; do not persist. */
  token: string;
  /** ISO-8601 expiry, when the auth strategy reports one. */
  expiresAt: string | null;
  /**
   * Clean HTTPS URL for `owner/name` — **no token**. The token is supplied
   * out-of-band via {@link authHeader} so it never lands in `.git/config` or a
   * git command's argv (where a failure would echo it into logs / Check Runs).
   * Clone into a sandbox, then discard — we persist decisions, never source (§6).
   */
  httpsUrl(fullName: string): string;
  /**
   * The `Authorization` header value that authenticates a clone
   * (`Basic base64(x-access-token:<token>)`). Pass it to git via
   * `http.extraHeader` (env-injected, not argv) so the secret stays out of the
   * process command line and the on-disk config.
   */
  authHeader: string;
}

/** The authenticated App plus the two things callers need: an Octokit and a raw token. */
export interface GitHubApp {
  /** The underlying `@octokit/app` App (app-authenticated Octokit, webhooks, oauth). */
  readonly app: App;
  /** An installation-scoped Octokit for REST calls (Checks, comments, PR data). */
  getInstallationOctokit(installationId: number): Promise<InstallationOctokit>;
  /** A raw installation token + clone helpers, for cloning in the worker sandbox. */
  getInstallationToken(installationId: number): Promise<InstallationToken>;
  /**
   * A token narrowed to ONE repository with `contents: read` only — the least
   * privilege a clone needs. Use it wherever the token leaves this process (the
   * E2B sandbox's egress proxy holds it for the life of a review): a leak then
   * exposes one repo read-only, not every repo in the installation read/write.
   */
  getRepoReadToken(installationId: number, fullName: string): Promise<InstallationToken>;
  /**
   * Whether the App installation still exists (and can be reached) — an
   * app-authenticated `GET /app/installations/{id}`. Returns false when GitHub
   * reports it gone (404) or any lookup error occurs. Used to fail a re-index
   * fast when the App was uninstalled, rather than enqueuing a job doomed to
   * fail in the worker.
   */
  isInstallationAlive(installationId: number): Promise<boolean>;
  /** Every repository one installation can access, all pages. */
  listInstallationRepos(installationId: number): Promise<AppInstallationRepo[]>;
  /**
   * `owner/name` as installation `installationId` sees it, or null unless the App
   * is installed on it through exactly that installation. Two requests at any
   * installation size (an installation token alone can also read any public
   * repo, so the installation is checked app-side first).
   */
  getInstallationRepo(
    installationId: number,
    fullName: string,
  ): Promise<AppInstallationRepo | null>;
  /**
   * A GitHub user's effective permission on a repo (collaborator, team or org
   * base permission), read through the installation; `none` when GitHub
   * answers 404. Decides who may connect a repo to a workspace.
   */
  getRepoPermission(
    installationId: number,
    fullName: string,
    username: string,
  ): Promise<CollaboratorPermission>;
  /**
   * List the repositories the App is installed on for a GitHub account login
   * (org or user) — the dashboard onboarding source. Returns `[]` when the App
   * is not installed for that login. No user token required.
   */
  listReposForAccount(login: string): Promise<AppInstallationRepo[]>;
  /**
   * The App's installations across every account in `logins` — the caller's
   * personal login plus the orgs they belong to — each with its settings page
   * on GitHub, and the repositories they grant (deduped by `githubRepoId`).
   * This is the add-repo picker's source: it surfaces org-owned installations,
   * not just the user's personal one. No user token required. Both lists are
   * empty when `logins` is empty or nothing matches.
   */
  listInstallationsForAccounts(logins: readonly string[]): Promise<AccountInstallations>;
  /**
   * List a repository's branch names, via the given installation. Powers the
   * settings picker for `custom` PR-review branch targeting. Returns `[]` when
   * the repo can't be reached.
   */
  listBranches(installationId: number, fullName: string): Promise<string[]>;
  /**
   * Resolve a commit (by sha/ref) to its subject + GitHub URL, via the given
   * installation. Powers the "last indexed commit" link in the dashboard.
   * Returns `null` when the commit can't be fetched.
   */
  getCommit(installationId: number, fullName: string, ref: string): Promise<RepoCommit | null>;
}

class MissingConfigError extends Error {
  constructor(key: string) {
    super(`Missing required GitHub App env var: ${key}`);
    this.name = 'MissingConfigError';
  }
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key];
  if (value === undefined || value === '') {
    throw new MissingConfigError(key);
  }
  return value;
}

/**
 * Load {@link GitHubConfig} from the environment. Private keys stored in a
 * single-line env var carry literal `\n`; we restore real newlines so the PEM
 * parses.
 */
export function loadGitHubConfig(env: NodeJS.ProcessEnv = process.env): GitHubConfig {
  return {
    appId: required(env, 'GITHUB_APP_ID'),
    privateKey: required(env, 'GITHUB_APP_PRIVATE_KEY').replace(/\\n/g, '\n'),
    webhookSecret: required(env, 'GITHUB_WEBHOOK_SECRET'),
  };
}

/** Shape of the installation auth result we read off Octokit's auth strategy. */
interface InstallationAuthResult {
  token: string;
  expiresAt?: string;
}

/** The clean (token-free) HTTPS URL for a repo. Auth rides in a header, not here. */
function httpsRepoUrl(fullName: string): string {
  return `https://github.com/${fullName}.git`;
}

/** The `Authorization: Basic …` value that authenticates a git clone with the token. */
function tokenAuthHeader(token: string): string {
  return `Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
}

/**
 * Construct a {@link GitHubApp} from config. Pure construction — no network call
 * happens until you ask for an Octokit or token.
 *
 * `requestPolicy` (`rate-limit.ts`): `patient` waits out short rate limits and
 * retries failed reads — for the worker, whose jobs have minutes; the default
 * `fail-fast` runs every request once — for the API, where a webhook delivery
 * has 10 seconds.
 */
export function createGitHubApp(
  config: GitHubConfig,
  options: { requestPolicy?: GitHubRequestPolicy } = {},
): GitHubApp {
  const app = new App({
    appId: config.appId,
    privateKey: config.privateKey,
    webhooks: { secret: config.webhookSecret },
    Octokit: octokitFor(options.requestPolicy ?? 'fail-fast'),
  });

  return {
    app,
    getInstallationOctokit(installationId) {
      return app.getInstallationOctokit(installationId);
    },
    async isInstallationAlive(installationId) {
      try {
        await app.octokit.request('GET /app/installations/{installation_id}', {
          installation_id: installationId,
        });
        return true;
      } catch {
        // 404 (uninstalled/suspended) or any transport error → treat as gone.
        return false;
      }
    },
    async getInstallationToken(installationId) {
      const octokit = await app.getInstallationOctokit(installationId);
      // The installation Octokit's auth strategy mints the underlying token.
      const auth = (await octokit.auth({ type: 'installation' })) as InstallationAuthResult;
      const token = auth.token;
      return {
        token,
        expiresAt: auth.expiresAt ?? null,
        httpsUrl: (fullName: string) => httpsRepoUrl(fullName),
        authHeader: tokenAuthHeader(token),
      };
    },
    async getRepoReadToken(installationId, fullName) {
      const name = fullName.split('/')[1];
      if (!name) throw new Error(`expected owner/name, got ${JSON.stringify(fullName)}`);
      // App-JWT-authenticated mint with an explicit scope: GitHub rejects the
      // request if the installation can't see that repo, so this fails closed.
      const { data } = await (app.octokit as unknown as OctokitLike).request(
        'POST /app/installations/{installation_id}/access_tokens',
        {
          installation_id: installationId,
          repositories: [name],
          permissions: { contents: 'read' },
        },
      );
      const { token, expires_at } = data as { token: string; expires_at?: string };
      return {
        token,
        expiresAt: expires_at ?? null,
        httpsUrl: (repo: string) => httpsRepoUrl(repo),
        authHeader: tokenAuthHeader(token),
      };
    },
    async listInstallationRepos(installationId) {
      const octokit = (await app.getInstallationOctokit(installationId)) as unknown as OctokitLike;
      return listInstallationRepositories(octokit, installationId);
    },
    async getInstallationRepo(installationId, fullName) {
      const appOctokit = app.octokit as unknown as OctokitLike;
      if ((await findRepoInstallationId(appOctokit, fullName)) !== installationId) return null;
      const octokit = (await app.getInstallationOctokit(installationId)) as unknown as OctokitLike;
      return getInstallationRepository(octokit, installationId, fullName);
    },
    async getRepoPermission(installationId, fullName, username) {
      const octokit = (await app.getInstallationOctokit(installationId)) as unknown as OctokitLike;
      try {
        return await getCollaboratorPermission(octokit, { ...parseRepoTarget(fullName), username });
      } catch (err) {
        if ((err as { status?: unknown } | null)?.status === 404) return 'none';
        throw err;
      }
    },
    async listReposForAccount(login) {
      // App-authenticated lookup of the installation for this account…
      const appOctokit = app.octokit as unknown as OctokitLike;
      const installationId = await findInstallationIdForAccount(appOctokit, login);
      if (installationId === null) return [];
      // …then the installation token lists its repos.
      const octokit = (await app.getInstallationOctokit(installationId)) as unknown as OctokitLike;
      return listInstallationRepositories(octokit, installationId);
    },
    async listInstallationsForAccounts(logins) {
      // One app-authenticated pass finds every installation the caller can
      // reach; each installation token then lists its repos. A repo the App
      // can see under two matched accounts is deduped by githubRepoId.
      const appOctokit = app.octokit as unknown as OctokitLike;
      const installations = await findInstallationsForAccounts(appOctokit, logins);
      const byRepoId = new Map<number, AppInstallationRepo>();
      for (const installation of installations) {
        const octokit = (await app.getInstallationOctokit(
          installation.id,
        )) as unknown as OctokitLike;
        const repos = await listInstallationRepositories(octokit, installation.id);
        for (const repo of repos) {
          if (!byRepoId.has(repo.githubRepoId)) byRepoId.set(repo.githubRepoId, repo);
        }
      }
      return { installations, repos: [...byRepoId.values()] };
    },
    async listBranches(installationId, fullName) {
      const octokit = (await app.getInstallationOctokit(installationId)) as unknown as OctokitLike;
      return listRepoBranches(octokit, fullName);
    },
    async getCommit(installationId, fullName, ref) {
      const octokit = (await app.getInstallationOctokit(installationId)) as unknown as OctokitLike;
      return getRepoCommit(octokit, fullName, ref);
    },
  };
}
