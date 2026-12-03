import { describe, expect, it } from 'vitest';
import { ContextBudgetExceeded } from '../reviewer/context-budget.js';
import { classifyFailure, markLlmKeySource } from './failure.js';

/** An AI SDK `APICallError` as the provider throws it (name + statusCode). */
function apiCallError(statusCode: number | undefined, message = 'provider said no'): Error {
  return Object.assign(new Error(message), { name: 'AI_APICallError', statusCode });
}

/** `generateText` wraps a retryable failure: `AI_RetryError` with `lastError` and `errors`. */
function retryError(last: Error): Error {
  return Object.assign(new Error(`Failed after 3 attempts. Last error: ${last.message}`), {
    name: 'AI_RetryError',
    lastError: last,
    errors: [last, last, last],
  });
}

describe('classifyFailure', () => {
  it('blames our provider for a platform-key 401/402/403', () => {
    for (const status of [401, 402, 403]) {
      expect(classifyFailure(apiCallError(status))).toEqual({
        kind: 'llm_unavailable',
        retryable: true,
      });
    }
  });

  it("blames the workspace's own key when the failed call used it", () => {
    const err = apiCallError(402, 'Insufficient credits');
    markLlmKeySource(err, 'org');
    expect(classifyFailure(err)).toEqual({ kind: 'llm_org_key', retryable: false });
  });

  it('treats rate limits, outages and network failures as unavailable', () => {
    expect(classifyFailure(retryError(apiCallError(429))).kind).toBe('llm_unavailable');
    expect(classifyFailure(retryError(apiCallError(503))).kind).toBe('llm_unavailable');
    expect(classifyFailure(apiCallError(undefined, 'fetch failed')).kind).toBe('llm_unavailable');
  });

  it('finds the provider error under wrappers and causes', () => {
    const inner = apiCallError(402);
    markLlmKeySource(inner, 'org');
    const wrapped = new Error('synthesize failed', { cause: retryError(inner) });
    expect(classifyFailure(wrapped).kind).toBe('llm_org_key');
  });

  it("doesn't blame the key for a moderation refusal, and doesn't retry it", () => {
    for (const keySource of ['org', 'platform'] as const) {
      const err = apiCallError(
        403,
        'anthropic/claude-sonnet-5.5 requires moderation. Your input was flagged.',
      );
      markLlmKeySource(err, keySource);
      expect(classifyFailure(err)).toEqual({ kind: 'llm_refused', retryable: false });
    }
  });

  it("treats 'no endpoints' as the workspace key's problem, or ours to fix", () => {
    const org = apiCallError(404, 'No endpoints found matching your data policy');
    markLlmKeySource(org, 'org');
    expect(classifyFailure(org)).toEqual({ kind: 'llm_org_key', retryable: false });
    expect(classifyFailure(apiCallError(404, 'No endpoints found')).kind).toBe('llm_unavailable');
  });

  it('calls a 400 from the provider internal (a request we built)', () => {
    expect(classifyFailure(apiCallError(400)).kind).toBe('internal');
  });

  it('knows too-large inputs are not worth retrying', () => {
    const budget = new ContextBudgetExceeded({
      estimatedInputTokens: 900_000,
      maxOutputTokens: 8_000,
      contextLimit: 200_000,
      budgetFraction: 0.8,
    });
    expect(classifyFailure(budget)).toEqual({ kind: 'too_large', retryable: false });
    const repo = Object.assign(new Error('over the cap'), { name: 'RepoTooLargeError' });
    expect(classifyFailure(repo)).toEqual({ kind: 'too_large', retryable: false });
  });

  it('recognizes timeouts and GitHub access errors', () => {
    const timeout = Object.assign(new Error('job exceeded'), { name: 'JobTimeoutError' });
    expect(classifyFailure(timeout).kind).toBe('timeout');
    for (const status of [401, 403, 404]) {
      const http = Object.assign(new Error('Not Found'), { name: 'HttpError', status });
      expect(classifyFailure(http).kind).toBe('github_access');
    }
    const serverError = Object.assign(new Error('Bad gateway'), { name: 'HttpError', status: 502 });
    expect(classifyFailure(serverError).kind).toBe('internal');
    // A rate limit is a 403 too, but not a refusal: never "couldn't access".
    const limited = Object.assign(
      new Error('API rate limit exceeded for installation ID 172622244.'),
      { name: 'HttpError', status: 403 },
    );
    expect(classifyFailure(limited)).toEqual({ kind: 'internal', retryable: true });
  });

  it('falls back to internal for anything else, including non-errors and cycles', () => {
    expect(classifyFailure(new Error('Invalid `prisma.x()` invocation'))).toEqual({
      kind: 'internal',
      retryable: true,
    });
    expect(classifyFailure('a string').kind).toBe('internal');
    expect(classifyFailure(undefined).kind).toBe('internal');
    const loop: Error & { cause?: unknown } = new Error('loop');
    loop.cause = loop;
    expect(classifyFailure(loop).kind).toBe('internal');
  });
});
