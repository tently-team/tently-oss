import type { GitHubApp } from '@repo/github';
import { describe, expect, it, vi } from 'vitest';
import { createGithubPort } from './port.js';

/** A port over an Octokit whose `request` answers by route. */
function portAnswering(answers: Record<string, unknown>) {
  const request = vi.fn(async (route: string, params: { page?: number } = {}) => {
    if (!(route in answers)) throw new Error(`unexpected request: ${route}`);
    // A paginated list has one page.
    if ((params.page ?? 1) > 1) return { data: [] };
    return { data: answers[route] };
  });
  const app = { getInstallationOctokit: vi.fn(async () => ({ request })) } as unknown as GitHubApp;
  return { port: createGithubPort(app), request };
}

const PR_FILES = [{ filename: 'apps/worker/x.ts', additions: 9, deletions: 1 }];
const PR_COMMENTS = [{ body: 'Ship it' }, { body: '  ' }];

describe('merged PR mining reads', () => {
  it('lists merged PRs with the title and body the list already carries', async () => {
    const { port } = portAnswering({
      'GET /repos/{owner}/{repo}/pulls': [
        { number: 9, merged_at: '2026-10-01T00:00:00Z', title: 'Queue', body: 'Use JobQueue' },
        { number: 8, merged_at: null, title: 'Closed unmerged', body: '' },
        { number: 7, merged_at: '2026-09-30T00:00:00Z', title: 'Cache', body: null },
      ],
    });
    const prs = await port.listRecentMergedPrs({ installationId: 1, fullName: 'a/b', limit: 5 });
    expect(prs).toEqual([
      { number: 9, title: 'Queue', body: 'Use JobQueue' },
      { number: 7, title: 'Cache', body: '' },
    ]);
  });

  it('skips fetching the PR itself when given its summary', async () => {
    const { port, request } = portAnswering({
      'GET /repos/{owner}/{repo}/pulls/{pull_number}/files': PR_FILES,
      'GET /repos/{owner}/{repo}/issues/{issue_number}/comments': PR_COMMENTS,
    });
    const pr = await port.getMergedPr({
      installationId: 1,
      fullName: 'a/b',
      prNumber: 9,
      summary: { number: 9, title: 'Queue', body: 'Use JobQueue' },
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(pr).toEqual({
      number: 9,
      title: 'Queue',
      body: 'Use JobQueue',
      comments: ['Ship it'],
      diffSummary: 'apps/worker/x.ts +9 -1',
    });
  });

  it('fetches the PR when no summary is given (a merge webhook)', async () => {
    const { port, request } = portAnswering({
      'GET /repos/{owner}/{repo}/pulls/{pull_number}': { title: '', body: null },
      'GET /repos/{owner}/{repo}/pulls/{pull_number}/files': PR_FILES,
      'GET /repos/{owner}/{repo}/issues/{issue_number}/comments': [],
    });
    const pr = await port.getMergedPr({ installationId: 1, fullName: 'a/b', prNumber: 4 });
    expect(request).toHaveBeenCalledTimes(3);
    expect(pr.title).toBe('PR #4');
  });
});

describe('canReachRepo', () => {
  function portThrowing(err: unknown) {
    const request = vi.fn(async () => {
      throw err;
    });
    const app = {
      getInstallationOctokit: vi.fn(async () => ({ request })),
    } as unknown as GitHubApp;
    return createGithubPort(app);
  }

  it('is true when GitHub serves the repo', async () => {
    const { port } = portAnswering({ 'GET /repos/{owner}/{repo}': { id: 1 } });
    expect(await port.canReachRepo({ installationId: 1, fullName: 'a/b' })).toBe(true);
  });

  it('is false on 401/403/404: access was removed or the repo is gone', async () => {
    for (const status of [401, 403, 404]) {
      const port = portThrowing(Object.assign(new Error('nope'), { status }));
      expect(await port.canReachRepo({ installationId: 1, fullName: 'a/b' })).toBe(false);
    }
  });

  it('is false when the installation itself is gone (minting its token 404s)', async () => {
    const app = {
      getInstallationOctokit: vi.fn(async () => {
        throw Object.assign(new Error('Not Found'), { status: 404 });
      }),
    } as unknown as GitHubApp;
    const port = createGithubPort(app);
    expect(await port.canReachRepo({ installationId: 1, fullName: 'a/b' })).toBe(false);
  });

  it('rethrows a rate limit or an outage instead of reading it as "gone"', async () => {
    const limited = portThrowing(
      Object.assign(new Error('API rate limit exceeded'), {
        status: 403,
        response: { headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '9999999999' } },
      }),
    );
    await expect(limited.canReachRepo({ installationId: 1, fullName: 'a/b' })).rejects.toThrow(
      'rate limit',
    );
    const down = portThrowing(Object.assign(new Error('Bad Gateway'), { status: 502 }));
    await expect(down.canReachRepo({ installationId: 1, fullName: 'a/b' })).rejects.toThrow(
      'Bad Gateway',
    );
  });
});
