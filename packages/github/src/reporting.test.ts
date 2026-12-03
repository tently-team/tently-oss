import type { Finding } from '@repo/core';
import { describe, expect, it, vi } from 'vitest';
import {
  type OctokitLike,
  REVIEW_COMMENT_MARKER,
  TENTLY_SITE_URL,
  addPrReaction,
  addReviewCommentReaction,
  completeCheckRun,
  createCheckRun,
  isUnresolvableAnchorError,
  parseRepoTarget,
  postFindingComment,
  renderFindingComment,
  renderReviewComment,
  startCheckRun,
  upsertReviewComment,
} from './reporting.js';

const driftFinding: Finding = {
  category: 'DRIFT',
  severity: 'HIGH',
  confidence: 0.82,
  title: 'Uses fetch() instead of the shared http client',
  body: 'This module calls `fetch()` directly. The team standardized on `@repo/http` for retries and tracing.',
  location: { path: 'src/api/client.ts', line: 12 },
  decisionId: '44444444-4444-4444-4444-444444444444',
  impactedSymbolUids: [],
  evidence: [{ path: 'src/api/client.ts', startLine: 12, quote: "fetch('/api/users')" }],
};

const regressionFinding: Finding = {
  category: 'REGRESSION',
  severity: 'CRITICAL',
  confidence: 0.95,
  title: 'Renaming `parseUser` breaks 3 callers',
  body: 'The exported `parseUser` is renamed but callers still import the old name.',
  location: { path: 'src/user.ts', line: 5, endLine: 9 },
  impactedSymbolUids: ['src/auth.ts#validateSession', 'src/api/me.ts#handler'],
  evidence: [{ path: 'src/user.ts', startLine: 5, quote: 'export function parseUser(raw) {' }],
};

describe('renderFindingComment', () => {
  it('renders a DRIFT finding with its decision citation', () => {
    const md = renderFindingComment(driftFinding);
    expect(md).toContain('### Decision drift: Uses fetch()');
    expect(md).toContain('**Severity:** 🟠 High · **Confidence:** 82%');
    expect(md).toContain('Violates decision `44444444-4444-4444-4444-444444444444`');
    expect(md).not.toContain('Impacted symbols');
    expect(md).toMatchSnapshot();
  });

  it('renders the decision title in the footer when provided (not the raw UUID)', () => {
    const md = renderFindingComment(driftFinding, 'Use a repository interface for all data access');
    expect(md).toContain('Violates decision: **Use a repository interface for all data access**');
    expect(md).not.toContain('44444444-4444-4444-4444-444444444444');
  });

  it('renders a REGRESSION finding with impacted symbols and no decision citation', () => {
    const md = renderFindingComment(regressionFinding);
    expect(md).toContain('### Regression: Renaming `parseUser`');
    expect(md).toContain('**Severity:** 🔴 Critical · **Confidence:** 95%');
    expect(md).toContain('**Impacted symbols:**');
    expect(md).toContain('- `src/auth.ts#validateSession`');
    expect(md).not.toContain('Violates decision');
    expect(md).toMatchSnapshot();
  });
});

describe('parseRepoTarget', () => {
  it('splits owner/name', () => {
    expect(parseRepoTarget('acme/widgets')).toEqual({ owner: 'acme', repo: 'widgets' });
  });

  it('rejects malformed names', () => {
    expect(() => parseRepoTarget('widgets')).toThrow();
    expect(() => parseRepoTarget('/widgets')).toThrow();
    expect(() => parseRepoTarget('acme/')).toThrow();
  });
});

function mockOctokit(data: unknown): OctokitLike & { request: ReturnType<typeof vi.fn> } {
  return { request: vi.fn().mockResolvedValue({ status: 200, data }) };
}

describe('Check Run posting', () => {
  it('creates an in_progress run and returns its id', async () => {
    const octokit = mockOctokit({ id: 7001 });
    const run = await startCheckRun(octokit, {
      owner: 'acme',
      repo: 'widgets',
      headSha: 'abc123',
    });
    expect(run.id).toBe(7001);
    expect(octokit.request).toHaveBeenCalledWith(
      'POST /repos/{owner}/{repo}/check-runs',
      expect.objectContaining({ head_sha: 'abc123', status: 'in_progress', name: 'Tently' }),
    );
  });

  it('defaults a created run to queued', async () => {
    const octokit = mockOctokit({ id: 1 });
    await createCheckRun(octokit, { owner: 'acme', repo: 'widgets', headSha: 'abc' });
    expect(octokit.request).toHaveBeenCalledWith(
      'POST /repos/{owner}/{repo}/check-runs',
      expect.objectContaining({ status: 'queued' }),
    );
  });

  it('completes a run with a conclusion', async () => {
    const octokit = mockOctokit({});
    await completeCheckRun(octokit, {
      owner: 'acme',
      repo: 'widgets',
      checkRunId: 7001,
      conclusion: 'failure',
      output: { title: 'Tently', summary: '1 finding' },
    });
    expect(octokit.request).toHaveBeenCalledWith(
      'PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}',
      expect.objectContaining({
        check_run_id: 7001,
        status: 'completed',
        conclusion: 'failure',
      }),
    );
  });
});

describe('postFindingComment', () => {
  it('posts a single-line review comment and returns the comment id', async () => {
    const octokit = mockOctokit({ id: 90210 });
    const posted = await postFindingComment(octokit, {
      owner: 'acme',
      repo: 'widgets',
      prNumber: 42,
      headSha: 'abc123',
      finding: driftFinding,
    });
    expect(posted.githubCommentId).toBe('90210');
    const [, params] = octokit.request.mock.calls[0]!;
    expect(params).toMatchObject({
      pull_number: 42,
      commit_id: 'abc123',
      path: 'src/api/client.ts',
      line: 12,
      side: 'RIGHT',
    });
    expect(params.start_line).toBeUndefined();
  });

  it('anchors a range comment with start_line/line', async () => {
    const octokit = mockOctokit({ id: 5 });
    await postFindingComment(octokit, {
      owner: 'acme',
      repo: 'widgets',
      prNumber: 42,
      headSha: 'abc123',
      finding: regressionFinding,
    });
    const [, params] = octokit.request.mock.calls[0]!;
    expect(params).toMatchObject({ start_line: 5, line: 9, start_side: 'RIGHT' });
  });

  it('falls back to a PR-level comment when the path is not in the diff (422)', async () => {
    // First call (inline) rejects with the unresolved-anchor 422; second call
    // (issue comment) succeeds. The finding must still be reported, with its
    // location embedded in the body, and the returned id is the fallback's.
    const anchorErr = Object.assign(
      new Error('Validation Failed: pull_request_review_thread.path could not be resolved'),
      {
        status: 422,
      },
    );
    const request = vi
      .fn()
      .mockRejectedValueOnce(anchorErr)
      .mockResolvedValueOnce({ status: 201, data: { id: 55501 } });
    const octokit: OctokitLike & { request: typeof request } = { request };

    const posted = await postFindingComment(octokit, {
      owner: 'acme',
      repo: 'widgets',
      prNumber: 42,
      headSha: 'abc123',
      finding: driftFinding,
    });

    expect(posted.githubCommentId).toBe('55501');
    expect(request).toHaveBeenCalledTimes(2);
    const [route, params] = request.mock.calls[1]!;
    expect(route).toBe('POST /repos/{owner}/{repo}/issues/{issue_number}/comments');
    expect(params).toMatchObject({ issue_number: 42 });
    expect(params.body).toContain('src/api/client.ts:12');
    expect(params.body).toContain('not in this PR');
  });

  it('propagates a non-anchor error (auth/5xx) instead of falling back', async () => {
    const authErr = Object.assign(new Error('Bad credentials'), { status: 401 });
    const request = vi.fn().mockRejectedValueOnce(authErr);
    const octokit: OctokitLike & { request: typeof request } = { request };
    await expect(
      postFindingComment(octokit, {
        owner: 'acme',
        repo: 'widgets',
        prNumber: 42,
        headSha: 'abc123',
        finding: driftFinding,
      }),
    ).rejects.toThrow('Bad credentials');
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe('isUnresolvableAnchorError', () => {
  it('matches a 422 path-resolution validation failure', () => {
    const err = Object.assign(
      new Error('Validation Failed: pull_request_review_thread.path could not be resolved'),
      { status: 422 },
    );
    expect(isUnresolvableAnchorError(err)).toBe(true);
  });

  it('matches when the detail is on the response data rather than the message', () => {
    const err = {
      status: 422,
      response: {
        data: {
          errors: [{ field: 'line', code: 'invalid', message: 'line could not be resolved' }],
        },
      },
    };
    expect(isUnresolvableAnchorError(err)).toBe(true);
  });

  it('rejects non-422 and unrelated 422 errors', () => {
    expect(isUnresolvableAnchorError(Object.assign(new Error('x'), { status: 500 }))).toBe(false);
    expect(
      isUnresolvableAnchorError(Object.assign(new Error('some other validation'), { status: 422 })),
    ).toBe(false);
    expect(isUnresolvableAnchorError(null)).toBe(false);
    expect(isUnresolvableAnchorError('nope')).toBe(false);
  });
});

describe('reactions', () => {
  it('stamps 👀 on the PR by default (issue reactions endpoint)', async () => {
    const octokit = mockOctokit({ id: 1 });
    await addPrReaction(octokit, { owner: 'acme', repo: 'widgets', prNumber: 42 });
    expect(octokit.request).toHaveBeenCalledWith(
      'POST /repos/{owner}/{repo}/issues/{issue_number}/reactions',
      { owner: 'acme', repo: 'widgets', issue_number: 42, content: 'eyes' },
    );
  });

  it('reacts on a review comment with the given content, coercing the id to a number', async () => {
    const octokit = mockOctokit({ id: 1 });
    await addReviewCommentReaction(octokit, {
      owner: 'acme',
      repo: 'widgets',
      commentId: '9001',
      content: '+1',
    });
    expect(octokit.request).toHaveBeenCalledWith(
      'POST /repos/{owner}/{repo}/pulls/comments/{comment_id}/reactions',
      { owner: 'acme', repo: 'widgets', comment_id: 9001, content: '+1' },
    );
  });
});

describe('renderReviewComment', () => {
  it('renders all findings in one marked comment with a tally and evidence', () => {
    const md = renderReviewComment({
      items: [{ finding: driftFinding }, { finding: regressionFinding, decisionTitle: null }],
    });
    expect(md.startsWith(REVIEW_COMMENT_MARKER)).toBe(true);
    expect(md).toContain('## 🛡️ Tently review');
    expect(md).toContain('Found **2** findings');
    expect(md).toContain('### 1.');
    expect(md).toContain('### 2.');
    expect(md).toContain('Uses fetch() instead of the shared http client');
    expect(md).toContain('Renaming `parseUser`');
    expect(md).toContain('<details><summary>Evidence</summary>');
    expect(md).toContain("fetch('/api/users')");
    expect(md).toContain('**Impacted symbols:**');
  });

  it('renders a clean, still-marked comment when there are no findings', () => {
    const md = renderReviewComment({ items: [] });
    expect(md).toContain(REVIEW_COMMENT_MARKER);
    expect(md).toContain('No design-intent regressions or decision drift found');
  });

  it('links the footer to the Tently site, with or without findings', () => {
    const link = `Posted by [Tently](${TENTLY_SITE_URL})`;
    expect(renderReviewComment({ items: [] })).toContain(link);
    expect(
      renderReviewComment({ items: [{ finding: driftFinding, decisionTitle: 'No I/O' }] }),
    ).toContain(link);
    expect(TENTLY_SITE_URL).toMatch(/^https:\/\/tently\.dev\/\?utm_source=github/);
  });
});

interface RouteHandlers {
  [route: string]: (params: Record<string, unknown>) => { status: number; data: unknown };
}

function routeMock(handlers: RouteHandlers): {
  octokit: OctokitLike;
  calls: Array<{ route: string; params: Record<string, unknown> }>;
} {
  const calls: Array<{ route: string; params: Record<string, unknown> }> = [];
  const octokit: OctokitLike = {
    async request(route, params = {}) {
      calls.push({ route, params });
      const handler = handlers[route];
      if (!handler) throw new Error(`unexpected route: ${route}`);
      return handler(params);
    },
  };
  return { octokit, calls };
}

describe('upsertReviewComment', () => {
  it('creates a new issue comment when none exists', async () => {
    const { octokit, calls } = routeMock({
      'GET /repos/{owner}/{repo}/issues/{issue_number}/comments': () => ({ status: 200, data: [] }),
      'POST /repos/{owner}/{repo}/issues/{issue_number}/comments': () => ({
        status: 201,
        data: { id: 123 },
      }),
    });
    const res = await upsertReviewComment(octokit, {
      owner: 'acme',
      repo: 'widgets',
      prNumber: 7,
      body: `${REVIEW_COMMENT_MARKER}\nhello`,
    });
    expect(res.githubCommentId).toBe('123');
    expect(calls.some((c) => c.route.startsWith('POST'))).toBe(true);
    expect(calls.some((c) => c.route.startsWith('PATCH'))).toBe(false);
  });

  it('updates the existing marked comment instead of duplicating', async () => {
    const { octokit, calls } = routeMock({
      'GET /repos/{owner}/{repo}/issues/{issue_number}/comments': () => ({
        status: 200,
        data: [{ id: 99, body: `stale ${REVIEW_COMMENT_MARKER}` }],
      }),
      'PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}': () => ({
        status: 200,
        data: { id: 99 },
      }),
    });
    const res = await upsertReviewComment(octokit, {
      owner: 'acme',
      repo: 'widgets',
      prNumber: 7,
      body: `${REVIEW_COMMENT_MARKER}\nfresh`,
    });
    expect(res.githubCommentId).toBe('99');
    const patch = calls.find((c) => c.route.startsWith('PATCH'));
    expect(patch?.params.comment_id).toBe(99);
    expect(calls.some((c) => c.route.startsWith('POST'))).toBe(false);
  });

  it('a notice under its own marker never overwrites the posted review comment', async () => {
    const { octokit, calls } = routeMock({
      'GET /repos/{owner}/{repo}/issues/{issue_number}/comments': () => ({
        status: 200,
        data: [{ id: 99, body: `${REVIEW_COMMENT_MARKER}\nfindings` }],
      }),
      'POST /repos/{owner}/{repo}/issues/{issue_number}/comments': () => ({
        status: 201,
        data: { id: 100 },
      }),
    });
    const res = await upsertReviewComment(octokit, {
      owner: 'acme',
      repo: 'widgets',
      prNumber: 7,
      body: '<!-- tently-notice -->\nWaiting for the index.',
      marker: '<!-- tently-notice -->',
    });
    expect(res.githubCommentId).toBe('100');
    expect(calls.some((c) => c.route.startsWith('PATCH'))).toBe(false);
  });
});
