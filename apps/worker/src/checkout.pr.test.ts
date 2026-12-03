/**
 * Real-git acceptance test for `createPrCheckout`: proves the diff baseline is
 * the merge-base (the PR's branch point) and not the base branch's current
 * tip. If the base branch moves after the PR branched, diffing against the
 * tip would attribute unrelated upstream commits to the PR — this is exactly
 * the bug Task 1 fixes.
 *
 * Uses the real `git` binary against a local "origin" repo built with
 * `execFile`. Skips gracefully if `git` isn't on PATH.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { GitHubApp } from '@repo/github';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrCheckout } from './checkout.js';

const execFileAsync = promisify(execFile);

let gitAvailable = true;
beforeAll(async () => {
  try {
    await execFileAsync('git', ['--version']);
  } catch {
    gitAvailable = false;
  }
});

/** Run a git command in `cwd` and return trimmed stdout. */
async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd });
  return stdout.trim();
}

describe('createPrCheckout (real git, local origin)', () => {
  const dirs: string[] = [];

  afterAll(async () => {
    for (const d of dirs) await rm(d, { recursive: true, force: true });
  });

  it('resolves the diff baseline to the merge-base, not the moved base tip', async () => {
    if (!gitAvailable) {
      console.warn('[checkout.pr.test] git not available — skipping real-git acceptance test');
      return;
    }

    const origin = await mkdtemp(join(tmpdir(), 'tently-pr-origin-'));
    dirs.push(origin);

    await git(origin, ['init', '--quiet']);
    await git(origin, ['checkout', '-b', 'main', '--quiet']);
    await git(origin, ['config', 'user.email', 'test@example.com']);
    await git(origin, ['config', 'user.name', 'Tently Test']);
    await git(origin, ['config', 'commit.gpgsign', 'false']);

    // Commit A on main — the PR's branch point.
    await writeAndCommit(origin, 'file.txt', 'a\n', 'A: branch point');
    const shaA = await git(origin, ['rev-parse', 'HEAD']);

    // PR head: from A, add commit C on a side branch, published as refs/pull/7/head.
    await git(origin, ['checkout', '-b', 'pr-7', '--quiet']);
    await writeAndCommit(origin, 'file.txt', 'a\nc\n', 'C: PR head');
    const shaC = await git(origin, ['rev-parse', 'HEAD']);
    await git(origin, ['update-ref', 'refs/pull/7/head', shaC]);

    // Advance main past the branch point — its tip is now B, not A.
    await git(origin, ['checkout', 'main', '--quiet']);
    await writeAndCommit(origin, 'other.txt', 'b\n', 'B: main advances after the PR branched');
    const shaB = await git(origin, ['rev-parse', 'HEAD']);

    expect(shaA).not.toBe(shaB);
    expect(shaA).not.toBe(shaC);

    const fakeApp = {
      getInstallationToken: async () => ({
        token: 'fake-token',
        expiresAt: null,
        httpsUrl: () => origin,
        authHeader: 'Basic ***',
      }),
    } as unknown as GitHubApp;

    const prCheckout = createPrCheckout(fakeApp, {
      // Real git via the default runner; skip the on-disk walk (irrelevant here).
      measureDir: async () => 0,
    });

    const handle = await prCheckout(1, 'acme/widgets', { prNumber: 7, baseRef: 'main' });
    try {
      expect(handle.headSha).toBe(shaC);
      expect(handle.mergeBase).toBe(shaA);
      expect(handle.mergeBase).not.toBe(shaB);
    } finally {
      await handle.cleanup();
    }
  });
});

async function writeAndCommit(
  repoDir: string,
  file: string,
  contents: string,
  message: string,
): Promise<void> {
  await writeFile(join(repoDir, file), contents);
  await git(repoDir, ['add', file]);
  await git(repoDir, ['commit', '--quiet', '-m', message]);
}
