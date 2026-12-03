/**
 * What a customer is told when a job fails. The Check Run and PR comments are
 * customer-facing: they get the copy for the failure's kind (`classifyFailure`
 * in @repo/core), never the raw error, which names our providers and internals
 * and, for an AI SDK parse error, quotes model output that quotes their code.
 * The raw error goes to logs, Sentry and the usage ledger (`review_runs.error`).
 *
 * The copy never promises a retry: the handler doesn't know whether this was
 * the job's last attempt.
 */
import type { FailureKind, ReviewCheckMode } from '@repo/core';

/** Who a PR author is pointed at when something needs a person. */
const CONTACT = 'your Tently administrator';

const RETRY_HINT =
  "If it doesn't recover on its own, push a new commit or comment `@tently review`.";

/** Where a workspace owner manages the workspace's own OpenRouter key, linked when known. */
function aiProviderSettings(settingsUrl: string | undefined): string {
  const label = 'Workspace settings → AI provider';
  return settingsUrl ? `[${label}](${settingsUrl})` : label;
}

/** The workspace's own key failed: what happened, in one clause. */
const ORG_KEY_PROBLEM =
  "this workspace's OpenRouter API key was rejected, has run out of credits, or can't use the model Tently needs";

/** How to fix it. A replaced key is picked up within a minute (the worker caches it). */
function orgKeyFix(settingsUrl: string | undefined): string {
  return `A workspace owner can update or remove it in ${aiProviderSettings(settingsUrl)}; the change applies within a minute.`;
}

export interface ReviewFailureOutput {
  conclusion: 'failure' | 'neutral' | 'action_required';
  title: string;
  summary: string;
  text: string;
}

/**
 * Check Run output for a failed review. `reference` (the job id) is printed so
 * support can find the run: it is the `jobId` on the Sentry event. `checkMode`
 * is the repo's: a review that can never run must still block in `blocking`
 * mode — GitHub counts `neutral` as passing, which would wave an oversized PR
 * through a required check with no review at all.
 */
export function reviewFailureOutput(
  kind: FailureKind,
  opts: { reference: string; checkMode: ReviewCheckMode; settingsUrl?: string },
): ReviewFailureOutput {
  const footer = `\n\nReference: \`${opts.reference}\` — include it if you contact ${CONTACT}.`;
  const failed = (summary: string, text: string): ReviewFailureOutput => ({
    conclusion: 'failure',
    title: 'Tently review failed',
    summary,
    text: text + footer,
  });

  switch (kind) {
    case 'llm_unavailable':
      return failed(
        "Tently couldn't reach its AI provider, so this review didn't finish.",
        `This is on our side and we've been alerted. ${RETRY_HINT}`,
      );
    case 'llm_org_key':
      return failed(
        `This review didn't run: ${ORG_KEY_PROBLEM}.`,
        `This workspace reviews pull requests with its own OpenRouter key. ${orgKeyFix(opts.settingsUrl)} Then comment \`@tently review\` to run this review.`,
      );
    case 'llm_refused':
      return failed(
        "The AI provider's moderation declined this pull request's content.",
        `Running it again won't change that. If you think it's a mistake, contact ${CONTACT}.`,
      );
    case 'timeout':
      return failed(
        'The review ran out of time and was stopped.',
        `Very large or complex pull requests can take longer than a review is allowed; splitting the PR into smaller ones helps. ${RETRY_HINT}`,
      );
    case 'too_large': {
      const blocking = opts.checkMode === 'blocking';
      return {
        conclusion: blocking ? 'action_required' : 'neutral',
        title: 'Tently review skipped — too large',
        summary: 'This pull request or its repository is too large for Tently to review.',
        text: `${
          blocking
            ? "This repository's Tently check blocks merging, so it stays blocked until the PR is split into smaller ones (or the check is bypassed). "
            : ''
        }Smaller pull requests fit in a review — splitting this one lets Tently review the parts. If the repository itself is very large, contact ${CONTACT}.${footer}`,
      };
    }
    case 'github_access':
      return failed(
        "Tently couldn't access this repository or pull request on GitHub.",
        `Check that the Tently GitHub App is still installed and can access this repository. ${RETRY_HINT}`,
      );
    case 'internal':
      return failed(
        "Something went wrong on our side, so this review didn't finish.",
        `We've been alerted. ${RETRY_HINT}`,
      );
  }
}

/**
 * Reply to an `@tently` mention the model couldn't process, for failures a
 * retry can't fix and the commenter can act on (or should know about). Null for
 * anything else — a provider outage included: the job fails and pg-boss
 * retries it, so a short outage still ends in an answer.
 */
export function mentionFailureReply(kind: FailureKind, settingsUrl?: string): string | null {
  if (kind === 'llm_org_key') {
    return `Sorry, I couldn't process this mention: ${ORG_KEY_PROBLEM}. ${orgKeyFix(settingsUrl)}`;
  }
  if (kind === 'llm_refused') {
    return "Sorry, I couldn't process this mention: the AI provider's moderation declined its content.";
  }
  return null;
}
