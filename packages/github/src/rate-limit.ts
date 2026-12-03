/**
 * GitHub rate limits and transient failures. An installation gets a fixed
 * hourly request budget (5,000+), plus secondary limits on bursts. Two request
 * policies, picked per process when the App is built (`createGitHubApp`):
 *
 * - **`patient`** (the worker, whose jobs have minutes to spare):
 *   - a rate limit whose wait is at most {@link MAX_INLINE_WAIT_S} seconds
 *     (GitHub's usual secondary-limit answer is `retry-after: 60`) is waited
 *     out inline and retried, up to {@link MAX_INLINE_RETRIES} times;
 *   - a longer wait fails fast — a spent hourly budget can take up to an hour
 *     to reset, past any job's budget — and the job decides what to do with
 *     {@link githubRateLimitResetAt} (the indexer re-queues itself);
 *   - a 5xx or network failure on a **read** (GET/HEAD) is retried a few times
 *     with backoff. Writes are not: a 502 can arrive after GitHub created the
 *     check run or comment, and a retry would post it twice.
 * - **`fail-fast`** (the API): every request runs once. A webhook delivery has
 *   10 seconds; waiting there only turns a rate limit into a timed-out delivery.
 *
 * Not `@octokit/plugin-throttling` (or `plugin-retry`): throttling's queues are
 * module-wide under one id, so every installation in a process would share one
 * (10 concurrent requests, writes 1/s), and retry retries writes.
 */
import { Octokit } from 'octokit';

/** Longest wait (as GitHub states it) a request sits through inline. */
export const MAX_INLINE_WAIT_S = 60;
/** Inline rate-limit retries per request. */
export const MAX_INLINE_RETRIES = 2;
/** Retries of a read that failed with a 5xx or never got a response. */
export const MAX_READ_RETRIES = 3;

/** Retry when GitHub's stated wait is short; otherwise let the request fail fast. */
export function retryShortRateLimit(waitS: number, retryCount: number): boolean {
  return waitS <= MAX_INLINE_WAIT_S && retryCount < MAX_INLINE_RETRIES;
}

/** Wait assumed when GitHub says "rate limit" without saying for how long. */
const UNKNOWN_RESET_S = 60;

/**
 * When `err` is a GitHub rate-limit response, the time the limit lifts; null
 * for any other error. Reads `retry-after`, then `x-ratelimit-reset` (with
 * `x-ratelimit-remaining: 0`), then falls back to a minute for a 403/429 whose
 * message says "rate limit".
 */
export function githubRateLimitResetAt(err: unknown, now: number = Date.now()): Date | null {
  if (err === null || typeof err !== 'object') return null;
  const e = err as {
    status?: unknown;
    message?: unknown;
    response?: { headers?: Record<string, string | number | undefined> };
  };
  if (e.status !== 403 && e.status !== 429) return null;
  const headers = e.response?.headers ?? {};

  const retryAfter = Number(headers['retry-after']);
  if (headers['retry-after'] !== undefined && Number.isFinite(retryAfter) && retryAfter >= 0) {
    return new Date(now + retryAfter * 1000);
  }

  const reset = Number(headers['x-ratelimit-reset']);
  if (String(headers['x-ratelimit-remaining']) === '0' && Number.isFinite(reset)) {
    return new Date(Math.max(now, reset * 1000));
  }

  const message = typeof e.message === 'string' ? e.message : '';
  if (/rate limit/i.test(message)) return new Date(now + UNKNOWN_RESET_S * 1000);
  return null;
}

/** A read worth retrying: a 5xx, or no HTTP response at all (network). */
function isTransientReadFailure(err: unknown, method: string): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false;
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status !== 'number' || status >= 500;
}

/** The Octokit a plugin receives (the core client, before other plugins' extras). */
type PluginOctokit = Parameters<Parameters<typeof Octokit.plugin>[0]>[0];

export interface PatientRequestOptions {
  /** Injected in tests; defaults to a real timer. */
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The `patient` policy as an Octokit plugin. */
export function patientRequestPlugin(opts: PatientRequestOptions = {}) {
  const sleep = opts.sleep ?? realSleep;
  return (octokit: PluginOctokit): void => {
    octokit.hook.wrap('request', async (request, options) => {
      const method = String(options.method).toUpperCase();
      const route = `${method} ${String(options.url)}`;
      for (let limited = 0, failed = 0; ; ) {
        try {
          return await request(options);
        } catch (err) {
          const resetAt = githubRateLimitResetAt(err);
          if (resetAt) {
            // Compare GitHub's stated wait with the cap; the extra second (retry
            // just *after* the reset, as GitHub asks) goes only on the sleep.
            const waitS = Math.max(0, Math.ceil((resetAt.getTime() - Date.now()) / 1000));
            const retry = retryShortRateLimit(waitS, limited);
            octokit.log.warn(
              `GitHub rate limit on ${route}: ${
                retry ? `retrying in ${waitS + 1}s` : `resets in ${waitS}s, failing fast`
              }`,
            );
            if (!retry) throw err;
            limited++;
            await sleep((waitS + 1) * 1000);
            continue;
          }
          if (isTransientReadFailure(err, method) && failed < MAX_READ_RETRIES) {
            failed++;
            octokit.log.warn(`GitHub ${route} failed; retry ${failed}/${MAX_READ_RETRIES}`);
            await sleep(failed * failed * 1000);
            continue;
          }
          throw err;
        }
      }
    });
  };
}

/** How an App's requests behave on rate limits and transient failures (see above). */
export type GitHubRequestPolicy = 'patient' | 'fail-fast';

/** The Octokit for a request policy. Throttling and retry plugins are off in both. */
export function octokitFor(
  policy: GitHubRequestPolicy,
  opts: PatientRequestOptions = {},
): typeof Octokit {
  const base = policy === 'patient' ? Octokit.plugin(patientRequestPlugin(opts)) : Octokit;
  return base.defaults({ throttle: { enabled: false }, retry: { enabled: false } });
}
