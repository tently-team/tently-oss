import { readFileSync } from 'node:fs';
import { JOB_NAMES, extractDecisionsJobSchema, reviewPrJobSchema } from '@repo/core';
import { describe, expect, it } from 'vitest';
import {
  type ParsedMentionEvent,
  type ParsedPullRequestEvent,
  type RepoScope,
  type RepoScopeResolver,
  parseFindingCommand,
  parseMention,
  parseWebhookEvent,
  signWebhookPayload,
  skipsDependencyPr,
  verifyWebhookSignature,
  webhookEventToJob,
  webhookEventToJobs,
} from './webhooks.js';

/** An `issue_comment` payload builder (the `@tently …` mention shape). */
function issueCommentPayload(over: Record<string, unknown> = {}): unknown {
  const { comment, issue, ...rest } = over as {
    comment?: object;
    issue?: object;
  };
  return {
    action: 'created',
    installation: { id: 555001 },
    repository: { full_name: 'acme/widgets' },
    issue: { number: 42, pull_request: { url: 'https://api.github.com/…/pulls/42' }, ...issue },
    comment: {
      id: 9100,
      body: '@tently review please',
      user: { login: 'dev-sam', type: 'User' },
      ...comment,
    },
    ...rest,
  };
}

/** A `pull_request_review_comment` payload builder (the reply-to-a-finding shape). */
function reviewCommentPayload(over: Record<string, unknown> = {}): unknown {
  return {
    action: 'created',
    installation: { id: 555001 },
    repository: { full_name: 'acme/widgets' },
    comment: {
      id: 9001,
      in_reply_to_id: 7777,
      body: '/tently accept',
      user: { login: 'reviewer-jane' },
      ...(over.comment as object),
    },
    ...over,
  };
}

function loadFixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), 'utf8'));
}

const prOpened = loadFixture('pull_request.opened.json');
const prMerged = loadFixture('pull_request.closed.merged.json');
const installationCreated = loadFixture('installation.created.json');

// A stub resolver: the DB lookup the API would do, made pure for tests.
const ORG_ID = '11111111-1111-4111-8111-111111111111';
const scopeFor = (
  fullName: string,
  reviewConfig: RepoScope['reviewConfig'] = { mode: 'all', patterns: [] },
  triggerMode: RepoScope['triggerMode'] = 'on_open_and_commit',
  reviewDependencyPrs = false,
): RepoScope => ({
  orgId: ORG_ID,
  repoId:
    fullName === 'acme/widgets'
      ? '22222222-2222-4222-8222-222222222222'
      : '33333333-3333-4333-8333-333333333333',
  defaultBranch: 'main',
  reviewConfig,
  triggerMode,
  reviewDependencyPrs,
});
const resolveAll: RepoScopeResolver = (_installationId, fullName) => scopeFor(fullName);
const resolveNone: RepoScopeResolver = () => undefined;

describe('verifyWebhookSignature', () => {
  const secret = 'top-secret';
  const body = JSON.stringify({ hello: 'world' });

  it('accepts a signature computed with the same secret', () => {
    const sig = signWebhookPayload(secret, body);
    expect(verifyWebhookSignature(secret, body, sig)).toBe(true);
  });

  it('rejects a wrong secret', () => {
    const sig = signWebhookPayload('other-secret', body);
    expect(verifyWebhookSignature(secret, body, sig)).toBe(false);
  });

  it('rejects a tampered body', () => {
    const sig = signWebhookPayload(secret, body);
    expect(verifyWebhookSignature(secret, `${body} `, sig)).toBe(false);
  });

  it('rejects a missing signature without throwing', () => {
    expect(verifyWebhookSignature(secret, body, undefined)).toBe(false);
    expect(verifyWebhookSignature(secret, body, '')).toBe(false);
  });
});

describe('parseWebhookEvent', () => {
  it('narrows an opened pull_request', () => {
    const event = parseWebhookEvent('pull_request', prOpened);
    expect(event).toEqual({
      kind: 'pull_request',
      action: 'opened',
      installationId: 555001,
      fullName: 'acme/widgets',
      prNumber: 42,
      headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      baseRef: 'main',
      headRef: 'feature/add-widget',
      authorLogin: null,
      headInRepo: false,
      merged: false,
      mergeCommitSha: null,
    });
  });

  it('carries the PR author login', () => {
    const pr = (prOpened as { pull_request: object }).pull_request;
    const event = parseWebhookEvent('pull_request', {
      ...(prOpened as object),
      pull_request: { ...pr, user: { login: 'dependabot[bot]', type: 'Bot' } },
    });
    expect(event).toMatchObject({ authorLogin: 'dependabot[bot]' });
  });

  it('narrows a merged closed pull_request', () => {
    const event = parseWebhookEvent('pull_request', prMerged);
    expect(event).toMatchObject({
      kind: 'pull_request',
      action: 'closed',
      merged: true,
      mergeCommitSha: 'cccccccccccccccccccccccccccccccccccccccc',
    });
  });

  it('narrows an installation created event to added repos', () => {
    const event = parseWebhookEvent('installation', installationCreated);
    expect(event).toMatchObject({
      kind: 'installation',
      action: 'created',
      installationId: 555001,
      reposRemoved: [],
    });
    expect(event?.kind === 'installation' && event.reposAdded).toEqual([
      { githubId: 987654, fullName: 'acme/widgets' },
      { githubId: 987655, fullName: 'acme/gadgets' },
    ]);
  });

  it("carries the installation's account login, or null when the payload has none", () => {
    const withAccount = parseWebhookEvent('installation_repositories', {
      action: 'removed',
      installation: { id: 1, account: { login: 'octo-org' } },
      repositories_added: [],
      repositories_removed: [{ id: 2, full_name: 'octo-org/x' }],
    });
    expect(withAccount).toMatchObject({
      accountLogin: 'octo-org',
      reposRemoved: [{ githubId: 2 }],
    });
    const without = parseWebhookEvent('installation_repositories', {
      action: 'added',
      installation: { id: 1 },
      repositories_added: [],
      repositories_removed: [],
    });
    expect(without).toMatchObject({ accountLogin: null });
  });

  it('ignores unhandled pull_request actions', () => {
    expect(
      parseWebhookEvent('pull_request', { ...(prOpened as object), action: 'labeled' }),
    ).toBeNull();
  });

  it('ignores unknown event types', () => {
    expect(parseWebhookEvent('push', prOpened)).toBeNull();
  });

  it('returns null on a malformed payload', () => {
    expect(parseWebhookEvent('pull_request', { action: 'opened' })).toBeNull();
  });

  it('narrows a pull_request_review_comment reply to a finding_command event', () => {
    const event = parseWebhookEvent('pull_request_review_comment', reviewCommentPayload());
    expect(event).toEqual({
      kind: 'finding_command',
      installationId: 555001,
      fullName: 'acme/widgets',
      commentId: '9001',
      inReplyToId: '7777',
      body: '/tently accept',
      commenterLogin: 'reviewer-jane',
    });
  });

  it('ignores a review comment that is not a reply (no in_reply_to_id)', () => {
    const payload = reviewCommentPayload({ comment: { in_reply_to_id: undefined } });
    expect(parseWebhookEvent('pull_request_review_comment', payload)).toBeNull();
  });

  it('ignores non-created review comment actions', () => {
    const payload = reviewCommentPayload({ action: 'edited' });
    expect(parseWebhookEvent('pull_request_review_comment', payload)).toBeNull();
  });
});

describe('parseFindingCommand', () => {
  it('recognizes each command, case-insensitively and whitespace-tolerant', () => {
    expect(parseFindingCommand('/tently accept')).toBe('accept');
    expect(parseFindingCommand('@tently accept')).toBe('accept');
    expect(parseFindingCommand('@Tently Dismiss')).toBe('dismiss');
    expect(parseFindingCommand('  /tently Override  ')).toBe('override');
    expect(parseFindingCommand('/tently DISMISS')).toBe('dismiss');
    expect(parseFindingCommand('/tently flag\nplease look')).toBe('flag');
  });

  it('ignores unknown verbs and non-commands', () => {
    expect(parseFindingCommand('/tently explode')).toBeNull();
    expect(parseFindingCommand('thanks, will fix')).toBeNull();
    expect(parseFindingCommand('please /tently accept mid-body')).toBeNull();
    expect(parseFindingCommand('')).toBeNull();
  });
});

describe('webhookEventToJobs', () => {
  it('maps an opened PR to a review-pr job that passes the core schema', () => {
    const event = parseWebhookEvent('pull_request', prOpened);
    expect(event).not.toBeNull();
    const jobs = webhookEventToJobs(event!, resolveAll);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.name).toBe(JOB_NAMES.reviewPr);
    expect(() => reviewPrJobSchema.parse(jobs[0]!.data)).not.toThrow();
    expect(jobs[0]!.data).toMatchObject({
      orgId: ORG_ID,
      installationId: 555001,
      fullName: 'acme/widgets',
      prNumber: 42,
      headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      baseRef: 'main',
    });
  });

  it('maps a merged PR to an extract-decisions job that passes the core schema', () => {
    const event = parseWebhookEvent('pull_request', prMerged);
    const jobs = webhookEventToJobs(event!, resolveAll);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.name).toBe(JOB_NAMES.extractDecisions);
    expect(() => extractDecisionsJobSchema.parse(jobs[0]!.data)).not.toThrow();
    expect(jobs[0]!.data).toMatchObject({
      prNumber: 42,
      mergeCommitSha: 'cccccccccccccccccccccccccccccccccccccccc',
    });
  });

  it('maps an installation event to no jobs: granting repos never starts an index', () => {
    const event = parseWebhookEvent('installation', installationCreated);
    expect(webhookEventToJobs(event!, resolveAll)).toEqual([]);
    const added = parseWebhookEvent('installation_repositories', {
      action: 'added',
      installation: { id: 555001 },
      repositories_added: [{ id: 1, full_name: 'acme/widgets' }],
      repositories_removed: [],
    });
    expect(webhookEventToJobs(added!, resolveAll)).toEqual([]);
  });

  it('does not enqueue anything for a closed-but-unmerged PR', () => {
    const event = parseWebhookEvent('pull_request', {
      ...(prMerged as object),
      pull_request: { ...(prMerged as { pull_request: object }).pull_request, merged: false },
    });
    expect(webhookEventToJobs(event!, resolveAll)).toEqual([]);
  });

  it('skips repos that do not resolve to a tenant', () => {
    const event = parseWebhookEvent('pull_request', prOpened);
    expect(webhookEventToJobs(event!, resolveNone)).toEqual([]);
  });

  // ── Branch targeting (shouldReviewBase) ──
  const prIntoBranch = (ref: string, base = prOpened) =>
    parseWebhookEvent('pull_request', {
      ...(base as object),
      pull_request: {
        ...(base as { pull_request: object }).pull_request,
        base: { ...(base as { pull_request: { base: object } }).pull_request.base, ref },
      },
    })!;
  const resolveWith =
    (reviewConfig: RepoScope['reviewConfig']): RepoScopeResolver =>
    (_installationId, fullName) =>
      scopeFor(fullName, reviewConfig);

  it('default_only reviews a PR into the default branch but skips other branches', () => {
    const resolve = resolveWith({ mode: 'default_only', patterns: [] });
    expect(webhookEventToJobs(prIntoBranch('main'), resolve)).toHaveLength(1);
    expect(webhookEventToJobs(prIntoBranch('develop'), resolve)).toEqual([]);
  });

  it('all mode reviews a PR into any branch', () => {
    const resolve = resolveWith({ mode: 'all', patterns: [] });
    expect(webhookEventToJobs(prIntoBranch('develop'), resolve)).toHaveLength(1);
  });

  it('custom reviews the default branch plus matching patterns, skips the rest', () => {
    const resolve = resolveWith({ mode: 'custom', patterns: ['release/*'] });
    expect(webhookEventToJobs(prIntoBranch('main'), resolve)).toHaveLength(1); // default always
    expect(webhookEventToJobs(prIntoBranch('release/1.2'), resolve)).toHaveLength(1);
    expect(webhookEventToJobs(prIntoBranch('develop'), resolve)).toEqual([]);
  });

  it('still extracts decisions from a merged PR into a non-reviewed branch', () => {
    // Branch targeting gates review only — a merge into `develop` under
    // default_only still mines decisions.
    const resolve = resolveWith({ mode: 'default_only', patterns: [] });
    const jobs = webhookEventToJobs(prIntoBranch('develop', prMerged), resolve);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.name).toBe(JOB_NAMES.extractDecisions);
  });

  it('webhookEventToJob returns the single job or null', () => {
    const event = parseWebhookEvent('pull_request', prOpened);
    expect(webhookEventToJob(event!, resolveAll)?.name).toBe(JOB_NAMES.reviewPr);
    expect(webhookEventToJob(event!, resolveNone)).toBeNull();
  });

  it('enqueues nothing for a finding_command (applied synchronously by the API)', () => {
    const event = parseWebhookEvent('pull_request_review_comment', reviewCommentPayload());
    expect(webhookEventToJobs(event!, resolveAll)).toEqual([]);
  });

  it('enqueues nothing for a mention (the API triggers it directly)', () => {
    const event = parseWebhookEvent('issue_comment', issueCommentPayload());
    expect(webhookEventToJobs(event!, resolveAll)).toEqual([]);
  });

  // ── Trigger targeting (shouldReviewOnEvent) ──
  const prWithAction = (action: string) =>
    parseWebhookEvent('pull_request', {
      ...(prOpened as object),
      action,
    })!;
  const resolveTrigger =
    (triggerMode: RepoScope['triggerMode']): RepoScopeResolver =>
    (_installationId, fullName) =>
      scopeFor(fullName, { mode: 'all', patterns: [] }, triggerMode);

  it('on_open_and_commit reviews on open, reopen, and every pushed commit', () => {
    const resolve = resolveTrigger('on_open_and_commit');
    expect(webhookEventToJobs(prWithAction('opened'), resolve)).toHaveLength(1);
    expect(webhookEventToJobs(prWithAction('reopened'), resolve)).toHaveLength(1);
    expect(webhookEventToJobs(prWithAction('synchronize'), resolve)).toHaveLength(1);
  });

  it('on_open reviews on open/reopen but skips a new commit (synchronize)', () => {
    const resolve = resolveTrigger('on_open');
    expect(webhookEventToJobs(prWithAction('opened'), resolve)).toHaveLength(1);
    expect(webhookEventToJobs(prWithAction('reopened'), resolve)).toHaveLength(1);
    expect(webhookEventToJobs(prWithAction('synchronize'), resolve)).toEqual([]);
  });

  it('manual never auto-reviews any PR action', () => {
    const resolve = resolveTrigger('manual');
    for (const action of ['opened', 'reopened', 'synchronize']) {
      expect(webhookEventToJobs(prWithAction(action), resolve)).toEqual([]);
    }
  });

  // ── Dependency-update PRs (isDependencyUpdatePr) ──
  const dependencyPr = (
    action: string,
    user: object,
    ref = 'chore/bump',
    headRepo = 'acme/widgets',
  ) => {
    const pr = (prOpened as { pull_request: { head: object } }).pull_request;
    return parseWebhookEvent('pull_request', {
      ...(prOpened as object),
      action,
      pull_request: { ...pr, user, head: { ...pr.head, ref, repo: { full_name: headRepo } } },
    })!;
  };
  const resolveDeps =
    (reviewDependencyPrs: boolean): RepoScopeResolver =>
    (_installationId, fullName) =>
      scopeFor(fullName, { mode: 'all', patterns: [] }, 'on_open_and_commit', reviewDependencyPrs);
  const dependabot = { login: 'dependabot[bot]', type: 'Bot' };

  it('skips a dependency-update PR by default, on open and on every push', () => {
    for (const action of ['opened', 'reopened', 'synchronize']) {
      expect(webhookEventToJobs(dependencyPr(action, dependabot), resolveDeps(false))).toEqual([]);
    }
    const renovateBranch = dependencyPr('opened', { login: 'ops', type: 'User' }, 'renovate/zod');
    expect(webhookEventToJobs(renovateBranch, resolveDeps(false))).toEqual([]);
  });

  it('reviews a fork PR that only borrows the update tools’ branch naming', () => {
    const fork = dependencyPr(
      'opened',
      { login: 'mallory', type: 'User' },
      'renovate/x',
      'mallory/widgets',
    );
    expect(fork.kind === 'pull_request' && fork.headInRepo).toBe(false);
    expect(webhookEventToJobs(fork, resolveDeps(false))).toHaveLength(1);
  });

  it('skipsDependencyPr flags only a review the dependency switch alone stops', () => {
    const scope = (deps: boolean, trigger: RepoScope['triggerMode'] = 'on_open_and_commit') =>
      scopeFor('acme/widgets', { mode: 'all', patterns: [] }, trigger, deps);
    const bump = dependencyPr('opened', dependabot) as ParsedPullRequestEvent;
    expect(skipsDependencyPr(bump, scope(false))).toBe(true);
    expect(skipsDependencyPr(bump, scope(true))).toBe(false);
    // Manual mode skips every PR already; the dependency switch isn't the reason.
    expect(skipsDependencyPr(bump, scope(false, 'manual'))).toBe(false);
  });

  it('reviews a dependency-update PR when the repo opted in', () => {
    const jobs = webhookEventToJobs(dependencyPr('opened', dependabot), resolveDeps(true));
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.name).toBe(JOB_NAMES.reviewPr);
  });

  it('still reviews a human PR with dependency PRs off', () => {
    const human = dependencyPr('opened', { login: 'octocat', type: 'User' });
    expect(webhookEventToJobs(human, resolveDeps(false))).toHaveLength(1);
  });

  it('still extracts decisions from a merged dependency PR', () => {
    const pr = (prMerged as { pull_request: object }).pull_request;
    const merged = parseWebhookEvent('pull_request', {
      ...(prMerged as object),
      pull_request: { ...pr, user: dependabot },
    })!;
    const jobs = webhookEventToJobs(merged, resolveDeps(false));
    expect(jobs.map((j) => j.name)).toEqual([JOB_NAMES.extractDecisions]);
  });

  it('still extracts decisions from a merged PR even in manual trigger mode', () => {
    // Trigger targeting gates automatic *review* only — a merge still mines.
    const resolve = resolveTrigger('manual');
    const jobs = webhookEventToJobs(parseWebhookEvent('pull_request', prMerged)!, resolve);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.name).toBe(JOB_NAMES.extractDecisions);
  });
});

describe('parseMention', () => {
  it('matches any @tently mention and captures the addressed text', () => {
    expect(parseMention('@tently review')).toEqual({ instruction: 'review' });
    expect(parseMention('@tently why did you flag this?')).toEqual({
      instruction: 'why did you flag this?',
    });
    expect(parseMention('@Tently')).toEqual({ instruction: '' });
  });

  it('strips the token wherever it appears and collapses whitespace', () => {
    expect(parseMention('hey @tently please review the migrations')).toEqual({
      instruction: 'hey please review the migrations',
    });
  });

  it('returns null when the bot is not mentioned', () => {
    expect(parseMention('looks good to me')).toBeNull();
    expect(parseMention('review this @someone-else')).toBeNull();
  });
});

describe('parseWebhookEvent — issue_comment (mention trigger)', () => {
  it('parses a @tently mention on a PR to a mention event', () => {
    const event = parseWebhookEvent(
      'issue_comment',
      issueCommentPayload(),
    ) as ParsedMentionEvent | null;
    expect(event).not.toBeNull();
    expect(event!.kind).toBe('mention');
    expect(event).toMatchObject({
      installationId: 555001,
      fullName: 'acme/widgets',
      prNumber: 42,
      commentId: '9100',
      commenterLogin: 'dev-sam',
      // Default payload body is "@tently review please" → "review please".
      instruction: 'review please',
    });
  });

  it('carries the addressed text through to the event instruction', () => {
    const event = parseWebhookEvent(
      'issue_comment',
      issueCommentPayload({ comment: { body: '@tently why is this flagged?' } }),
    ) as ParsedMentionEvent | null;
    expect(event?.instruction).toBe('why is this flagged?');
  });

  it('ignores a comment authored by a bot (loop guard)', () => {
    const event = parseWebhookEvent(
      'issue_comment',
      issueCommentPayload({
        comment: { body: '@tently review', user: { login: 'tently[bot]', type: 'Bot' } },
      }),
    );
    expect(event).toBeNull();
  });

  it('ignores a comment on a plain issue (no pull_request)', () => {
    const event = parseWebhookEvent(
      'issue_comment',
      issueCommentPayload({ issue: { number: 42, pull_request: undefined } }),
    );
    expect(event).toBeNull();
  });

  it('ignores a PR comment that does not mention the bot', () => {
    const event = parseWebhookEvent(
      'issue_comment',
      issueCommentPayload({ comment: { id: 9100, body: 'looks good!', user: { login: 'x' } } }),
    );
    expect(event).toBeNull();
  });

  it('ignores an edited/deleted comment (action !== created)', () => {
    expect(
      parseWebhookEvent('issue_comment', issueCommentPayload({ action: 'edited' })),
    ).toBeNull();
    expect(
      parseWebhookEvent('issue_comment', issueCommentPayload({ action: 'deleted' })),
    ).toBeNull();
  });

  it('maps nothing for a repo that is off: no review, no mining', () => {
    const off: RepoScopeResolver = (_installationId, fullName) => ({
      ...scopeFor(fullName),
      enabled: false,
    });
    expect(webhookEventToJobs(parseWebhookEvent('pull_request', prOpened)!, off)).toEqual([]);
    expect(webhookEventToJobs(parseWebhookEvent('pull_request', prMerged)!, off)).toEqual([]);
  });
});
