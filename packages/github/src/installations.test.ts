import { describe, expect, it } from 'vitest';
import {
  findInstallationIdForAccount,
  findInstallationsForAccounts,
  findRepoInstallationId,
  getInstallationRepository,
  getRepoCommit,
  listInstallationRepositories,
  listRepoBranches,
} from './installations.js';
import type { OctokitLike } from './reporting.js';

/** A tiny OctokitLike that returns queued responses per route and records params. */
function makeOctokit(responses: Record<string, Array<{ status: number; data: unknown }>>) {
  const calls: Array<{ route: string; params?: Record<string, unknown> }> = [];
  const queues = new Map(Object.entries(responses).map(([k, v]) => [k, [...v]]));
  const octokit: OctokitLike = {
    async request(route, params) {
      calls.push({ route, params });
      const queue = queues.get(route);
      if (!queue || queue.length === 0) return { status: 200, data: [] };
      return queue.shift()!;
    },
  };
  return { octokit, calls };
}

describe('findInstallationIdForAccount', () => {
  it('matches the account login case-insensitively', async () => {
    const { octokit } = makeOctokit({
      'GET /app/installations': [
        {
          status: 200,
          data: [
            { id: 1, account: { login: 'other' } },
            { id: 2, account: { login: 'Octo' } },
          ],
        },
      ],
    });
    expect(await findInstallationIdForAccount(octokit, 'octo')).toBe(2);
  });

  it('returns null when the App is not installed for the account', async () => {
    const { octokit } = makeOctokit({
      'GET /app/installations': [{ status: 200, data: [{ id: 1, account: { login: 'other' } }] }],
    });
    expect(await findInstallationIdForAccount(octokit, 'octo')).toBeNull();
  });

  it('paginates until a short page and tolerates a null account', async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      account: { login: `acct${i}` },
    }));
    const { octokit, calls } = makeOctokit({
      'GET /app/installations': [
        { status: 200, data: fullPage },
        {
          status: 200,
          data: [
            { id: 200, account: null },
            { id: 201, account: { login: 'octo' } },
          ],
        },
      ],
    });
    expect(await findInstallationIdForAccount(octokit, 'octo')).toBe(201);
    expect(calls).toHaveLength(2);
    expect(calls[1].params).toMatchObject({ page: 2 });
  });
});

describe('findInstallationsForAccounts', () => {
  it('matches every account in the set, case-insensitively, keeping ids and logins', async () => {
    const { octokit } = makeOctokit({
      'GET /app/installations': [
        {
          status: 200,
          data: [
            { id: 1, account: { login: 'octocat' } },
            { id: 2, account: { login: 'Acme' } },
            { id: 3, account: { login: 'other' } },
          ],
        },
      ],
    });
    const matched = await findInstallationsForAccounts(octokit, ['OctoCat', 'acme']);
    expect(matched.map(({ id, login }) => ({ id, login }))).toEqual([
      { id: 1, login: 'octocat' },
      { id: 2, login: 'Acme' },
    ]);
  });

  it('carries where each installation’s repositories are picked on GitHub', async () => {
    const { octokit } = makeOctokit({
      'GET /app/installations': [
        {
          status: 200,
          data: [
            {
              id: 7,
              account: { login: 'acme', type: 'Organization' },
              html_url: 'https://github.com/organizations/acme/settings/installations/7',
              repository_selection: 'all',
            },
            // No html_url: built from the account.
            {
              id: 8,
              account: { login: 'octocat', type: 'User' },
              repository_selection: 'selected',
            },
            { id: 9, account: { login: 'Big Co', type: 'Organization' } },
          ],
        },
      ],
    });
    const matched = await findInstallationsForAccounts(octokit, ['acme', 'octocat', 'big co']);
    expect(matched).toEqual([
      {
        id: 7,
        login: 'acme',
        accountType: 'Organization',
        repositorySelection: 'all',
        settingsUrl: 'https://github.com/organizations/acme/settings/installations/7',
      },
      {
        id: 8,
        login: 'octocat',
        accountType: 'User',
        repositorySelection: 'selected',
        settingsUrl: 'https://github.com/settings/installations/8',
      },
      {
        id: 9,
        login: 'Big Co',
        accountType: 'Organization',
        repositorySelection: 'selected',
        settingsUrl: 'https://github.com/organizations/Big%20Co/settings/installations/9',
      },
    ]);
  });

  it('returns [] for an empty login set without calling the API', async () => {
    const { octokit, calls } = makeOctokit({});
    expect(await findInstallationsForAccounts(octokit, [])).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('paginates and tolerates a null account', async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      account: { login: `acct${i}` },
    }));
    const { octokit, calls } = makeOctokit({
      'GET /app/installations': [
        { status: 200, data: fullPage },
        {
          status: 200,
          data: [
            { id: 200, account: null },
            { id: 201, account: { login: 'acct0' } },
          ],
        },
      ],
    });
    const matched = await findInstallationsForAccounts(octokit, ['acct0']);
    // acct0 appears on both pages (id 1 and id 201); both match.
    expect(matched.map((m) => m.id)).toEqual([1, 201]);
    expect(calls).toHaveLength(2);
  });
});

describe('listInstallationRepositories', () => {
  it('maps repos, their stars and visibility, and defaults a missing default_branch to main', async () => {
    const { octokit } = makeOctokit({
      'GET /installation/repositories': [
        {
          status: 200,
          data: {
            total_count: 2,
            repositories: [
              {
                id: 10,
                full_name: 'octo/app',
                default_branch: 'trunk',
                stargazers_count: 1200,
                private: false,
              },
              { id: 11, full_name: 'octo/lib' },
            ],
          },
        },
      ],
    });
    const repos = await listInstallationRepositories(octokit, 99);
    expect(repos).toStrictEqual([
      {
        githubRepoId: 10,
        fullName: 'octo/app',
        defaultBranch: 'trunk',
        installationId: 99,
        stars: 1200,
        private: false,
      },
      // No stats in the payload: none in the result (not `undefined` keys).
      { githubRepoId: 11, fullName: 'octo/lib', defaultBranch: 'main', installationId: 99 },
    ]);
  });

  it('paginates a full page then stops on a short one', async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => ({
      id: i,
      full_name: `octo/r${i}`,
    }));
    const { octokit, calls } = makeOctokit({
      'GET /installation/repositories': [
        { status: 200, data: { repositories: fullPage } },
        { status: 200, data: { repositories: [{ id: 999, full_name: 'octo/last' }] } },
      ],
    });
    const repos = await listInstallationRepositories(octokit, 5);
    expect(repos).toHaveLength(101);
    expect(calls).toHaveLength(2);
  });
});

describe('listRepoBranches', () => {
  it('extracts branch names for a repo', async () => {
    const { octokit, calls } = makeOctokit({
      'GET /repos/{owner}/{repo}/branches': [
        { status: 200, data: [{ name: 'main' }, { name: 'develop' }, { name: 'release/1.2' }] },
      ],
    });
    const branches = await listRepoBranches(octokit, 'octo/app');
    expect(branches).toEqual(['main', 'develop', 'release/1.2']);
    expect(calls[0]?.params).toMatchObject({ owner: 'octo', repo: 'app' });
  });

  it('returns [] for a malformed full name (no GitHub call)', async () => {
    const { octokit, calls } = makeOctokit({});
    expect(await listRepoBranches(octokit, 'not-a-full-name')).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});

describe('getRepoCommit', () => {
  it('resolves a commit to its subject line and URL', async () => {
    const { octokit, calls } = makeOctokit({
      'GET /repos/{owner}/{repo}/commits/{ref}': [
        {
          status: 200,
          data: {
            sha: 'abc1234def',
            html_url: 'https://github.com/octo/app/commit/abc1234def',
            commit: { message: 'feat: add widgets\n\nlong body here' },
          },
        },
      ],
    });
    const commit = await getRepoCommit(octokit, 'octo/app', 'abc1234def');
    expect(commit).toEqual({
      sha: 'abc1234def',
      message: 'feat: add widgets',
      htmlUrl: 'https://github.com/octo/app/commit/abc1234def',
    });
    expect(calls[0]?.params).toMatchObject({ owner: 'octo', repo: 'app', ref: 'abc1234def' });
  });

  it('falls back to a constructed URL when GitHub omits html_url', async () => {
    const { octokit } = makeOctokit({
      'GET /repos/{owner}/{repo}/commits/{ref}': [
        { status: 200, data: { sha: 'deadbeef', commit: { message: 'fix: thing' } } },
      ],
    });
    const commit = await getRepoCommit(octokit, 'octo/app', 'deadbeef');
    expect(commit?.htmlUrl).toBe('https://github.com/octo/app/commit/deadbeef');
  });

  it('returns null for a malformed full name (no GitHub call)', async () => {
    const { octokit, calls } = makeOctokit({});
    expect(await getRepoCommit(octokit, 'nope', 'sha')).toBeNull();
    expect(calls).toHaveLength(0);
  });
});

describe('findRepoInstallationId', () => {
  it('returns the id of the installation covering the repo', async () => {
    const { octokit, calls } = makeOctokit({
      'GET /repos/{owner}/{repo}/installation': [{ status: 200, data: { id: 7 } }],
    });
    expect(await findRepoInstallationId(octokit, 'octo-org/x')).toBe(7);
    expect(calls[0]?.params).toEqual({ owner: 'octo-org', repo: 'x' });
  });

  it('returns null when the App is not installed on it (404), rethrows anything else', async () => {
    const failing = (status: number): OctokitLike => ({
      async request() {
        throw Object.assign(new Error(`HTTP ${status}`), { status });
      },
    });
    expect(await findRepoInstallationId(failing(404), 'a/b')).toBeNull();
    await expect(findRepoInstallationId(failing(502), 'a/b')).rejects.toThrow('HTTP 502');
    expect(await findRepoInstallationId(failing(404), 'malformed')).toBeNull();
  });
});

describe('getInstallationRepository', () => {
  it("maps GitHub's repo, or null on 404", async () => {
    const { octokit } = makeOctokit({
      'GET /repos/{owner}/{repo}': [
        { status: 200, data: { id: 11, full_name: 'octo-org/x', default_branch: 'master' } },
      ],
    });
    expect(await getInstallationRepository(octokit, 7, 'octo-org/x')).toEqual({
      githubRepoId: 11,
      fullName: 'octo-org/x',
      defaultBranch: 'master',
      installationId: 7,
    });
    const gone: OctokitLike = {
      async request() {
        throw Object.assign(new Error('Not Found'), { status: 404 });
      },
    };
    expect(await getInstallationRepository(gone, 7, 'octo-org/x')).toBeNull();
  });
});
