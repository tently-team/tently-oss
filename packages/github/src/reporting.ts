import type { Finding, FindingSeverity, StoredFinding } from '@repo/core';

/**
 * Reporting back to GitHub (execution-plan P7, GitHub side): a Check Run for the
 * PR head sha, and per-finding review comments.
 *
 * Rendering is **pure** (`Finding → markdown`) and unit-tested; the posting
 * wrappers are the only I/O and take a structural `OctokitLike` so they can be
 * driven by an installation Octokit in prod and a mock in tests. We call
 * `octokit.request(route, params)` rather than `.rest.*` so any Octokit flavor
 * (core or full) works.
 */

// ---------------------------------------------------------------------------
// Octokit surface we depend on (structural — mock-friendly, adapter-agnostic)
// ---------------------------------------------------------------------------

/** The one Octokit method we use. Both `@octokit/core` and `octokit` instances satisfy it. */
export interface OctokitLike {
  request(
    route: string,
    parameters?: Record<string, unknown>,
  ): Promise<{ status: number; data: unknown }>;
}

// ---------------------------------------------------------------------------
// Check Runs
// ---------------------------------------------------------------------------

/** Check Run lifecycle status (GitHub Checks API). */
export type CheckRunStatus = 'queued' | 'in_progress' | 'completed';

/** Terminal Check Run conclusion; required once `status` is `completed`. */
export type CheckRunConclusion =
  | 'success'
  | 'failure'
  | 'neutral'
  | 'cancelled'
  | 'timed_out'
  | 'action_required';

/** Check Run summary panel shown on the PR. */
export interface CheckRunOutput {
  title: string;
  summary: string;
  text?: string;
}

/** `owner/name` target for a Checks/PR call. */
export interface RepoTarget {
  owner: string;
  repo: string;
}

/** Split an `owner/name` full name into a {@link RepoTarget}. */
export function parseRepoTarget(fullName: string): RepoTarget {
  const slash = fullName.indexOf('/');
  if (slash <= 0 || slash === fullName.length - 1) {
    throw new Error(`Invalid repo full name (expected "owner/name"): ${fullName}`);
  }
  return { owner: fullName.slice(0, slash), repo: fullName.slice(slash + 1) };
}

export interface CreateCheckRunArgs extends RepoTarget {
  /** The PR head commit this run reports on. */
  headSha: string;
  /** Check name shown in the PR checks list. Defaults to `Tently`. */
  name?: string;
  /** Initial status; defaults to `queued`. */
  status?: CheckRunStatus;
  /** Required by GitHub when creating the run already `completed`. */
  conclusion?: CheckRunConclusion;
  output?: CheckRunOutput;
}

/** A created/updated Check Run — just the id we need to update it later. */
export interface CheckRun {
  id: number;
}

/**
 * Create a Check Run (typically `queued`, then flipped to `in_progress`). Returns
 * its id so you can {@link updateCheckRun} it to completion.
 */
export async function createCheckRun(
  octokit: OctokitLike,
  args: CreateCheckRunArgs,
): Promise<CheckRun> {
  const res = await octokit.request('POST /repos/{owner}/{repo}/check-runs', {
    owner: args.owner,
    repo: args.repo,
    name: args.name ?? 'Tently',
    head_sha: args.headSha,
    status: args.status ?? 'queued',
    ...(args.conclusion ? { conclusion: args.conclusion } : {}),
    ...(args.output ? { output: args.output } : {}),
  });
  return { id: (res.data as { id: number }).id };
}

export interface UpdateCheckRunArgs extends RepoTarget {
  checkRunId: number;
  status?: CheckRunStatus;
  /** Required by GitHub when `status` is `completed`. */
  conclusion?: CheckRunConclusion;
  output?: CheckRunOutput;
}

/** Patch a Check Run — move it through `in_progress` → `completed` with a conclusion. */
export async function updateCheckRun(
  octokit: OctokitLike,
  args: UpdateCheckRunArgs,
): Promise<void> {
  await octokit.request('PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}', {
    owner: args.owner,
    repo: args.repo,
    check_run_id: args.checkRunId,
    ...(args.status ? { status: args.status } : {}),
    ...(args.conclusion ? { conclusion: args.conclusion } : {}),
    ...(args.output ? { output: args.output } : {}),
  });
}

/** Start a run for a PR head sha in `in_progress` — the reviewer's first act. */
export function startCheckRun(
  octokit: OctokitLike,
  args: Omit<CreateCheckRunArgs, 'status'>,
): Promise<CheckRun> {
  return createCheckRun(octokit, { ...args, status: 'in_progress' });
}

/** Complete a run with a conclusion — the reviewer's last act. */
export function completeCheckRun(
  octokit: OctokitLike,
  args: Omit<UpdateCheckRunArgs, 'status'> & { conclusion: CheckRunConclusion },
): Promise<void> {
  return updateCheckRun(octokit, { ...args, status: 'completed' });
}

// ---------------------------------------------------------------------------
// Finding → PR review comment (rendering is PURE)
// ---------------------------------------------------------------------------

/** Emoji + label per severity, for a scannable comment header. */
const SEVERITY_BADGE: Record<FindingSeverity, string> = {
  INFO: 'ℹ️ Info',
  LOW: '🟢 Low',
  MEDIUM: '🟡 Medium',
  HIGH: '🟠 High',
  CRITICAL: '🔴 Critical',
};

const CATEGORY_LABEL = {
  REGRESSION: 'Regression',
  DRIFT: 'Decision drift',
} as const;

/**
 * Render a finding as the markdown body of a PR review comment. Pure and
 * deterministic — snapshot-tested. Includes: title, category + severity +
 * confidence, the sourced body, a decision citation for DRIFT, and the impacted
 * symbols for REGRESSION.
 */
export function renderFindingComment(
  finding: Finding | StoredFinding,
  decisionTitle?: string | null,
): string {
  const lines: string[] = [];
  const category = CATEGORY_LABEL[finding.category];
  const severity = SEVERITY_BADGE[finding.severity];
  const confidencePct = Math.round(finding.confidence * 100);

  lines.push(`### ${category}: ${finding.title}`);
  lines.push('');
  lines.push(`**Severity:** ${severity} · **Confidence:** ${confidencePct}%`);
  lines.push('');
  lines.push(finding.body.trim());

  if (finding.category === 'DRIFT' && finding.decisionId) {
    lines.push('');
    // Prefer the human-readable decision title; fall back to the id only when the
    // caller couldn't resolve it (a bare UUID means nothing to a reviewer).
    lines.push(
      decisionTitle
        ? `> 📖 Violates decision: **${decisionTitle}**`
        : `> 📖 Violates decision \`${finding.decisionId}\``,
    );
  }

  if (finding.category === 'REGRESSION' && finding.impactedSymbolUids.length > 0) {
    lines.push('');
    lines.push('**Impacted symbols:**');
    for (const uid of finding.impactedSymbolUids) {
      lines.push(`- \`${uid}\``);
    }
  }

  lines.push('');
  lines.push('<sub>Reported by Tently</sub>');
  return lines.join('\n');
}

export interface PostFindingCommentArgs extends RepoTarget {
  prNumber: number;
  /** The commit the review comment anchors to (the PR head under review). */
  headSha: string;
  finding: Finding | StoredFinding;
  /** Resolved title of the cited decision (DRIFT); renders in place of the UUID. */
  decisionTitle?: string | null;
}

/** A posted review comment — the GitHub id, so feedback can be correlated back. */
export interface PostedComment {
  githubCommentId: string;
}

/**
 * Post a finding as a PR review comment anchored at its location. I/O wrapper
 * around the pure {@link renderFindingComment}. When the finding has no line
 * anchor, GitHub still accepts a file-level comment (path without line).
 *
 * Inline review threads can only anchor to a file/line that appears in the PR's
 * diff. The reviewer legitimately reads context beyond the changed set, so it can
 * flag a path the PR doesn't touch — GitHub then rejects the inline comment with
 * `422 … path/line could not be resolved`. Rather than fail the whole review, we
 * fall back to a PR-level comment carrying the location in its body, so the
 * finding still surfaces (see {@link isUnresolvableAnchorError}).
 */
export async function postFindingComment(
  octokit: OctokitLike,
  args: PostFindingCommentArgs,
): Promise<PostedComment> {
  const { finding } = args;
  try {
    const res = await octokit.request('POST /repos/{owner}/{repo}/pulls/{pull_number}/comments', {
      owner: args.owner,
      repo: args.repo,
      pull_number: args.prNumber,
      commit_id: args.headSha,
      path: finding.location.path,
      body: renderFindingComment(finding, args.decisionTitle),
      side: 'RIGHT',
      // A range comment anchors on `endLine` and starts at `line`; a single-line
      // comment just uses `line`.
      ...(finding.location.endLine && finding.location.line
        ? { line: finding.location.endLine, start_line: finding.location.line, start_side: 'RIGHT' }
        : finding.location.line
          ? { line: finding.location.line }
          : {}),
    });
    return { githubCommentId: String((res.data as { id: number | string }).id) };
  } catch (err) {
    if (!isUnresolvableAnchorError(err)) throw err;
    // The path/line isn't in this PR's diff, so no inline thread can anchor there.
    // Post the finding as a PR-level comment with its location prefixed, so it is
    // reported rather than lost. The returned id is an issue-comment id (a
    // different namespace than review comments), so the `/tently` reply loop
    // won't correlate to it — an acceptable trade for not dropping the finding.
    const res = await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
      owner: args.owner,
      repo: args.repo,
      issue_number: args.prNumber,
      body: renderUnanchoredFindingComment(finding, args.decisionTitle),
    });
    return { githubCommentId: String((res.data as { id: number | string }).id) };
  }
}

/**
 * True when GitHub rejected an inline review comment because the target path/line
 * isn't part of the PR diff (`422 Validation Failed` with a
 * `pull_request_review_thread.path`/`.line` `could not be resolved` error). Any
 * other failure (auth, rate limit, 5xx) is a real error and must propagate.
 */
export function isUnresolvableAnchorError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const status = (err as { status?: number }).status;
  if (status !== 422) return false;
  // The message GitHub returns embeds the field + "could not be resolved".
  const message = (err as { message?: unknown }).message;
  const text =
    typeof message === 'string'
      ? message
      : JSON.stringify((err as { response?: { data?: unknown } }).response?.data ?? '');
  return (
    /could not be resolved/i.test(text) &&
    /review_thread\.(path|line)|\bpath\b|\bline\b/i.test(text)
  );
}

/**
 * Body for the PR-level fallback comment: the standard finding render prefixed
 * with the source location the inline anchor would otherwise have shown.
 */
function renderUnanchoredFindingComment(
  finding: Finding | StoredFinding,
  decisionTitle?: string | null,
): string {
  const { path, line, endLine } = finding.location;
  const range = line ? (endLine && endLine !== line ? `:${line}-${endLine}` : `:${line}`) : '';
  return `📍 \`${path}${range}\` (not in this PR's diff — reported here)\n\n${renderFindingComment(
    finding,
    decisionTitle,
  )}`;
}

// ---------------------------------------------------------------------------
// Single aggregated review comment (one PR issue comment, all findings)
// ---------------------------------------------------------------------------

/** Hidden marker identifying Tently's review comment, so re-runs update it in place. */
export const REVIEW_COMMENT_MARKER = '<!-- tently-review -->';

/**
 * Where "Posted by Tently" links. Every reviewer and contributor on a reviewed PR
 * sees the footer, so it is how people who meet Tently on someone else's repo
 * find it. The UTM tags attribute those visits to PR comments.
 */
export const TENTLY_SITE_URL =
  'https://tently.dev/?utm_source=github&utm_medium=pr_comment&utm_campaign=footer';

/** One finding plus its resolved decision title, for the aggregated renderer. */
export interface ReviewCommentItem {
  finding: Finding | StoredFinding;
  /** Resolved title of the cited decision (DRIFT); shown instead of the UUID. */
  decisionTitle?: string | null;
}

/** Pick a code-fence delimiter that won't collide with the quoted content. */
function fenceFor(text: string): string {
  return text.includes('```') ? '~~~' : '```';
}

/** Render a finding's evidence quotes as captioned code blocks inside a collapsible. */
function renderEvidence(finding: Finding | StoredFinding): string[] {
  const evidence = finding.evidence ?? [];
  if (evidence.length === 0) return [];
  const lines: string[] = ['<details><summary>Evidence</summary>', ''];
  for (const ev of evidence) {
    const fence = fenceFor(ev.quote);
    lines.push(`\`${ev.path}:${ev.startLine}\``, fence, ev.quote.trimEnd(), fence, '');
  }
  lines.push('</details>');
  return lines;
}

/**
 * Render ALL of a review's findings as a single PR comment body (Claude-review
 * style): a header, a severity-tallied summary, then a numbered section per
 * finding with its location, sourced explanation, an evidence code block, and a
 * decision/impacted-symbols footer. Begins with {@link REVIEW_COMMENT_MARKER} so
 * the poster can find and update this comment on re-runs instead of duplicating.
 * Pure — snapshot-tested.
 */
export function renderReviewComment(args: {
  items: ReviewCommentItem[];
  prTitle?: string;
}): string {
  const { items } = args;
  const out: string[] = [REVIEW_COMMENT_MARKER, '## 🛡️ Tently review', ''];

  if (items.length === 0) {
    out.push(
      '✅ No design-intent regressions or decision drift found.',
      '',
      `<sub>Posted by [Tently](${TENTLY_SITE_URL})</sub>`,
    );
    return out.join('\n');
  }

  // Severity tally, highest first (the emoji is the first token of each badge).
  const order: FindingSeverity[] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFO'];
  const counts = new Map<FindingSeverity, number>();
  for (const { finding } of items) {
    counts.set(finding.severity, (counts.get(finding.severity) ?? 0) + 1);
  }
  const tally = order
    .filter((s) => counts.has(s))
    .map((s) => `${SEVERITY_BADGE[s].split(' ')[0]} ${counts.get(s)} ${s.toLowerCase()}`)
    .join(' · ');
  const n = items.length;
  out.push(`Found **${n}** finding${n === 1 ? '' : 's'}${tally ? ` — ${tally}` : ''}.`);

  items.forEach(({ finding, decisionTitle }, i) => {
    const emoji = SEVERITY_BADGE[finding.severity].split(' ')[0];
    const { path, line, endLine } = finding.location;
    const range = line ? (endLine && endLine !== line ? `:${line}-${endLine}` : `:${line}`) : '';
    out.push('', '---', '', `### ${i + 1}. ${emoji} ${finding.title}`, '');
    out.push(
      `**${CATEGORY_LABEL[finding.category]}** · **${SEVERITY_BADGE[finding.severity]}** · ` +
        `Confidence ${Math.round(finding.confidence * 100)}% · \`${path}${range}\``,
    );
    out.push('', finding.body.trim());
    const ev = renderEvidence(finding);
    if (ev.length > 0) out.push('', ...ev);
    if (finding.category === 'DRIFT' && finding.decisionId) {
      out.push(
        '',
        decisionTitle
          ? `> 📖 Violates decision: **${decisionTitle}**`
          : `> 📖 Violates decision \`${finding.decisionId}\``,
      );
    }
    if (finding.category === 'REGRESSION' && finding.impactedSymbolUids.length > 0) {
      out.push(
        '',
        `**Impacted symbols:** ${finding.impactedSymbolUids.map((u) => `\`${u}\``).join(', ')}`,
      );
    }
  });

  out.push(
    '',
    '---',
    `<sub>Posted by [Tently](${TENTLY_SITE_URL}) · reply with \`@tently …\` to give feedback</sub>`,
  );
  return out.join('\n');
}

export interface UpsertReviewCommentArgs extends RepoTarget {
  prNumber: number;
  /** Full comment body; must contain `marker`. */
  body: string;
  /**
   * The hidden marker that identifies the comment to update. Defaults to
   * {@link REVIEW_COMMENT_MARKER}; a notice with its own marker never overwrites
   * a posted review.
   */
  marker?: string;
}

/**
 * Post the review as a single PR **issue comment**, or UPDATE the existing one
 * (found by {@link REVIEW_COMMENT_MARKER}) so re-runs never duplicate. Uses the
 * issue-comments API — a PR-level conversation comment, not inline review
 * threads — so all findings land in one organized comment.
 */
export async function upsertReviewComment(
  octokit: OctokitLike,
  args: UpsertReviewCommentArgs,
): Promise<PostedComment> {
  const existingId = await findExistingReviewComment(octokit, args);
  if (existingId !== undefined) {
    await octokit.request('PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}', {
      owner: args.owner,
      repo: args.repo,
      comment_id: existingId,
      body: args.body,
    });
    return { githubCommentId: String(existingId) };
  }
  const res = await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
    owner: args.owner,
    repo: args.repo,
    issue_number: args.prNumber,
    body: args.body,
  });
  return { githubCommentId: String((res.data as { id: number | string }).id) };
}

/** Find Tently's existing review comment on the PR by its hidden marker (paginated). */
async function findExistingReviewComment(
  octokit: OctokitLike,
  args: RepoTarget & { prNumber: number; marker?: string },
): Promise<number | undefined> {
  for (let page = 1; page <= 5; page++) {
    const res = await octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', {
      owner: args.owner,
      repo: args.repo,
      issue_number: args.prNumber,
      per_page: 100,
      page,
    });
    const items = res.data as Array<{ id: number; body?: string | null }>;
    if (items.length === 0) break;
    const marker = args.marker ?? REVIEW_COMMENT_MARKER;
    const hit = items.find((c) => (c.body ?? '').includes(marker));
    if (hit) return hit.id;
    if (items.length < 100) break;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Reactions (working indicator + command acknowledgement)
// ---------------------------------------------------------------------------

/** The reaction emojis GitHub's Reactions API accepts. */
export type ReactionContent =
  | '+1'
  | '-1'
  | 'laugh'
  | 'confused'
  | 'heart'
  | 'hooray'
  | 'rocket'
  | 'eyes';

export interface AddPrReactionArgs extends RepoTarget {
  /** A PR is an issue for reactions, so this is the PR number. */
  prNumber: number;
  /** Defaults to `eyes` — the 👀 "review underway" indicator. */
  content?: ReactionContent;
}

/**
 * React on a PR (via the issue reactions endpoint — a PR *is* an issue here). Used
 * to stamp 👀 when a review starts so the author sees it's being worked, on top of
 * the in-progress Check Run. Best-effort: callers should not fail the review if
 * this throws.
 */
export async function addPrReaction(octokit: OctokitLike, args: AddPrReactionArgs): Promise<void> {
  await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/reactions', {
    owner: args.owner,
    repo: args.repo,
    issue_number: args.prNumber,
    content: args.content ?? 'eyes',
  });
}

export interface AddReviewCommentReactionArgs extends RepoTarget {
  /** The PR review-comment id to react on (the reviewer's `/tently …` reply). */
  commentId: number | string;
  content: ReactionContent;
}

/**
 * React on a PR **review comment** — used to acknowledge a reviewer's `/tently`
 * feedback command once it's been applied (e.g. 👍 for accept). Best-effort.
 */
export async function addReviewCommentReaction(
  octokit: OctokitLike,
  args: AddReviewCommentReactionArgs,
): Promise<void> {
  await octokit.request('POST /repos/{owner}/{repo}/pulls/comments/{comment_id}/reactions', {
    owner: args.owner,
    repo: args.repo,
    comment_id: Number(args.commentId),
    content: args.content,
  });
}

export interface AddIssueCommentReactionArgs extends RepoTarget {
  /** The issue/PR comment id to react on (the `@tently review` mention). */
  commentId: number | string;
  content: ReactionContent;
}

/**
 * React on an **issue comment** — the surface a manual `@tently review` mention
 * arrives on (a PR comment is an issue comment, distinct from an inline review
 * comment). Used to ack the trigger with 👀 (accepted) or 👎 (denied).
 * Best-effort: callers should not fail on a reaction error.
 */
export async function addIssueCommentReaction(
  octokit: OctokitLike,
  args: AddIssueCommentReactionArgs,
): Promise<void> {
  await octokit.request('POST /repos/{owner}/{repo}/issues/comments/{comment_id}/reactions', {
    owner: args.owner,
    repo: args.repo,
    comment_id: Number(args.commentId),
    content: args.content,
  });
}

// ---------------------------------------------------------------------------
// Pull request lookup + authorization (manual review trigger)
// ---------------------------------------------------------------------------

export interface GetPullRequestArgs extends RepoTarget {
  prNumber: number;
}

/** The PR head/base a `review-pr` job needs — not carried on an `issue_comment` payload. */
export interface PullRequestRef {
  headSha: string;
  baseRef: string;
}

/**
 * Fetch a PR's head SHA and base branch. A manual `@tently review` arrives as an
 * `issue_comment`, whose payload lacks the head/base a `review-pr` job requires,
 * so the API resolves them here before enqueuing.
 */
export async function getPullRequest(
  octokit: OctokitLike,
  args: GetPullRequestArgs,
): Promise<PullRequestRef> {
  const res = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
    owner: args.owner,
    repo: args.repo,
    pull_number: args.prNumber,
  });
  const data = res.data as { head?: { sha?: unknown }; base?: { ref?: unknown } };
  const headSha = data.head?.sha;
  const baseRef = data.base?.ref;
  if (typeof headSha !== 'string' || typeof baseRef !== 'string') {
    throw new Error(`Malformed pull request response for #${args.prNumber}`);
  }
  return { headSha, baseRef };
}

/** GitHub collaborator permission levels, most→least privileged. */
export type CollaboratorPermission = 'admin' | 'maintain' | 'write' | 'triage' | 'read' | 'none';

/** Permission levels that may trigger a manual review (push access or above). */
const REVIEW_TRIGGER_PERMISSIONS = new Set<CollaboratorPermission>(['admin', 'maintain', 'write']);

/** True when a collaborator permission is write-equivalent or above (may trigger a review). */
export function canTriggerReview(permission: CollaboratorPermission): boolean {
  return REVIEW_TRIGGER_PERMISSIONS.has(permission);
}

export interface GetCollaboratorPermissionArgs extends RepoTarget {
  username: string;
}

/**
 * Look up a user's permission level on a repo. Used to authorize a manual
 * `@tently review` mention — only write-access-or-above commenters may spend a
 * review (see {@link canTriggerReview}). An unknown/malformed response is treated
 * as `none` (deny), never an error.
 */
export async function getCollaboratorPermission(
  octokit: OctokitLike,
  args: GetCollaboratorPermissionArgs,
): Promise<CollaboratorPermission> {
  const res = await octokit.request(
    'GET /repos/{owner}/{repo}/collaborators/{username}/permission',
    { owner: args.owner, repo: args.repo, username: args.username },
  );
  const permission = (res.data as { permission?: unknown }).permission;
  return typeof permission === 'string' ? (permission as CollaboratorPermission) : 'none';
}

export interface PostIssueCommentArgs extends RepoTarget {
  /** The PR (issue) number to comment on. */
  prNumber: number;
  /** Markdown body of the comment. */
  body: string;
}

/**
 * Post a top-level PR **conversation** comment (via the issue-comments endpoint —
 * a PR is an issue here). Used by the conversational responder to reply to a
 * `@tently …` question. Returns the new comment id.
 */
export async function postIssueComment(
  octokit: OctokitLike,
  args: PostIssueCommentArgs,
): Promise<PostedComment> {
  const res = await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
    owner: args.owner,
    repo: args.repo,
    issue_number: args.prNumber,
    body: args.body,
  });
  return { githubCommentId: String((res.data as { id: number | string }).id) };
}
