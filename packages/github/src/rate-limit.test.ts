import { describe, expect, it, vi } from 'vitest';
import { githubRateLimitResetAt, octokitFor, retryShortRateLimit } from './rate-limit.js';

const NOW = Date.parse('2026-10-18T08:06:00Z');

describe('githubRateLimitResetAt', () => {
  it('reads retry-after (secondary limits)', () => {
    const err = {
      status: 403,
      message: 'secondary rate limit',
      response: { headers: { 'retry-after': '30' } },
    };
    expect(githubRateLimitResetAt(err, NOW)?.getTime()).toBe(NOW + 30_000);
  });

  it('reads x-ratelimit-reset when the hourly budget is spent', () => {
    const reset = NOW / 1000 + 1_800;
    const err = {
      status: 403,
      message: 'API rate limit exceeded for installation ID 172622244.',
      response: { headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } },
    };
    expect(githubRateLimitResetAt(err, NOW)?.getTime()).toBe(reset * 1000);
  });

  it('falls back to a minute for a rate-limit message without headers', () => {
    const err = { status: 429, message: 'API rate limit exceeded', response: { headers: {} } };
    expect(githubRateLimitResetAt(err, NOW)?.getTime()).toBe(NOW + 60_000);
  });

  it('is null for anything that is not a rate limit', () => {
    expect(
      githubRateLimitResetAt(
        {
          status: 403,
          message: 'Resource not accessible by integration',
          response: { headers: {} },
        },
        NOW,
      ),
    ).toBeNull();
    expect(githubRateLimitResetAt({ status: 404, message: 'Not Found' }, NOW)).toBeNull();
    expect(githubRateLimitResetAt(new Error('boom'), NOW)).toBeNull();
    expect(githubRateLimitResetAt(null, NOW)).toBeNull();
  });
});

describe('retryShortRateLimit', () => {
  it('rides out short waits a couple of times, fails fast on long ones', () => {
    expect(retryShortRateLimit(30, 0)).toBe(true);
    expect(retryShortRateLimit(30, 1)).toBe(true);
    expect(retryShortRateLimit(30, 2)).toBe(false);
    expect(retryShortRateLimit(1_800, 0)).toBe(false);
  });
});

/** An Octokit under `policy` whose transport replies with `responses` in order (then 200s). */
function octokitReplying(
  policy: 'patient' | 'fail-fast',
  responses: Array<{ status: number; headers?: Record<string, string>; body?: unknown }>,
) {
  const fetch = vi.fn(async () => {
    const next = responses.shift() ?? { status: 200, body: { ok: true } };
    return new Response(JSON.stringify(next.body ?? { message: 'API rate limit exceeded' }), {
      status: next.status,
      headers: { 'content-type': 'application/json', ...next.headers },
    });
  });
  const sleeps: number[] = [];
  const sleep = vi.fn(async (ms: number) => {
    sleeps.push(ms);
  });
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const Client = octokitFor(policy, { sleep });
  return { octokit: new Client({ request: { fetch }, log }), fetch, sleeps, log };
}

const SECONDARY = { message: 'You have exceeded a secondary rate limit.' };
const get = (o: { request: (route: string, params: object) => Promise<unknown> }) =>
  o.request('GET /repos/{owner}/{repo}', { owner: 'a', repo: 'b' });

describe('patient requests', () => {
  it("waits out GitHub's usual 60s secondary limit, a second past it", async () => {
    const { octokit, fetch, sleeps } = octokitReplying('patient', [
      { status: 403, headers: { 'retry-after': '60' }, body: SECONDARY },
    ]);
    await get(octokit);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([61_000]);
  });

  it('waits out a secondary limit with no header (assumed 60s), 429 too', async () => {
    const { octokit, fetch } = octokitReplying('patient', [
      { status: 403, body: SECONDARY },
      { status: 429, headers: { 'retry-after': '60' }, body: SECONDARY },
    ]);
    await get(octokit);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('gives up after two inline waits', async () => {
    const { octokit, fetch } = octokitReplying('patient', [
      { status: 403, headers: { 'retry-after': '5' }, body: SECONDARY },
      { status: 403, headers: { 'retry-after': '5' }, body: SECONDARY },
      { status: 403, headers: { 'retry-after': '5' }, body: SECONDARY },
    ]);
    await expect(get(octokit)).rejects.toMatchObject({ status: 403 });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('fails fast, with the reset readable, when the hourly budget is spent', async () => {
    const reset = Math.floor(Date.now() / 1000) + 1_800;
    const { octokit, fetch, sleeps, log } = octokitReplying('patient', [
      {
        status: 403,
        headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) },
        body: { message: 'API rate limit exceeded for installation ID 1.' },
      },
    ]);
    const err = await get(octokit).catch((e: unknown) => e);
    expect(fetch).toHaveBeenCalledOnce();
    expect(sleeps).toEqual([]);
    expect(githubRateLimitResetAt(err)?.getTime()).toBe(reset * 1000);
    expect(log.warn).toHaveBeenCalledWith(expect.stringMatching(/failing fast/));
  });

  it('leaves a real 403 alone', async () => {
    const { octokit, fetch } = octokitReplying('patient', [
      { status: 403, body: { message: 'Resource not accessible by integration' } },
    ]);
    await expect(get(octokit)).rejects.toMatchObject({ status: 403 });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('retries a read that hit a 5xx, but never a write', async () => {
    const read = octokitReplying('patient', [{ status: 502, body: { message: 'Bad gateway' } }]);
    await get(read.octokit);
    expect(read.fetch).toHaveBeenCalledTimes(2);

    const write = octokitReplying('patient', [{ status: 502, body: { message: 'Bad gateway' } }]);
    await expect(
      write.octokit.request('POST /repos/{owner}/{repo}/check-runs', {
        owner: 'a',
        repo: 'b',
        name: 'Tently',
        head_sha: 'abc',
      }),
    ).rejects.toMatchObject({ status: 502 });
    expect(write.fetch).toHaveBeenCalledOnce();
  });
});

describe('fail-fast requests (the API: a webhook delivery has 10s)', () => {
  it('runs every request once — rate limited or 5xx', async () => {
    const limited = octokitReplying('fail-fast', [
      { status: 403, headers: { 'retry-after': '1' }, body: SECONDARY },
    ]);
    await expect(get(limited.octokit)).rejects.toMatchObject({ status: 403 });
    expect(limited.fetch).toHaveBeenCalledOnce();

    const flaky = octokitReplying('fail-fast', [{ status: 502, body: { message: 'Bad gateway' } }]);
    await expect(get(flaky.octokit)).rejects.toMatchObject({ status: 502 });
    expect(flaky.fetch).toHaveBeenCalledOnce();
  });
});
