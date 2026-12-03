import type { FailureKind } from '../errors/failure.js';
import type { IndexStatus } from '../indexing/types.js';

/**
 * What the dashboard may say about why a repository's index failed or lost
 * access. `repo_index_state.error` is written by the indexer: some of it is copy
 * written for customers (the limit refusal, lost access), the rest is a redacted
 * error message (`redactError`) that names our providers and internals. Only the
 * known copy passes through; anything else maps to a reason by its kind, or a
 * generic one. Pure.
 */

/** The indexer's lost-access copy (DISCONNECTED). */
export const INDEX_NO_ACCESS_REASON = 'Tently no longer has access to this repository on GitHub.';

const GENERIC_FAILURE =
  'Indexing hit an unexpected error. Retry — if it keeps failing, contact support.';
const TIMEOUT_FAILURE =
  'Indexing took longer than its time budget and was stopped. Retry, or mine fewer pull requests.';
const RATE_LIMIT_FAILURE =
  'GitHub’s rate limit for this installation ran out while indexing. Retry in a little while.';
const MODEL_FAILURE = 'The AI provider was unavailable while indexing. Retry in a few minutes.';
const ORG_KEY_FAILURE =
  'This workspace’s own OpenRouter key was rejected or ran out of credits. Update it under Workspace settings → AI provider, then retry.';
const REFUSED_FAILURE =
  'The AI provider declined some of this repository’s content. Retry with fewer pull requests, or contact support.';
const TOO_LARGE_FAILURE =
  'This repository is too large to index in one go. Retry with fewer pull requests.';
const GITHUB_FAILURE =
  'GitHub refused access while indexing. Check the Tently app still has this repository, then retry.';

/** The reason for each failure kind the indexer tags its error with. */
const REASON_BY_KIND: Record<FailureKind, string> = {
  llm_unavailable: MODEL_FAILURE,
  llm_org_key: ORG_KEY_FAILURE,
  llm_refused: REFUSED_FAILURE,
  timeout: TIMEOUT_FAILURE,
  too_large: TOO_LARGE_FAILURE,
  github_access: GITHUB_FAILURE,
  internal: GENERIC_FAILURE,
};

/**
 * The tag the indexer puts in front of a failed index's (redacted) error:
 * `classifyFailure`'s kind, so the reason doesn't depend on wording — the
 * stored message has no error name to match on.
 */
export function indexFailureText(kind: FailureKind, message: string): string {
  return `[${kind}] ${message}`;
}

const KIND_TAG = /^\[([a-z_]+)\]\s/;

/** Indexer messages written for customers: shown as they are. */
const CUSTOMER_COPY: readonly RegExp[] = [
  /^Tently no longer has access to this repository on GitHub\.$/,
  /^This workspace has indexed all \d+ repositories its plan includes\. Delete one you no longer need, or upgrade, to index this one\.$/,
];

/**
 * A user-safe reason for a FAILED or DISCONNECTED index, or null for any other
 * status (a PENDING / INDEXING / READY row carries no error).
 */
export function indexErrorReason(status: IndexStatus, error: string | null): string | null {
  if (status !== 'FAILED' && status !== 'DISCONNECTED') return null;
  const text = error?.trim() ?? '';
  if (CUSTOMER_COPY.some((re) => re.test(text))) return text;
  if (status === 'DISCONNECTED') return INDEX_NO_ACCESS_REASON;
  const kind = KIND_TAG.exec(text)?.[1];
  if (kind && kind in REASON_BY_KIND) return REASON_BY_KIND[kind as FailureKind];
  // Rows from before the tag: by the words.
  if (/timed out|JobTimeoutError/i.test(text)) return TIMEOUT_FAILURE;
  if (/rate limit/i.test(text)) return RATE_LIMIT_FAILURE;
  if (/AI_APICallError|AI_RetryError|openrouter/i.test(text)) return MODEL_FAILURE;
  return GENERIC_FAILURE;
}
