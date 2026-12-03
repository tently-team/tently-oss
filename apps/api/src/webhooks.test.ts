import type {
  EnqueueOptions,
  FindingFeedbackSignal,
  FindingState,
  JobData,
  JobQueue,
  PurgedReview,
  StoredFinding,
} from '@repo/core';
import type { GitHubApp } from '@repo/github';
import { signWebhookPayload } from '@repo/github';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import type { Repositories } from './plugins/db.js';

const WEBHOOK_SECRET = 'test-webhook-secret';
const ORG_ID = '11111111-1111-1111-1111-111111111111';
const REPO_ID = '22222222-2222-2222-2222-222222222222';
const INSTALLATION_ID = 555;
// The repo lives under `acme/widgets`, but its org's github_login is a *different*
// personal login (`someone-else`) — the exact shape the owner-login lookup used to skip.
const REPO_FULL_NAME = 'acme/widgets';

const testConfig = loadConfig({
  NODE_ENV: 'test',
  SESSION_SECRET: 'test-session-secret-at-least-32-chars-long',
  GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
});

/**
 * A spy JobQueue that records every enqueue (with options) and PR purge. The
 * next purge returns `superseded` (the queued reviews it removed).
 */
function makeJobsSpy(superseded: PurgedReview[] = []) {
  const calls: Array<{ queue: string; data: JobData; options?: EnqueueOptions }> = [];
  const purges: Array<{ repoId: string; prNumber: number }> = [];
  const jobs: JobQueue = {
    async enqueue(queue, data, options) {
      calls.push({ queue, data, options });
      return `job-${calls.length}`;
    },
    async purgeForRepo() {
      return 0;
    },
    async purgeForPr(repoId, prNumber) {
      purges.push({ repoId, prNumber });
      return superseded.splice(0);
    },
  };
  return { jobs, calls, purges };
}

/**
 * Fake repositories: the webhook resolver recovers the tenant from the
 * installation id (not the repo owner login), so the one real lookup is
 * `repos.findByInstallation`. The org keyed to the repo owner (`acme`) does not
 * exist — proving resolution no longer depends on it.
 */
function makeRepositories(): Repositories {
  return {
    orgs: {
      async findByGithubLogin() {
        // No org is keyed to the repo owner login; resolution must not use this.
        return null;
      },
    },
    repos: {
      async findByInstallation(installationId: number, fullName: string) {
        if (installationId !== INSTALLATION_ID || fullName !== REPO_FULL_NAME) return null;
        return {
          id: REPO_ID,
          orgId: ORG_ID,
          githubRepoId: 100,
          fullName: REPO_FULL_NAME,
          defaultBranch: 'main',
          installationId: INSTALLATION_ID,
          prMiningLimit: 100,
          reviewBranchMode: 'all' as const,
          reviewBranchPatterns: [],
          reviewTriggerMode: 'on_open_and_commit' as const,
          reviewDependencyPrs: false,
          createdAt: new Date(),
        };
      },
    },
    // Unused by the webhook route.
    users: {} as Repositories['users'],
    apiKeys: {} as Repositories['apiKeys'],
    decisions: {} as Repositories['decisions'],
  } as unknown as Repositories;
}

const prPayload = {
  action: 'opened',
  installation: { id: 555 },
  repository: { full_name: 'acme/widgets' },
  pull_request: {
    number: 42,
    head: { sha: 'headsha123' },
    base: { ref: 'main' },
  },
};

let app: FastifyInstance;
let calls: Array<{ queue: string; data: JobData; options?: EnqueueOptions }>;
let purges: Array<{ repoId: string; prNumber: number }>;

beforeEach(async () => {
  const spy = makeJobsSpy();
  calls = spy.calls;
  purges = spy.purges;
  app = await buildApp({
    config: testConfig,
    deps: { jobs: spy.jobs, repositories: makeRepositories() },
  });
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

describe('POST /webhooks/github', () => {
  it('enqueues a review-pr job for a valid pull_request webhook', async () => {
    const raw = JSON.stringify(prPayload);
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/github',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-hub-signature-256': signWebhookPayload(WEBHOOK_SECRET, raw),
      },
      payload: raw,
    });

    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ enqueued: 1, skipped: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0].queue).toBe('review-pr');
    expect(calls[0].data).toMatchObject({
      orgId: ORG_ID,
      repoId: REPO_ID,
      installationId: 555,
      fullName: 'acme/widgets',
      prNumber: 42,
      headSha: 'headsha123',
      baseRef: 'main',
    });
  });

  it('enqueues review-pr with patient retries and purges stale reviews of the same PR', async () => {
    const raw = JSON.stringify(prPayload);
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/github',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-hub-signature-256': signWebhookPayload(WEBHOOK_SECRET, raw),
      },
      payload: raw,
    });

    expect(res.statusCode).toBe(202);
    // Patient retry policy: the handler throws until indexing is READY, so the
    // job must survive well past pg-boss's 2-quick-retries default.
    expect(calls[0].options).toEqual({ retryLimit: 10, retryDelaySeconds: 60 });
    // A queued review of a superseded head SHA is purged before enqueueing.
    expect(purges).toEqual([{ repoId: REPO_ID, prNumber: 42 }]);
  });

  it('opens a Check Run immediately and passes it to the queued review', async () => {
    const spy = makeJobsSpy();
    const { githubApp, request } = makeGithubAppSpy();
    const instance = await buildApp({
      config: testConfig,
      deps: { jobs: spy.jobs, repositories: makeRepositories(), githubApp },
    });
    await instance.ready();

    const raw = JSON.stringify(prPayload);
    const res = await instance.inject({
      method: 'POST',
      url: '/webhooks/github',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-hub-signature-256': signWebhookPayload(WEBHOOK_SECRET, raw),
      },
      payload: raw,
    });

    expect(res.statusCode).toBe(202);
    expect(request).toHaveBeenCalledWith(
      'POST /repos/{owner}/{repo}/check-runs',
      expect.any(Object),
    );
    expect(spy.calls[0]?.data).toMatchObject({ checkRunId: 1 });
    await instance.close();
  });

  it('closes the checks of the queued reviews a new push replaced', async () => {
    const spy = makeJobsSpy([
      { installationId: INSTALLATION_ID, fullName: REPO_FULL_NAME, checkRunId: 77 },
      { installationId: INSTALLATION_ID, fullName: REPO_FULL_NAME, checkRunId: null },
    ]);
    const { githubApp, request } = makeGithubAppSpy();
    const instance = await buildApp({
      config: testConfig,
      deps: { jobs: spy.jobs, repositories: makeRepositories(), githubApp },
    });
    await instance.ready();
    const raw = JSON.stringify({ ...prPayload, action: 'synchronize' });
    await instance.inject({
      method: 'POST',
      url: '/webhooks/github',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-hub-signature-256': signWebhookPayload(WEBHOOK_SECRET, raw),
      },
      payload: raw,
    });
    expect(request).toHaveBeenCalledWith(
      'PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}',
      expect.objectContaining({
        check_run_id: 77,
        status: 'completed',
        conclusion: 'neutral',
      }),
    );
    // Only the one that had a check.
    const patches = request.mock.calls.filter(([route]) => String(route).startsWith('PATCH'));
    expect(patches).toHaveLength(1);
    await instance.close();
  });

  it('skips a Dependabot PR but posts a completed neutral check so a required check passes', async () => {
    const spy = makeJobsSpy();
    const { githubApp, request } = makeGithubAppSpy();
    const instance = await buildApp({
      config: testConfig,
      deps: { jobs: spy.jobs, repositories: makeRepositories(), githubApp },
    });
    await instance.ready();

    const raw = JSON.stringify({
      ...prPayload,
      pull_request: { ...prPayload.pull_request, user: { login: 'dependabot[bot]' } },
    });
    const res = await instance.inject({
      method: 'POST',
      url: '/webhooks/github',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-hub-signature-256': signWebhookPayload(WEBHOOK_SECRET, raw),
      },
      payload: raw,
    });

    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ enqueued: 0 });
    expect(spy.calls).toEqual([]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      'POST /repos/{owner}/{repo}/check-runs',
      expect.objectContaining({
        head_sha: 'headsha123',
        status: 'completed',
        conclusion: 'neutral',
      }),
    );
    await instance.close();
  });

  it('dedups a redelivered event by X-GitHub-Delivery (200, no re-enqueue)', async () => {
    const raw = JSON.stringify(prPayload);
    const headers = {
      'content-type': 'application/json',
      'x-github-event': 'pull_request',
      'x-github-delivery': 'delivery-abc-123',
      'x-hub-signature-256': signWebhookPayload(WEBHOOK_SECRET, raw),
    };

    const first = await app.inject({
      method: 'POST',
      url: '/webhooks/github',
      headers,
      payload: raw,
    });
    expect(first.statusCode).toBe(202);
    expect(calls).toHaveLength(1);

    // Same delivery id → recognized as a duplicate, acked without re-enqueuing.
    const second = await app.inject({
      method: 'POST',
      url: '/webhooks/github',
      headers,
      payload: raw,
    });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({ duplicate: true, enqueued: 0 });
    expect(calls).toHaveLength(1);
  });

  it('rejects an invalid signature with 401 and enqueues nothing', async () => {
    const raw = JSON.stringify(prPayload);
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/github',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-hub-signature-256': 'sha256=deadbeef',
      },
      payload: raw,
    });

    expect(res.statusCode).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it('returns 204 for an understood-but-ignored event', async () => {
    const raw = JSON.stringify({ zen: 'Keep it simple.' });
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/github',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'ping',
        'x-hub-signature-256': signWebhookPayload(WEBHOOK_SECRET, raw),
      },
      payload: raw,
    });

    expect(res.statusCode).toBe(204);
    expect(calls).toHaveLength(0);
  });

  it('skips (202, enqueued 0) when the repo does not resolve to a tenant', async () => {
    const raw = JSON.stringify({
      ...prPayload,
      repository: { full_name: 'stranger/repo' },
    });
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/github',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-hub-signature-256': signWebhookPayload(WEBHOOK_SECRET, raw),
      },
      payload: raw,
    });

    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ enqueued: 0, skipped: 1 });
    expect(calls).toHaveLength(0);
  });

  it('resolves the tenant from the installation id even when no org matches the repo owner login', async () => {
    // Regression: signing in with a personal account, then indexing a repo under
    // a *different* GitHub org. No org is keyed to the `acme` owner login (the
    // org fake returns null for every login), yet the review must still enqueue —
    // the tenant comes from the installation id recorded on the repo.
    const raw = JSON.stringify(prPayload);
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks/github',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-hub-signature-256': signWebhookPayload(WEBHOOK_SECRET, raw),
      },
      payload: raw,
    });

    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ enqueued: 1, skipped: 0 });
    expect(calls[0]?.data).toMatchObject({ orgId: ORG_ID, repoId: REPO_ID });
  });
});

// ---------------------------------------------------------------------------
// Finding feedback commands (pull_request_review_comment replies)
// ---------------------------------------------------------------------------

const FINDING_ID = '33333333-3333-3333-3333-333333333333';
const PARENT_COMMENT_ID = '7777';

function makeStoredFinding(over: Partial<StoredFinding> = {}): StoredFinding {
  return {
    id: FINDING_ID,
    orgId: ORG_ID,
    repoId: REPO_ID,
    prNumber: 42,
    commitSha: 'a'.repeat(40),
    category: 'DRIFT',
    severity: 'HIGH',
    confidence: 0.9,
    title: 'violates layering',
    body: 'details',
    location: { path: 'a.ts', line: 3 },
    decisionId: '44444444-4444-4444-4444-444444444444',
    impactedSymbolUids: [],
    evidence: [{ path: 'a.ts', startLine: 3, quote: 'import { db } from "@repo/db";' }],
    githubCommentId: PARENT_COMMENT_ID,
    state: 'POSTED',
    feedback: null,
    author: null,
    prTitle: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  };
}

/** Repositories with a findings fake that records feedback/state calls. */
function makeFindingRepositories(finding: StoredFinding | null) {
  const feedbackCalls: Array<{ id: string; signal: FindingFeedbackSignal; actor: string }> = [];
  const stateCalls: Array<{ id: string; state: FindingState }> = [];
  const repositories = {
    repos: {
      async findByInstallation(installationId: number, fullName: string) {
        if (installationId !== INSTALLATION_ID || fullName !== REPO_FULL_NAME) return null;
        return {
          id: REPO_ID,
          orgId: ORG_ID,
          githubRepoId: 100,
          fullName: REPO_FULL_NAME,
          defaultBranch: 'main',
          installationId: INSTALLATION_ID,
          prMiningLimit: 100,
          reviewBranchMode: 'all' as const,
          reviewBranchPatterns: [],
          reviewTriggerMode: 'on_open_and_commit' as const,
          reviewDependencyPrs: false,
          createdAt: new Date(),
        };
      },
    },
    findings: {
      async findByGithubCommentId(orgId: string, commentId: string) {
        if (!finding || orgId !== ORG_ID || commentId !== finding.githubCommentId) return null;
        return finding;
      },
      async recordFeedback(
        orgId: string,
        id: string,
        signal: FindingFeedbackSignal,
        actor: string,
      ) {
        feedbackCalls.push({ id, signal, actor });
        return makeStoredFinding({ id });
      },
      async setState(orgId: string, id: string, state: FindingState) {
        stateCalls.push({ id, state });
      },
    },
  } as unknown as Repositories;
  return { repositories, feedbackCalls, stateCalls };
}

/** A GitHubApp whose installation Octokit records reaction requests. */
function makeGithubAppSpy() {
  const request = vi.fn().mockResolvedValue({ status: 200, data: { id: 1 } });
  const githubApp = {
    async getInstallationOctokit() {
      return { request };
    },
  } as unknown as GitHubApp;
  return { githubApp, request };
}

function reviewCommentPayload(over: Record<string, unknown> = {}, commentOver: object = {}) {
  return {
    action: 'created',
    installation: { id: 555 },
    repository: { full_name: 'acme/widgets' },
    comment: {
      id: 9001,
      in_reply_to_id: Number(PARENT_COMMENT_ID),
      body: '/tently accept',
      user: { login: 'reviewer-jane' },
      ...commentOver,
    },
    ...over,
  };
}

async function postReviewComment(instance: FastifyInstance, payload: unknown) {
  const raw = JSON.stringify(payload);
  return instance.inject({
    method: 'POST',
    url: '/webhooks/github',
    headers: {
      'content-type': 'application/json',
      'x-github-event': 'pull_request_review_comment',
      'x-hub-signature-256': signWebhookPayload(WEBHOOK_SECRET, raw),
    },
    payload: raw,
  });
}

describe('POST /webhooks/github (finding commands)', () => {
  it('applies /tently accept → RESOLVED + THUMBS_UP and reacts on the comment', async () => {
    const { repositories, feedbackCalls, stateCalls } = makeFindingRepositories(
      makeStoredFinding(),
    );
    const { githubApp, request } = makeGithubAppSpy();
    const instance = await buildApp({
      config: testConfig,
      deps: { jobs: makeJobsSpy().jobs, repositories, githubApp },
    });
    await instance.ready();

    const res = await postReviewComment(instance, reviewCommentPayload());

    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ enqueued: 0, skipped: 0 });
    expect(feedbackCalls).toEqual([
      { id: FINDING_ID, signal: 'THUMBS_UP', actor: 'reviewer-jane' },
    ]);
    expect(stateCalls).toEqual([{ id: FINDING_ID, state: 'RESOLVED' }]);
    // Acked with a 👍 reaction on the reply comment.
    expect(request).toHaveBeenCalledWith(
      'POST /repos/{owner}/{repo}/pulls/comments/{comment_id}/reactions',
      { owner: 'acme', repo: 'widgets', comment_id: 9001, content: '+1' },
    );
    await instance.close();
  });

  it('applies /tently flag → THUMBS_DOWN and leaves the finding POSTED (no state move)', async () => {
    const { repositories, feedbackCalls, stateCalls } = makeFindingRepositories(
      makeStoredFinding(),
    );
    const { githubApp } = makeGithubAppSpy();
    const instance = await buildApp({
      config: testConfig,
      deps: { jobs: makeJobsSpy().jobs, repositories, githubApp },
    });
    await instance.ready();

    const res = await postReviewComment(
      instance,
      reviewCommentPayload({}, { body: '/tently flag' }),
    );

    expect(res.statusCode).toBe(202);
    expect(feedbackCalls[0]).toMatchObject({ signal: 'THUMBS_DOWN' });
    expect(stateCalls).toHaveLength(0);
    await instance.close();
  });

  it('acks with 204 for a non-command reply (no feedback recorded)', async () => {
    const { repositories, feedbackCalls } = makeFindingRepositories(makeStoredFinding());
    const { githubApp } = makeGithubAppSpy();
    const instance = await buildApp({
      config: testConfig,
      deps: { jobs: makeJobsSpy().jobs, repositories, githubApp },
    });
    await instance.ready();

    const res = await postReviewComment(
      instance,
      reviewCommentPayload({}, { body: 'thanks, will fix' }),
    );

    expect(res.statusCode).toBe(204);
    expect(feedbackCalls).toHaveLength(0);
    await instance.close();
  });

  it('acks with 204 when no finding matches the parent comment', async () => {
    const { repositories, feedbackCalls } = makeFindingRepositories(null);
    const { githubApp } = makeGithubAppSpy();
    const instance = await buildApp({
      config: testConfig,
      deps: { jobs: makeJobsSpy().jobs, repositories, githubApp },
    });
    await instance.ready();

    const res = await postReviewComment(instance, reviewCommentPayload());

    expect(res.statusCode).toBe(204);
    expect(feedbackCalls).toHaveLength(0);
    await instance.close();
  });
});

/**
 * A GitHubApp spy that answers the manual-trigger reads by route: the collaborator
 * permission (configurable) and the PR head/base, plus a catch-all for reactions
 * and Check Run writes. Records every request for assertions.
 */
function makeManualTriggerGithubApp(permission = 'write', opts: { prLookupFails?: boolean } = {}) {
  const request = vi.fn(async (route: string) => {
    if (route === 'GET /repos/{owner}/{repo}/collaborators/{username}/permission') {
      return { status: 200, data: { permission } };
    }
    if (route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}') {
      if (opts.prLookupFails) throw new Error('boom');
      return { status: 200, data: { head: { sha: 'manualsha42' }, base: { ref: 'main' } } };
    }
    return { status: 200, data: { id: 1 } };
  });
  const githubApp = {
    async getInstallationOctokit() {
      return { request };
    },
  } as unknown as GitHubApp;
  return { githubApp, request };
}

function issueCommentPayload(over: Record<string, unknown> = {}, commentOver: object = {}) {
  return {
    action: 'created',
    installation: { id: 555 },
    repository: { full_name: 'acme/widgets' },
    issue: { number: 42, pull_request: { url: 'https://api.github.com/…/pulls/42' } },
    comment: {
      id: 9100,
      body: '@tently review please',
      user: { login: 'dev-sam' },
      ...commentOver,
    },
    ...over,
  };
}

async function postIssueComment(instance: FastifyInstance, payload: unknown) {
  const raw = JSON.stringify(payload);
  return instance.inject({
    method: 'POST',
    url: '/webhooks/github',
    headers: {
      'content-type': 'application/json',
      'x-github-event': 'issue_comment',
      'x-hub-signature-256': signWebhookPayload(WEBHOOK_SECRET, raw),
    },
    payload: raw,
  });
}

describe('POST /webhooks/github (@tently mention)', () => {
  it('enqueues a mention job for a write-access commenter and acks with 👀', async () => {
    const spy = makeJobsSpy();
    const { githubApp, request } = makeManualTriggerGithubApp('write');
    const instance = await buildApp({
      config: testConfig,
      deps: { jobs: spy.jobs, repositories: makeRepositories(), githubApp },
    });
    await instance.ready();

    const res = await postIssueComment(instance, issueCommentPayload());

    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ enqueued: 1, skipped: 0 });
    expect(spy.calls).toHaveLength(1);
    expect(spy.calls[0]!.queue).toBe('mention');
    expect(spy.calls[0]!.data).toMatchObject({
      orgId: ORG_ID,
      repoId: REPO_ID,
      prNumber: 42,
      headSha: 'manualsha42',
      baseRef: 'main',
      commentId: '9100',
      commenterLogin: 'dev-sam',
      instruction: 'review please',
    });
    // Acked receipt with 👀 on the issue comment.
    expect(request).toHaveBeenCalledWith(
      'POST /repos/{owner}/{repo}/issues/comments/{comment_id}/reactions',
      { owner: 'acme', repo: 'widgets', comment_id: 9100, content: 'eyes' },
    );
    await instance.close();
  });

  it('threads the mention’s addressed text onto the job instruction', async () => {
    const spy = makeJobsSpy();
    const { githubApp } = makeManualTriggerGithubApp('write');
    const instance = await buildApp({
      config: testConfig,
      deps: { jobs: spy.jobs, repositories: makeRepositories(), githubApp },
    });
    await instance.ready();

    const res = await postIssueComment(
      instance,
      issueCommentPayload({}, { body: '@tently why did you flag the auth change?' }),
    );

    expect(res.statusCode).toBe(202);
    expect(spy.calls[0]!.data).toMatchObject({
      instruction: 'why did you flag the auth change?',
    });
    await instance.close();
  });

  it('denies a commenter without write access: no job, 👎 reaction, 204', async () => {
    const spy = makeJobsSpy();
    const { githubApp, request } = makeManualTriggerGithubApp('read');
    const instance = await buildApp({
      config: testConfig,
      deps: { jobs: spy.jobs, repositories: makeRepositories(), githubApp },
    });
    await instance.ready();

    const res = await postIssueComment(instance, issueCommentPayload());

    expect(res.statusCode).toBe(204);
    expect(spy.calls).toHaveLength(0);
    expect(request).toHaveBeenCalledWith(
      'POST /repos/{owner}/{repo}/issues/comments/{comment_id}/reactions',
      { owner: 'acme', repo: 'widgets', comment_id: 9100, content: '-1' },
    );
    await instance.close();
  });

  it('explains itself on the PR when the repo is not registered (renamed/transferred)', async () => {
    const spy = makeJobsSpy();
    const { githubApp, request } = makeManualTriggerGithubApp('admin');
    const instance = await buildApp({
      config: testConfig,
      deps: { jobs: spy.jobs, repositories: makeRepositories(), githubApp },
    });
    await instance.ready();

    // Same installation, new owner/name — the drift a rename or transfer leaves
    // behind, which used to make every trigger silently no-op.
    const res = await postIssueComment(
      instance,
      issueCommentPayload({ repository: { full_name: 'acme-corp/widgets' } }),
    );

    expect(res.statusCode).toBe(204);
    expect(spy.calls).toHaveLength(0);
    expect(request).toHaveBeenCalledWith(
      'POST /repos/{owner}/{repo}/issues/comments/{comment_id}/reactions',
      { owner: 'acme-corp', repo: 'widgets', comment_id: 9100, content: '-1' },
    );
    const comment = request.mock.calls.find(
      ([route]) => route === 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments',
    );
    expect(comment).toBeDefined();
    const args = comment![1] as { owner: string; repo: string; issue_number: number; body: string };
    expect(args).toMatchObject({ owner: 'acme-corp', repo: 'widgets', issue_number: 42 });
    expect(args.body).toContain('renamed or transferred');
    await instance.close();
  });

  it('explains itself on the PR when the PR head cannot be read', async () => {
    const spy = makeJobsSpy();
    const { githubApp, request } = makeManualTriggerGithubApp('write', { prLookupFails: true });
    const instance = await buildApp({
      config: testConfig,
      deps: { jobs: spy.jobs, repositories: makeRepositories(), githubApp },
    });
    await instance.ready();

    const res = await postIssueComment(instance, issueCommentPayload());

    expect(res.statusCode).toBe(204);
    expect(spy.calls).toHaveLength(0);
    const comment = request.mock.calls.find(
      ([route]) => route === 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments',
    );
    expect(comment).toBeDefined();
    expect((comment![1] as { body: string }).body).toContain("couldn't read this pull request");
    await instance.close();
  });

  it('stays silent (no comment) when an unauthorized commenter mentions the bot', async () => {
    const spy = makeJobsSpy();
    const { githubApp, request } = makeManualTriggerGithubApp('read');
    const instance = await buildApp({
      config: testConfig,
      deps: { jobs: spy.jobs, repositories: makeRepositories(), githubApp },
    });
    await instance.ready();

    const res = await postIssueComment(instance, issueCommentPayload());

    expect(res.statusCode).toBe(204);
    expect(spy.calls).toHaveLength(0);
    // 👎 only — an outsider must not be able to make the bot post a comment.
    expect(
      request.mock.calls.some(
        ([route]) => route === 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments',
      ),
    ).toBe(false);
    await instance.close();
  });

  it('acks 204 and enqueues nothing for a non-mention PR comment', async () => {
    const spy = makeJobsSpy();
    const { githubApp } = makeManualTriggerGithubApp('admin');
    const instance = await buildApp({
      config: testConfig,
      deps: { jobs: spy.jobs, repositories: makeRepositories(), githubApp },
    });
    await instance.ready();

    const res = await postIssueComment(instance, issueCommentPayload({}, { body: 'looks good!' }));

    expect(res.statusCode).toBe(204);
    expect(spy.calls).toHaveLength(0);
    await instance.close();
  });
});

describe('POST /webhooks/github (unconfigured)', () => {
  it('returns 503 when GITHUB_WEBHOOK_SECRET is unset', async () => {
    const cfg = loadConfig({
      NODE_ENV: 'test',
      SESSION_SECRET: 'test-session-secret-at-least-32-chars-long',
    });
    const spy = makeJobsSpy();
    const unconfigured = await buildApp({
      config: cfg,
      deps: { jobs: spy.jobs, repositories: makeRepositories() },
    });
    await unconfigured.ready();
    const res = await unconfigured.inject({
      method: 'POST',
      url: '/webhooks/github',
      headers: { 'content-type': 'application/json', 'x-github-event': 'pull_request' },
      payload: '{}',
    });
    expect(res.statusCode).toBe(503);
    await unconfigured.close();
  });
});

describe('POST /webhooks/github — installation events', () => {
  type State = { status: string; lastIndexedSha: string | null; error: string | null };

  /** Two known repos under installation 555 (account `acme`); repo 300 is another account's. */
  function setup(states: Record<string, State> = {}) {
    const repos = [
      {
        id: 'r-indexed',
        orgId: ORG_ID,
        githubRepoId: 100,
        fullName: 'acme/widgets',
        defaultBranch: 'main',
        installationId: INSTALLATION_ID,
      },
      {
        id: 'r-lazy',
        orgId: ORG_ID,
        githubRepoId: 200,
        fullName: 'acme/gadgets',
        defaultBranch: 'main',
        installationId: INSTALLATION_ID,
      },
      {
        id: 'r-other',
        orgId: ORG_ID,
        githubRepoId: 300,
        fullName: 'alice/tool',
        defaultBranch: 'main',
        installationId: 777,
      },
    ];
    const upserts: Array<Record<string, unknown>> = [];
    const resets: string[] = [];
    const purged: string[] = [];
    const store = new Map(Object.entries(states));
    const repositories = {
      repos: {
        async findByGithubRepoId(id: number) {
          return repos.find((r) => r.githubRepoId === id) ?? null;
        },
        async upsertByGithubRepoId(input: Record<string, unknown>) {
          upserts.push(input);
          return input;
        },
      },
      indexState: {
        async get(_orgId: string, repoId: string) {
          const st = store.get(repoId);
          return st ? { orgId: ORG_ID, repoId, ...st } : null;
        },
        async ensure(_orgId: string, repoId: string) {
          if (!store.has(repoId))
            store.set(repoId, { status: 'PENDING', lastIndexedSha: null, error: null });
          return store.get(repoId);
        },
        async update(_orgId: string, repoId: string, patch: Partial<State>) {
          const next = { ...(store.get(repoId) as State), ...patch };
          store.set(repoId, next);
          return next;
        },
        async reset(_orgId: string, repoId: string) {
          resets.push(repoId);
          store.delete(repoId);
        },
      },
    } as unknown as Repositories;
    const calls: unknown[] = [];
    const jobs: JobQueue = {
      async enqueue(...args) {
        calls.push(args);
        return 'job';
      },
      async purgeForRepo(repoId) {
        purged.push(repoId);
        return 0;
      },
      async purgeForPr() {
        return [];
      },
    };
    return { repositories, jobs, calls, upserts, resets, purged, store };
  }

  async function send(
    deps: { repositories: Repositories; jobs: JobQueue },
    payload: Record<string, unknown>,
    event = 'installation_repositories',
  ) {
    const local = await buildApp({ config: testConfig, deps });
    await local.ready();
    const raw = JSON.stringify(payload);
    const res = await local.inject({
      method: 'POST',
      url: '/webhooks/github',
      headers: {
        'content-type': 'application/json',
        'x-github-event': event,
        'x-hub-signature-256': signWebhookPayload(WEBHOOK_SECRET, raw),
      },
      payload: raw,
    });
    await local.close();
    return res;
  }

  it('re-granting known repos starts no index and restores disconnected ones', async () => {
    const f = setup({
      'r-indexed': { status: 'DISCONNECTED', lastIndexedSha: 'abc', error: 'gone' },
      'r-lazy': { status: 'DISCONNECTED', lastIndexedSha: null, error: 'gone' },
    });
    const res = await send(f, {
      action: 'added',
      installation: { id: INSTALLATION_ID, account: { login: 'acme' } },
      repositories_added: [
        { id: 100, full_name: 'acme/widgets' },
        { id: 200, full_name: 'acme/gadgets' },
        { id: 999, full_name: 'acme/never-registered' },
      ],
      repositories_removed: [],
    });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ enqueued: 0, skipped: 1 });
    expect(f.calls).toHaveLength(0);
    // Had an index → back to READY; never indexed → "not indexed" (row gone).
    expect(f.store.get('r-indexed')).toMatchObject({ status: 'READY', error: null });
    expect(f.resets).toEqual(['r-lazy']);
    expect(f.upserts).toHaveLength(0);
  });

  it('removing repos drops their queued work and marks them disconnected; they keep their slots', async () => {
    const f = setup({ 'r-indexed': { status: 'READY', lastIndexedSha: 'abc', error: null } });
    const res = await send(f, {
      action: 'removed',
      installation: { id: INSTALLATION_ID, account: { login: 'acme' } },
      repositories_added: [],
      // 300 is registered under another installation: a stale event must not touch it.
      repositories_removed: [
        { id: 100, full_name: 'acme/widgets' },
        { id: 200, full_name: 'acme/gadgets' },
        { id: 300, full_name: 'alice/tool' },
      ],
    });
    expect(res.statusCode).toBe(202);
    expect(f.purged).toEqual(['r-indexed', 'r-lazy']);
    expect(f.store.get('r-indexed')).toMatchObject({
      status: 'DISCONNECTED',
      lastIndexedSha: 'abc',
    });
    expect(f.store.get('r-lazy')).toMatchObject({ status: 'DISCONNECTED' });
    expect(f.store.has('r-other')).toBe(false);
    expect(f.calls).toHaveLength(0);
  });

  it('uninstalling the App disconnects the repos it covered', async () => {
    const f = setup();
    const res = await send(
      f,
      {
        action: 'deleted',
        installation: { id: INSTALLATION_ID, account: { login: 'acme' } },
        repositories: [{ id: 100, full_name: 'acme/widgets' }],
      },
      'installation',
    );
    expect(res.statusCode).toBe(202);
    expect(f.purged).toEqual(['r-indexed']);
    expect(f.store.get('r-indexed')).toMatchObject({ status: 'DISCONNECTED' });
  });

  it('a reinstall under the same account re-points the repo; another account leaves it alone', async () => {
    const f = setup();
    await send(f, {
      action: 'added',
      installation: { id: 9001, account: { login: 'ACME' } },
      repositories_added: [{ id: 100, full_name: 'acme/widgets-renamed' }],
      repositories_removed: [],
    });
    expect(f.upserts).toEqual([
      expect.objectContaining({
        githubRepoId: 100,
        fullName: 'acme/widgets-renamed',
        installationId: 9001,
      }),
    ]);

    // alice/tool transferred to bob: bob's installation must not take it over.
    const g = setup();
    await send(g, {
      action: 'added',
      installation: { id: 4242, account: { login: 'bob' } },
      repositories_added: [{ id: 300, full_name: 'bob/tool' }],
      repositories_removed: [],
    });
    expect(g.upserts).toHaveLength(0);
  });
});

describe('POST /webhooks/github — repos granted after install', () => {
  const DEFAULTS = {
    newRepoEnabled: false,
    reviewTriggerMode: 'on_open',
    reviewCheckMode: 'blocking',
    reviewBranchMode: 'default_only',
    reviewBranchPatterns: [] as string[],
    reviewDependencyPrs: false,
    prMiningLimit: 60,
  };

  const idFor = (githubRepoId: number) =>
    `00000000-0000-4000-8000-${String(githubRepoId).padStart(12, '0')}`;

  /** One known repo under installation 555; GitHub lists it plus two new ones. */
  function setup(opts: { newRepoEnabled?: boolean; orgFound?: boolean } = {}) {
    const repos: Array<Record<string, unknown>> = [
      {
        id: 'r-known',
        orgId: ORG_ID,
        githubRepoId: 100,
        fullName: 'acme/widgets',
        defaultBranch: 'main',
        installationId: INSTALLATION_ID,
        enabled: true,
      },
    ];
    const turnedOn: string[] = [];
    const defaults = { ...DEFAULTS, newRepoEnabled: opts.newRepoEnabled ?? false };
    const repositories = {
      repos: {
        async findByGithubRepoId(id: number) {
          return repos.find((r) => r.githubRepoId === id) ?? null;
        },
        async orgForInstallation(id: number) {
          return opts.orgFound === false || id !== INSTALLATION_ID ? null : ORG_ID;
        },
        async upsertByGithubRepoId(input: Record<string, unknown>) {
          const repo = { id: idFor(input.githubRepoId as number), ...input };
          repos.push(repo);
          return repo;
        },
        async setEnabled(_orgId: string, ids: string[]) {
          turnedOn.push(...ids);
          return ids.length;
        },
      },
      repoDefaults: {
        async get() {
          return { defaults, saved: true };
        },
      },
      indexState: {
        async get() {
          return null;
        },
        async listByOrg() {
          return [];
        },
        async ensure() {},
      },
    } as unknown as Repositories;
    const calls: Array<{ queue: string; data: unknown; options: unknown }> = [];
    const jobs: JobQueue = {
      async enqueue(queue, data, options) {
        calls.push({ queue, data, options });
        return 'job';
      },
      async purgeForRepo() {
        return 0;
      },
      async purgeForPr() {
        return [];
      },
    };
    const listed: Array<{ githubRepoId: number; fullName: string; defaultBranch: string }> = [
      { githubRepoId: 100, fullName: 'acme/widgets', defaultBranch: 'main' },
      { githubRepoId: 101, fullName: 'acme/new-one', defaultBranch: 'trunk' },
      { githubRepoId: 102, fullName: 'acme/new-two', defaultBranch: 'main' },
    ];
    const githubApp = {
      async listInstallationRepos() {
        return listed;
      },
    } as unknown as GitHubApp;
    return { repositories, jobs, githubApp, repos, turnedOn, calls };
  }

  async function grant(f: ReturnType<typeof setup>, ids: number[]) {
    const local = await buildApp({
      config: testConfig,
      deps: { repositories: f.repositories, jobs: f.jobs, githubApp: f.githubApp },
    });
    await local.ready();
    const raw = JSON.stringify({
      action: 'added',
      installation: { id: INSTALLATION_ID, account: { login: 'acme' } },
      repositories_added: ids.map((id) => ({ id, full_name: `acme/r${id}` })),
      repositories_removed: [],
    });
    const res = await local.inject({
      method: 'POST',
      url: '/webhooks/github',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'installation_repositories',
        'x-hub-signature-256': signWebhookPayload(WEBHOOK_SECRET, raw),
      },
      payload: raw,
    });
    await local.close();
    return res;
  }

  it('registers new repos off, with the workspace defaults, and starts nothing', async () => {
    const f = setup();
    const res = await grant(f, [101, 102]);
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ enqueued: 0, skipped: 0 });
    const added = f.repos.filter((r) => r.githubRepoId !== 100);
    expect(added).toHaveLength(2);
    expect(added[0]).toMatchObject({
      orgId: ORG_ID,
      fullName: 'acme/new-one',
      defaultBranch: 'trunk',
      installationId: INSTALLATION_ID,
      enabled: false,
      reviewTriggerMode: 'on_open',
      reviewCheckMode: 'blocking',
      prMiningLimit: 60,
    });
    expect(f.turnedOn).toHaveLength(0);
    expect(f.calls).toHaveLength(0);
  });

  it("turns them on when the workspace's new repos start on, with a spaced index", async () => {
    const f = setup({ newRepoEnabled: true });
    const res = await grant(f, [101, 102]);
    expect(res.statusCode).toBe(202);
    expect(f.turnedOn).toEqual([idFor(101), idFor(102)]);
    expect(f.calls.map((c) => c.queue)).toEqual(['index-repo', 'index-repo']);
    expect(
      f.calls.map((c) => (c.options as { startAfterSeconds?: number }).startAfterSeconds),
    ).toEqual([0, 240]);
  });

  it('leaves them unregistered when no single workspace holds the installation', async () => {
    const f = setup({ orgFound: false });
    const res = await grant(f, [101]);
    expect(res.json()).toEqual({ enqueued: 0, skipped: 1 });
    expect(f.repos).toHaveLength(1);
  });

  it('skips a granted repo GitHub no longer lists', async () => {
    const f = setup();
    const res = await grant(f, [101, 999]);
    expect(res.json()).toEqual({ enqueued: 0, skipped: 1 });
    expect(f.repos.map((r) => r.githubRepoId)).toEqual([100, 101]);
  });
});
