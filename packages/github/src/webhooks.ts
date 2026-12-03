import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  type ExtractDecisionsJob,
  JOB_NAMES,
  type RepoBranchConfig,
  type ReviewPrJob,
  type ReviewTriggerMode,
  extractDecisionsJobSchema,
  isDependencyUpdatePr,
  reviewPrJobSchema,
  shouldReviewBase,
  shouldReviewOnEvent,
} from '@repo/core';

/**
 * Webhook verification, parsing, and job mapping — all pure (no network, no I/O).
 *
 * The API route owns the HTTP surface: it reads the raw body + headers, calls
 * {@link verifyWebhookSignature}, then hands the parsed body to
 * {@link parseWebhookEvent} and the result to {@link webhookEventToJobs}. Keeping
 * verify and parse separate lets the route reject bad signatures before we spend
 * any work narrowing the payload.
 */

// ---------------------------------------------------------------------------
// Signature verification (GitHub `X-Hub-Signature-256: sha256=<hex>`)
// ---------------------------------------------------------------------------

/** Compute the `sha256=<hex>` signature GitHub sends for a raw body. Also useful in tests. */
export function signWebhookPayload(secret: string, payload: string): string {
  return `sha256=${createHmac('sha256', secret).update(payload, 'utf8').digest('hex')}`;
}

/**
 * Constant-time verify of a GitHub webhook signature against the *raw* request
 * body. Pass the exact bytes GitHub sent — re-serializing JSON changes the
 * hash. Returns false (never throws) on a missing/malformed signature.
 */
export function verifyWebhookSignature(
  secret: string,
  payload: string,
  signature: string | undefined | null,
): boolean {
  if (!signature) {
    return false;
  }
  const expected = signWebhookPayload(secret, payload);
  const actual = Buffer.from(signature);
  const wanted = Buffer.from(expected);
  // timingSafeEqual throws on length mismatch, so guard first.
  if (actual.length !== wanted.length) {
    return false;
  }
  return timingSafeEqual(actual, wanted);
}

// ---------------------------------------------------------------------------
// Parsing → a narrowed, normalized event
// ---------------------------------------------------------------------------

/** A repo as it appears in installation payloads (the minimal GitHub shape). */
export interface WebhookRepoRef {
  githubId: number;
  fullName: string;
}

/** PR actions we act on. `opened`/`synchronize`/`reopened` → review; `closed` → maybe extract. */
export type ParsedPullRequestAction = 'opened' | 'synchronize' | 'reopened' | 'closed';

/** A `pull_request` webhook, narrowed to the fields the pipeline needs. */
export interface ParsedPullRequestEvent {
  kind: 'pull_request';
  action: ParsedPullRequestAction;
  installationId: number;
  fullName: string;
  prNumber: number;
  headSha: string;
  /** Base branch to diff against. */
  baseRef: string;
  /** Head branch; with the author, tells a dependency-update PR apart. */
  headRef: string;
  /** The PR author's login; null if the payload omits it. */
  authorLogin: string | null;
  /** The head branch is in this repo, not a fork (false if the fork was deleted). */
  headInRepo: boolean;
  /** True only when a `closed` PR was actually merged (ratified). */
  merged: boolean;
  /** The merge commit, present once merged. */
  mergeCommitSha: string | null;
}

/** An `installation` / `installation_repositories` webhook, normalized to added/removed repos. */
export interface ParsedInstallationEvent {
  kind: 'installation';
  action: string;
  installationId: number;
  /** The GitHub account (user or org) the installation lives under, when sent. */
  accountLogin: string | null;
  /** Repos this install now covers (install created, or repos added). */
  reposAdded: WebhookRepoRef[];
  /** Repos removed from the install (or the whole install deleted). */
  reposRemoved: WebhookRepoRef[];
}

/**
 * A `pull_request_review_comment` (action `created`) narrowed to what the
 * feedback loop needs. A reply to one of Tently's inline finding comments carries
 * `inReplyToId === findings.github_comment_id`, so the API can correlate the
 * command back to the finding it targets. Only replies (comments with an
 * `in_reply_to_id`) parse to this kind; top-level review comments are ignored.
 */
export interface ParsedFindingCommandEvent {
  kind: 'finding_command';
  installationId: number;
  fullName: string;
  /** The id of the reply comment carrying the command (for the ack reaction). */
  commentId: string;
  /** The parent review comment id — matches a finding's stored github comment id. */
  inReplyToId: string;
  /** The reply body (unparsed — {@link parseFindingCommand} recognizes the command). */
  body: string;
  /** GitHub login of the reviewer who left the reply (the feedback actor). */
  commenterLogin: string;
}

/**
 * An `issue_comment` (action `created`) on a pull request whose body mentions the
 * bot — `@tently …`. This is the *conversational trigger*: distinct from
 * {@link ParsedFindingCommandEvent} (a `/tently <cmd>` reply to an inline
 * finding), it hands the mention to the worker, which classifies intent and either
 * reviews the PR or answers the comment. GitHub delivers PR comments as
 * `issue_comment` with `issue.pull_request` present — a plain issue (no
 * `pull_request`) parses to `null`, and comments authored by a bot are ignored so
 * the agent can't trigger itself. The head SHA/base aren't in this payload, so the
 * API resolves them via the PR API before enqueuing.
 */
export interface ParsedMentionEvent {
  kind: 'mention';
  installationId: number;
  fullName: string;
  /** The pull request number (from `issue.number`). */
  prNumber: number;
  /** The id of the comment carrying the mention (for the ack reaction / reply). */
  commentId: string;
  /** GitHub login of the commenter (the actor we authorize before triggering). */
  commenterLogin: string;
  /**
   * The message addressed to the bot — the comment with the `@tently` token
   * removed and whitespace collapsed. The worker classifies this. Empty for a bare
   * `@tently`.
   */
  instruction: string;
}

/** The union of events we understand. Anything else parses to `null`. */
export type ParsedWebhookEvent =
  | ParsedPullRequestEvent
  | ParsedInstallationEvent
  | ParsedFindingCommandEvent
  | ParsedMentionEvent;

/** The reply commands a reviewer can issue against a finding comment. */
export type FindingCommand = 'accept' | 'override' | 'dismiss' | 'flag';

const FINDING_COMMANDS = new Set<FindingCommand>(['accept', 'override', 'dismiss', 'flag']);

/**
 * Parse a review-comment body into a finding command, or `null` when it isn't
 * one. Recognizes `@tently <cmd>` (or the older `/tently <cmd>`) at the start
 * of the (trimmed) body, case-insensitively, where `<cmd>` is one of
 * {@link FindingCommand}. Anything else — chatter, an unknown verb, a command
 * mid-body — is ignored.
 */
export function parseFindingCommand(body: string): FindingCommand | null {
  const match = /^[@/]tently\s+([a-z]+)\b/i.exec(body.trim());
  if (!match) {
    return null;
  }
  const cmd = match[1]!.toLowerCase();
  return FINDING_COMMANDS.has(cmd as FindingCommand) ? (cmd as FindingCommand) : null;
}

/** A recognized `@tently` mention plus the text the commenter addressed to the bot. */
export interface Mention {
  /**
   * The comment with the `@tently` token removed and whitespace collapsed — the
   * message addressed to the bot (a review ask, a question, steering, …). The
   * worker classifies this to decide review / answer / ignore. Empty for a bare
   * `@tently` with nothing else.
   */
  instruction: string;
}

/**
 * Detect a `@tently` mention in a PR comment body (case-insensitive, anywhere).
 * Returns the mention with the surrounding text captured as `instruction`, or
 * `null` when the bot isn't mentioned. This is the broad entry point for the
 * conversational trigger — it does not itself decide intent (review vs. question);
 * the worker's classifier does. Kept to a real `@tently` token so unrelated
 * chatter never enqueues work.
 */
export function parseMention(body: string): Mention | null {
  if (!/@tently\b/i.test(body)) {
    return null;
  }
  // Strip the first mention token and collapse whitespace — whatever remains is
  // what the commenter addressed to the bot.
  const instruction = body
    .replace(/@tently\b/i, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return { instruction };
}

// Minimal runtime guards for the external webhook subset we read. The body is
// untrusted network input, so we validate (rather than cast) every field we
// touch and bail to `null` on anything unexpected. (Hand-rolled rather than zod
// because this package doesn't depend on zod — the core job schemas it calls
// `.parse()` on carry their own.)
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Extract `{ githubId, fullName }` from a webhook repo entry, or `null` if malformed. */
function toRepoRef(value: unknown): WebhookRepoRef | null {
  if (!isObject(value) || typeof value.id !== 'number' || typeof value.full_name !== 'string') {
    return null;
  }
  return { githubId: value.id, fullName: value.full_name };
}

/** Map an array of webhook repo entries to `WebhookRepoRef[]`, dropping malformed entries. */
function toRepoRefs(value: unknown): WebhookRepoRef[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const refs: WebhookRepoRef[] = [];
  for (const entry of value) {
    const ref = toRepoRef(entry);
    if (ref) {
      refs.push(ref);
    }
  }
  return refs;
}

// Known gap: `edited` is not handled, so *retargeting* a PR's base branch
// (`pull_request.edited` with `changes.base`) does not itself trigger a review.
// With branch targeting, a PR moved onto a reviewed branch is picked up on its
// next push (`synchronize`), not at the moment of retarget. Handling it would
// mean whitelisting `edited` and gating on `changes.base` so ordinary title/body
// edits don't enqueue reviews — left out for now as low-value.
const PR_ACTIONS = new Set<ParsedPullRequestAction>([
  'opened',
  'synchronize',
  'reopened',
  'closed',
]);

/**
 * `installation` actions that actually bring repos into coverage. Only these map
 * to index jobs; every other action (notably `suspend`, plus GitHub's future
 * additions) is a no-op. The old `!== 'deleted'` catch-all treated `suspend` as
 * "repos added" and re-indexed the whole install — work done at the exact moment
 * the customer said stop, and doomed to fail since a suspended install can't mint
 * a clone token (audit H4).
 */
const INSTALL_ADD_ACTIONS = new Set(['created', 'new_permissions_accepted', 'unsuspend']);

/**
 * Parse a verified webhook body into a narrowed event, or `null` for events and
 * actions we don't care about.
 *
 * @param eventName the `X-GitHub-Event` header value.
 * @param payload   the parsed JSON body (already signature-verified upstream).
 */
export function parseWebhookEvent(eventName: string, payload: unknown): ParsedWebhookEvent | null {
  if (!isObject(payload) || typeof payload.action !== 'string') {
    return null;
  }
  const action = payload.action;
  const installation = payload.installation;
  if (!isObject(installation) || typeof installation.id !== 'number') {
    return null;
  }
  const installationId = installation.id;
  const accountLogin =
    isObject(installation.account) && typeof installation.account.login === 'string'
      ? installation.account.login
      : null;

  switch (eventName) {
    case 'pull_request': {
      if (!PR_ACTIONS.has(action as ParsedPullRequestAction)) {
        return null;
      }
      const pr = payload.pull_request;
      const repository = payload.repository;
      if (!isObject(pr) || !isObject(repository) || typeof repository.full_name !== 'string') {
        return null;
      }
      const head = pr.head;
      const base = pr.base;
      const author = pr.user;
      if (
        typeof pr.number !== 'number' ||
        !isObject(head) ||
        typeof head.sha !== 'string' ||
        !isObject(base) ||
        typeof base.ref !== 'string'
      ) {
        return null;
      }
      return {
        kind: 'pull_request',
        action: action as ParsedPullRequestAction,
        installationId,
        fullName: repository.full_name,
        prNumber: pr.number,
        headSha: head.sha,
        baseRef: base.ref,
        headRef: typeof head.ref === 'string' ? head.ref : '',
        authorLogin: isObject(author) && typeof author.login === 'string' ? author.login : null,
        headInRepo: isObject(head.repo) && head.repo.full_name === repository.full_name,
        merged: pr.merged === true,
        mergeCommitSha: typeof pr.merge_commit_sha === 'string' ? pr.merge_commit_sha : null,
      };
    }

    case 'installation': {
      const repos = toRepoRefs(payload.repositories);
      // `deleted` removes every covered repo; the whitelisted add-actions bring
      // repos in; anything else (suspend, etc.) is a no-op, not an implicit "add".
      if (action === 'deleted') {
        return {
          kind: 'installation',
          action,
          installationId,
          accountLogin,
          reposAdded: [],
          reposRemoved: repos,
        };
      }
      return {
        kind: 'installation',
        action,
        installationId,
        accountLogin,
        reposAdded: INSTALL_ADD_ACTIONS.has(action) ? repos : [],
        reposRemoved: [],
      };
    }

    case 'pull_request_review_comment': {
      // Only a reply (has `in_reply_to_id`) to one of our finding comments can be
      // a command; a fresh top-level review comment can't target a finding.
      if (action !== 'created') {
        return null;
      }
      const comment = payload.comment;
      const repository = payload.repository;
      if (!isObject(comment) || !isObject(repository) || typeof repository.full_name !== 'string') {
        return null;
      }
      const user = comment.user;
      if (
        typeof comment.id !== 'number' ||
        typeof comment.in_reply_to_id !== 'number' ||
        typeof comment.body !== 'string' ||
        !isObject(user) ||
        typeof user.login !== 'string'
      ) {
        return null;
      }
      return {
        kind: 'finding_command',
        installationId,
        fullName: repository.full_name,
        commentId: String(comment.id),
        inReplyToId: String(comment.in_reply_to_id),
        body: comment.body,
        commenterLogin: user.login,
      };
    }

    case 'installation_repositories': {
      return {
        kind: 'installation',
        action,
        installationId,
        accountLogin,
        reposAdded: toRepoRefs(payload.repositories_added),
        reposRemoved: toRepoRefs(payload.repositories_removed),
      };
    }

    case 'issue_comment': {
      // A `@tently …` mention — the conversational trigger. Only a freshly-created
      // comment on a pull request (`issue.pull_request` present) that mentions the
      // bot parses; edits/deletes, plain-issue comments, and non-mention chatter
      // are ignored. The actor is authorized (write+) by the API before dispatch.
      if (action !== 'created') {
        return null;
      }
      const issue = payload.issue;
      const comment = payload.comment;
      const repository = payload.repository;
      if (
        !isObject(issue) ||
        !isObject(comment) ||
        !isObject(repository) ||
        typeof repository.full_name !== 'string'
      ) {
        return null;
      }
      // `issue.pull_request` is present only when the issue is a PR.
      if (!isObject(issue.pull_request) || typeof issue.number !== 'number') {
        return null;
      }
      const user = comment.user;
      if (
        typeof comment.id !== 'number' ||
        typeof comment.body !== 'string' ||
        !isObject(user) ||
        typeof user.login !== 'string'
      ) {
        return null;
      }
      // Loop guard: ignore comments authored by a bot (including our own replies) —
      // otherwise a reply that echoes `@tently` would re-trigger the agent forever.
      if (user.type === 'Bot') {
        return null;
      }
      const mention = parseMention(comment.body);
      if (!mention) {
        return null;
      }
      return {
        kind: 'mention',
        installationId,
        fullName: repository.full_name,
        prNumber: issue.number,
        commentId: String(comment.id),
        commenterLogin: user.login,
        instruction: mention.instruction,
      };
    }

    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Mapping → background jobs
// ---------------------------------------------------------------------------

/** A ready-to-enqueue job: a `JOB_NAMES` key plus a payload validated against its core schema. */
export type JobEnvelope =
  | { name: typeof JOB_NAMES.reviewPr; data: ReviewPrJob }
  | { name: typeof JOB_NAMES.extractDecisions; data: ExtractDecisionsJob };

/**
 * Per-repo tenant scope the webhook payload cannot supply: our org/repo UUIDs
 * live in the DB, and `defaultBranch` (which "default only" branch targeting
 * compares against) isn't on every payload.
 * The API resolves these from the installation + repo and injects them here,
 * which keeps this module pure and unit-testable with a plain stub.
 */
export interface RepoScope {
  orgId: string;
  repoId: string;
  /** Default branch, for "default only" branch targeting. */
  defaultBranch: string;
  /**
   * PR review branch targeting for this repo. Gates whether a `pull_request` event
   * produces a `review-pr` job (via {@link shouldReviewBase}). Does not affect
   * `extract-decisions` (every merged PR still mines) or indexing.
   */
  reviewConfig: RepoBranchConfig;
  /**
   * PR review *trigger* targeting: on which PR events an automatic review fires
   * (via {@link shouldReviewOnEvent}). Composes with {@link reviewConfig} — an
   * automatic review needs both to permit. Does not gate a manual
   * `@tently review` trigger, extraction, or indexing.
   */
  triggerMode: ReviewTriggerMode;
  /**
   * Whether dependency-update PRs (via {@link isDependencyUpdatePr}) auto-review.
   * Off by default. Like the trigger mode, gates automatic review only.
   */
  reviewDependencyPrs: boolean;
  /**
   * Whether the repo is on. Off: no job at all — no review, no mining (a
   * `@tently` mention is answered by the worker's repository gate). Optional so
   * an older resolver counts as on.
   */
  enabled?: boolean;
}

/**
 * Is this the review of a dependency-update PR the repo hasn't opted into — the
 * other gates (trigger mode, branch targeting) would review it, and only the
 * dependency switch stops it? The API posts a completed check for these, so a
 * required Tently check doesn't leave the PR waiting forever. Pure.
 */
export function skipsDependencyPr(event: ParsedPullRequestEvent, scope: RepoScope): boolean {
  return (
    event.action !== 'closed' &&
    shouldReviewOnEvent(event.action, scope.triggerMode) &&
    shouldReviewBase(event.baseRef, scope.defaultBranch, scope.reviewConfig) &&
    !scope.reviewDependencyPrs &&
    isDependencyUpdatePr(event)
  );
}

/** Resolves a GitHub repo (by installation + full name) to our tenant scope, or `undefined` if unknown. */
export type RepoScopeResolver = (installationId: number, fullName: string) => RepoScope | undefined;

/**
 * Map a parsed event to the background jobs it should enqueue. Pure: it reads
 * tenant scope from `resolve`, never from the network.
 *
 * - `pull_request` opened/synchronize/reopened → one `review-pr` job, unless the
 *   repo's trigger mode or branch targeting excludes it, or it's a dependency
 *   update the repo hasn't opted into (then `[]`). A repo that is off gets no
 *   job for any PR event.
 * - `pull_request` closed **and merged** → one `extract-decisions` job (always;
 *   branch targeting gates review, not mining).
 * - `installation` / `installation_repositories` → `[]`. Granting a repo on
 *   GitHub never starts an index on its own: the API syncs the change itself
 *   (known repos get their access refreshed, removed ones are marked
 *   disconnected), and a repo is indexed when its owner turns it on or a review
 *   or mention first needs it. Re-granting 200 repos must not index 200 repos.
 * - `finding_command` and everything else → `[]` (the API applies feedback
 *   commands synchronously; nothing to enqueue).
 *
 * Returns `[]` for ignored events. Repos that don't resolve are skipped.
 */
export function webhookEventToJobs(
  event: ParsedWebhookEvent,
  resolve: RepoScopeResolver,
): JobEnvelope[] {
  // Feedback commands are applied synchronously in the API route, not queued.
  // A `@tently` mention needs an out-of-band PR-API lookup (head SHA/base) plus an
  // actor authorization check, so the API route builds and enqueues its `mention`
  // job itself rather than going through this pure mapper.
  if (event.kind === 'finding_command' || event.kind === 'mention') {
    return [];
  }

  if (event.kind === 'pull_request') {
    const scope = resolve(event.installationId, event.fullName);
    if (!scope || scope.enabled === false) {
      return [];
    }

    if (event.action === 'closed') {
      if (!event.merged) {
        return [];
      }
      const data = extractDecisionsJobSchema.parse({
        orgId: scope.orgId,
        repoId: scope.repoId,
        installationId: event.installationId,
        fullName: event.fullName,
        prNumber: event.prNumber,
        mergeCommitSha: event.mergeCommitSha ?? event.headSha,
      } satisfies ExtractDecisionsJob);
      return [{ name: JOB_NAMES.extractDecisions, data }];
    }

    // opened / synchronize / reopened → review, but only if both gates permit:
    // the trigger mode must fire on this action (e.g. `on_open` skips a
    // `synchronize` push; `manual` skips all — those are reached only by a
    // `@tently review` mention), and branch targeting must select the PR's base
    // branch. Extraction above stays ungated: decisions are mined from every
    // merged PR regardless of either config.
    if (!shouldReviewOnEvent(event.action, scope.triggerMode)) {
      return [];
    }
    if (!shouldReviewBase(event.baseRef, scope.defaultBranch, scope.reviewConfig)) {
      return [];
    }
    // Dependency bumps carry no design decision to check; skip them unless the
    // repo opted in (see skipsDependencyPr). A `@tently review` mention still
    // reviews one.
    if (skipsDependencyPr(event, scope)) {
      return [];
    }

    const data = reviewPrJobSchema.parse({
      orgId: scope.orgId,
      repoId: scope.repoId,
      installationId: event.installationId,
      fullName: event.fullName,
      prNumber: event.prNumber,
      headSha: event.headSha,
      baseRef: event.baseRef,
    } satisfies ReviewPrJob);
    return [{ name: JOB_NAMES.reviewPr, data }];
  }

  // installation / installation_repositories: the API syncs these itself.
  return [];
}

/**
 * Convenience: the single-job form of {@link webhookEventToJobs}. Returns the
 * first mapped job or `null`. Use this for the common one-repo case
 * (`pull_request` events); prefer {@link webhookEventToJobs} when an
 * installation can add several repos at once.
 */
export function webhookEventToJob(
  event: ParsedWebhookEvent,
  resolve: RepoScopeResolver,
): JobEnvelope | null {
  return webhookEventToJobs(event, resolve)[0] ?? null;
}
