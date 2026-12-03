/**
 * Gated integration test for the real checkout helper — exercises actual `git`
 * against a local bare repo (no GitHub, no network). Lives under `test/` so it
 * runs only via `test:integration`, never in the default unit lane.
 *
 * It fakes just the token-minting seam of the GitHub App (pointing `httpsUrl` at
 * a local `file://` bare repo) and asserts the helper shallow-fetches the ref,
 * resolves the head SHA, and that `cleanup` removes the checkout.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { GitHubApp } from '@repo/github';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCheckout } from '../src/checkout.js';

const exec = promisify(execFile);

let bareUrl: string;
let headSha: string;
const scratch: string[] = [];

beforeAll(async () => {
  const work = await mkdtemp(join(tmpdir(), 'tently-git-work-'));
  const bare = await mkdtemp(join(tmpdir(), 'tently-git-bare-'));
  scratch.push(work, bare);

  const git = (args: string[], cwd: string) => exec('git', args, { cwd });
  await exec('git', ['init', '--bare', '--initial-branch', 'main', bare]);
  // Allow fetching an arbitrary commit SHA (the review-pr path); GitHub enables
  // this server-side, a plain local bare repo does not by default.
  await exec('git', ['config', 'uploadpack.allowAnySHA1InWant', 'true'], { cwd: bare });

  await git(['init', '--initial-branch', 'main'], work);
  await git(['config', 'user.email', 'test@example.com'], work);
  await git(['config', 'user.name', 'Test'], work);
  await writeFile(join(work, 'file.txt'), 'hello\n');
  await git(['add', '.'], work);
  await git(['commit', '-m', 'initial'], work);
  await git(['remote', 'add', 'origin', bare], work);
  await git(['push', 'origin', 'main'], work);
  const { stdout } = await git(['rev-parse', 'HEAD'], work);
  headSha = stdout.trim();
  bareUrl = `file://${bare}`;
}, 30_000);

afterAll(async () => {
  for (const d of scratch) await rm(d, { recursive: true, force: true });
});

/** A minimal GitHubApp whose token minting yields the local bare repo URL. */
function localApp(): GitHubApp {
  return {
    app: {} as GitHubApp['app'],
    getInstallationOctokit: async () => {
      throw new Error('not used');
    },
    getInstallationToken: async () => ({
      token: 'x',
      expiresAt: null,
      httpsUrl: () => bareUrl,
      authHeader: 'Basic ***',
    }),
  };
}

describe('createCheckout (integration)', () => {
  it('shallow-fetches a branch, resolves the SHA, and cleans up', async () => {
    const checkout = createCheckout(localApp());
    const handle = await checkout(1, 'acme/widgets', 'main');

    expect(existsSync(handle.dir)).toBe(true);
    expect(handle.headSha).toBe(headSha);
    expect((await readFile(join(handle.dir, 'file.txt'), 'utf8')).trim()).toBe('hello');

    await handle.cleanup();
    expect(existsSync(handle.dir)).toBe(false);
  }, 30_000);

  it('checks out a raw commit SHA (the review-pr path)', async () => {
    const checkout = createCheckout(localApp());
    const handle = await checkout(1, 'acme/widgets', headSha);
    expect(handle.headSha).toBe(headSha);
    await handle.cleanup();
  }, 30_000);
});
