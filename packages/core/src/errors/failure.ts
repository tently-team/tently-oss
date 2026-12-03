/**
 * What went wrong, in terms a customer can be told. Raw error text never goes
 * to a customer: it names our providers and internals, and an AI SDK parse error
 * quotes the model's output (which quotes customer code). Callers classify the
 * error, show the copy for its kind, and keep the raw text for logs, Sentry and
 * the admin console.
 *
 * Classification is structural (error `name`, `statusCode`/`status`), not by
 * `instanceof`, so it holds across package copies and needs no provider SDK.
 * Pure.
 */

export type FailureKind =
  /** Our model provider failed: our key's credits, auth, rate limit, or an outage. */
  | 'llm_unavailable'
  /**
   * The workspace's own OpenRouter key (BYOK) was rejected, ran out of credits,
   * or can't use the model we need (no endpoint for it under its settings).
   */
  | 'llm_org_key'
  /** The provider's moderation flagged the input: the same input fails again. */
  | 'llm_refused'
  /** The work outran its time budget. */
  | 'timeout'
  /** The PR or repository is bigger than a review can take on. */
  | 'too_large'
  /** GitHub refused us the repository or pull request. */
  | 'github_access'
  /** Anything else — our fault, details are in the logs and Sentry. */
  | 'internal';

export interface ClassifiedFailure {
  kind: FailureKind;
  /** Whether running the same job again could succeed without anyone changing anything. */
  retryable: boolean;
}

/**
 * What a customer is told when the workspace's own key fails, on surfaces with
 * no link to give (the API). The worker's Check Run links the settings page.
 */
export const ORG_KEY_FAILURE_MESSAGE =
  "This workspace's OpenRouter API key was rejected, has run out of credits, or can't use the model Tently needs. A workspace owner can update or remove it in Workspace settings → AI provider; the change applies within a minute.";

/** What a customer is told when the provider's moderation refuses the content. */
export const LLM_REFUSED_MESSAGE = "The AI provider's moderation declined this content.";

/** Whose model key a call used: ours or the workspace's own (BYOK). */
export type LlmKeySource = 'platform' | 'org';

const KEY_SOURCE_PROP = 'llmKeySource';

/**
 * Record on a failed model call's error whose key it used, so a BYOK key
 * problem is told apart from ours. `@repo/llm`'s cost middleware calls this.
 */
export function markLlmKeySource(err: unknown, source: LlmKeySource): void {
  if (err === null || typeof err !== 'object') return;
  try {
    (err as Record<string, unknown>)[KEY_SOURCE_PROP] = source;
  } catch {
    // A frozen error just stays unmarked (treated as the platform key).
  }
}

/** Errors that mean the input is too big to ever succeed. */
const TOO_LARGE = new Set(['ContextBudgetExceeded', 'RepoTooLargeError']);

/** Model-call statuses that mean the key itself is the problem. */
const KEY_STATUSES = new Set([401, 402, 403]);

/** How OpenRouter words a moderation refusal (a 403 that isn't about the key). */
const MODERATION = /moderation|flagged/i;

/** How far down `cause` / `lastError` / `errors` chains the walk goes. */
const MAX_CHAIN = 8;

type ErrorLike = Record<string, unknown>;

/** `err` and the errors it wraps, outermost first. */
function chain(err: unknown): ErrorLike[] {
  const out: ErrorLike[] = [];
  const queue: unknown[] = [err];
  while (queue.length > 0 && out.length < MAX_CHAIN) {
    const next = queue.shift();
    if (next === null || typeof next !== 'object' || out.includes(next as ErrorLike)) continue;
    const e = next as ErrorLike;
    out.push(e);
    queue.push(e.cause, e.lastError);
    if (Array.isArray(e.errors)) queue.push(...e.errors);
  }
  return out;
}

function classifyOne(e: ErrorLike): ClassifiedFailure | null {
  const name = typeof e.name === 'string' ? e.name : '';
  if (TOO_LARGE.has(name)) return { kind: 'too_large', retryable: false };
  if (name === 'JobTimeoutError') return { kind: 'timeout', retryable: true };

  // AI SDK provider errors (`AI_APICallError`, `AI_LoadAPIKeyError`, …). A call
  // with no HTTP status never reached the provider (network): unavailable.
  if (name === 'AI_APICallError' || name === 'AI_LoadAPIKeyError') {
    const status = typeof e.statusCode === 'number' ? e.statusCode : null;
    const message = typeof e.message === 'string' ? e.message : '';
    const orgKey = e[KEY_SOURCE_PROP] === 'org';
    // OpenRouter's 403 is also "input flagged by moderation" — not a key problem.
    if (status === 403 && MODERATION.test(message))
      return { kind: 'llm_refused', retryable: false };
    if (status !== null && KEY_STATUSES.has(status) && orgKey) {
      return { kind: 'llm_org_key', retryable: false };
    }
    // 404 "No endpoints found": the key's account can't route to our model.
    if (status === 404) {
      return orgKey
        ? { kind: 'llm_org_key', retryable: false }
        : { kind: 'llm_unavailable', retryable: true };
    }
    if (status === null || KEY_STATUSES.has(status) || status === 408 || status === 429) {
      return { kind: 'llm_unavailable', retryable: true };
    }
    if (status >= 500) return { kind: 'llm_unavailable', retryable: true };
    return null; // a 400 is a bad request we built: internal
  }

  // Octokit's `HttpError` (status, not statusCode). A rate limit is a 403/429
  // too, but it isn't a refusal: ours to wait out, so `internal` (retryable).
  if (name === 'HttpError' && typeof e.status === 'number') {
    const message = typeof e.message === 'string' ? e.message : '';
    if ((e.status === 403 || e.status === 429) && /rate limit/i.test(message)) {
      return { kind: 'internal', retryable: true };
    }
    if ([401, 403, 404].includes(e.status)) return { kind: 'github_access', retryable: true };
  }
  return null;
}

/** Classify `err`: the first error in its chain that says what went wrong wins. */
export function classifyFailure(err: unknown): ClassifiedFailure {
  for (const e of chain(err)) {
    const hit = classifyOne(e);
    if (hit) return hit;
  }
  return { kind: 'internal', retryable: true };
}
