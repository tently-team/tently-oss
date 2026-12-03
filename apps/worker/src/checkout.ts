/**
 * Ephemeral checkout — the "clone with a short-lived token, delete after" step
 * every source-touching handler depends on (CLAUDE.md §6: source is never
 * persisted). This is the real implementation; handlers take `Checkout`
 * *injected* so unit tests hand them a pre-populated temp dir instead of
 * cloning over the network.
 *
 * We mint an installation token via `@repo/github`, shallow-fetch a single ref
 * into an `mkdtemp` directory, and hand back a `cleanup` that `rm -rf`s it. We
 * fetch-by-ref (`git fetch --depth 1 origin <ref>`) rather than
 * `git clone --branch <ref>` because the review path checks out a raw commit
 * SHA (`headSha`), which `--branch` rejects — fetch-by-ref works for a branch,
 * tag, or SHA (GitHub serves arbitrary reachable SHAs).
 *
 * Resource guards (a hostile or merely enormous repo must not run up unbounded
 * clone/graph compute):
 * - an overall wall-clock timeout across the whole clone (via an `AbortController`
 *   whose signal kills any in-flight git child), on top of the per-command timeout;
 * - a repo-size cap measured on disk after the fetch — over the cap aborts and
 *   cleans up rather than handing a giant tree to the code graph.
 * Both the git runner and the size measurer are injectable so the guards are
 * unit-testable without real git or a real large repo.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { GitHubApp } from '@repo/github';

const execFileAsync = promisify(execFile);

/** Per-git-command timeout. A shallow fetch of a large repo can be slow. */
const GIT_TIMEOUT_MS = 180_000;

/** Overall wall-clock budget for the whole clone (all git steps together). */
export const DEFAULT_CHECKOUT_TIMEOUT_MS = 300_000;

/** On-disk size cap for a checkout; larger aborts + cleans up. ~2 GiB. */
export const DEFAULT_MAX_CHECKOUT_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * A repository or checkout over a size cap. Never worth retrying: the review
 * reports it as too large (`classifyFailure` → `too_large`) and stops.
 */
export class RepoTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RepoTooLargeError';
  }
}

/** A checked-out repo on disk. `cleanup` removes it — always call it (in `finally`). */
export interface CheckoutHandle {
  /** Absolute path to the checkout root. */
  dir: string;
  /** The resolved commit SHA at the checked-out ref. */
  headSha: string;
  /** Remove the temp directory. Idempotent; never throws. */
  cleanup: () => Promise<void>;
}

/**
 * Clone `fullName` at `ref` into a fresh temp dir using a short-lived
 * installation token. Injected into handlers so tests can substitute a fake.
 */
export type Checkout = (
  installationId: number,
  fullName: string,
  ref: string,
) => Promise<CheckoutHandle>;

/**
 * A PR checkout handle: everything {@link CheckoutHandle} has, plus the
 * merge-base of the PR head and its base branch — the correct diff baseline.
 */
export interface PrCheckoutHandle extends CheckoutHandle {
  /** Merge-base of `baseRef` and the PR head — the diff baseline. */
  mergeBase: string;
}

/**
 * Clone a PR's head commit alongside its base branch and resolve their
 * merge-base, so the review diffs against the branch point rather than
 * whatever the base branch has advanced to since. Injected into the
 * review-pr handler so tests can substitute a fake.
 */
export type PrCheckout = (
  installationId: number,
  fullName: string,
  args: { prNumber: number; baseRef: string },
) => Promise<PrCheckoutHandle>;

/** Options a git step runs under; `signal` enforces the overall timeout. */
export interface GitRunOptions {
  cwd: string;
  timeoutMs: number;
  signal: AbortSignal;
  /**
   * Extra environment for this git invocation — carries the install token as an
   * `http.extraHeader` (via `GIT_CONFIG_*`) so the secret never appears in argv
   * or `.git/config`. Merged over `process.env` by the runner.
   */
  env?: NodeJS.ProcessEnv;
}

/** Run one git invocation. Injectable so the guards are testable without git. */
export type GitRunner = (args: string[], opts: GitRunOptions) => Promise<{ stdout: string }>;

/** Measure the on-disk size of `dir`, short-circuiting once it exceeds `cap`. */
export type DirSizer = (dir: string, cap: number) => Promise<number>;

/**
 * Look up a repo's size (bytes) from the GitHub API before cloning, or null when
 * unknown. Lets the checkout refuse a pathologically huge repo up front instead
 * of downloading it first (audit M3).
 */
export type RepoSizeFetcher = (installationId: number, fullName: string) => Promise<number | null>;

/**
 * Up-front size ceiling checked against the GitHub-reported repo size, ~10 GiB.
 * Deliberately far above {@link DEFAULT_MAX_CHECKOUT_BYTES}: the API size includes
 * full history/packfiles, while our real cap is on the shallow *working tree*, so
 * a low ceiling here would false-reject a small-tree/big-history repo. This gate
 * only stops the extreme case early; the precise on-disk cap still enforces the
 * working-tree limit after the (shallow/blobless) fetch.
 */
export const DEFAULT_MAX_REPO_API_BYTES = 10 * 1024 * 1024 * 1024;

export interface CheckoutOptions {
  /** Overall wall-clock budget for the clone. Defaults to {@link DEFAULT_CHECKOUT_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** On-disk size cap; over it aborts. Defaults to {@link DEFAULT_MAX_CHECKOUT_BYTES}. */
  maxBytes?: number;
  /** Injectable git runner (tests). Defaults to a real `git` over `execFile`. */
  runGit?: GitRunner;
  /** Injectable size measurer (tests). Defaults to an on-disk walk. */
  measureDir?: DirSizer;
  /**
   * Optional pre-clone size lookup. When wired, a repo whose GitHub-reported size
   * exceeds {@link maxApiBytes} is refused before any fetch. Best-effort: a null
   * return (or absent fetcher) just falls through to the on-disk cap.
   */
  fetchRepoSizeBytes?: RepoSizeFetcher;
  /** Ceiling for the up-front API-size gate. Defaults to {@link DEFAULT_MAX_REPO_API_BYTES}. */
  maxApiBytes?: number;
}

/**
 * Refuse an over-ceiling repo before cloning. Best-effort: any lookup failure or
 * unknown size falls through to the on-disk cap, so this never blocks a clone it
 * can't positively rule out.
 */
export async function assertRepoWithinApiCap(
  fetchRepoSizeBytes: RepoSizeFetcher | undefined,
  maxApiBytes: number | undefined,
  installationId: number,
  fullName: string,
): Promise<void> {
  if (!fetchRepoSizeBytes) return;
  const cap = maxApiBytes ?? DEFAULT_MAX_REPO_API_BYTES;
  const size = await fetchRepoSizeBytes(installationId, fullName).catch(() => null);
  if (size !== null && size > cap) {
    throw new RepoTooLargeError(
      `${fullName} is ${size} bytes per the GitHub API, over the ${cap}-byte pre-clone cap`,
    );
  }
}

/** Build the real {@link Checkout} backed by the GitHub App's token minting. */
export function createCheckout(app: GitHubApp, options: CheckoutOptions = {}): Checkout {
  const timeoutMs = options.timeoutMs ?? DEFAULT_CHECKOUT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_CHECKOUT_BYTES;
  const runGit = options.runGit ?? defaultRunGit;
  const measureDir = options.measureDir ?? measureDirOnDisk;

  return async (installationId, fullName, ref) => {
    await assertRepoWithinApiCap(
      options.fetchRepoSizeBytes,
      options.maxApiBytes,
      installationId,
      fullName,
    );
    const token = await app.getInstallationToken(installationId);
    const dir = await mkdtemp(join(tmpdir(), 'tently-src-'));

    // One controller bounds the whole clone; its signal kills any in-flight git.
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`checkout exceeded overall timeout of ${timeoutMs}ms`));
    }, timeoutMs);

    const env = gitAuthEnv(token.authHeader);
    const git = (args: string[]) =>
      runGit(args, { cwd: dir, timeoutMs: GIT_TIMEOUT_MS, signal: controller.signal, env });

    try {
      await git(['init', '--quiet']);
      await git(['remote', 'add', 'origin', token.httpsUrl(fullName)]);
      await git(['fetch', '--depth', '1', '--quiet', 'origin', ref]);

      // Size guard before checkout: don't materialize a giant tree for the graph.
      const bytes = await measureDir(dir, maxBytes);
      if (bytes > maxBytes) {
        throw new RepoTooLargeError(
          `checkout of ${fullName}@${ref} is ${bytes} bytes, over the ${maxBytes}-byte cap`,
        );
      }

      await git(['checkout', '--quiet', '--detach', 'FETCH_HEAD']);
      const { stdout } = await git(['rev-parse', 'HEAD']);
      return { dir, headSha: stdout.trim(), cleanup: () => removeDir(dir) };
    } catch (err) {
      await removeDir(dir);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * Build the real {@link PrCheckout} backed by the GitHub App's token minting.
 *
 * Diffing a PR against the current tip of its base branch is wrong once the
 * base branch has moved: unrelated upstream commits land in the diff and get
 * attributed to the PR. We fetch the base branch and the PR head separately
 * (blobless — we need history for `merge-base`, not every blob) and resolve
 * their merge-base, which is the actual branch point regardless of how far
 * the base has since advanced. `--depth 1` is deliberately not used here: a
 * shallow fetch would have no shared history to compute a merge-base from.
 */
export function createPrCheckout(app: GitHubApp, options: CheckoutOptions = {}): PrCheckout {
  const timeoutMs = options.timeoutMs ?? DEFAULT_CHECKOUT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_CHECKOUT_BYTES;
  const runGit = options.runGit ?? defaultRunGit;
  const measureDir = options.measureDir ?? measureDirOnDisk;

  return async (installationId, fullName, { prNumber, baseRef }) => {
    await assertRepoWithinApiCap(
      options.fetchRepoSizeBytes,
      options.maxApiBytes,
      installationId,
      fullName,
    );
    const token = await app.getInstallationToken(installationId);
    const dir = await mkdtemp(join(tmpdir(), 'tently-pr-src-'));

    // One controller bounds the whole clone; its signal kills any in-flight git.
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error(`checkout exceeded overall timeout of ${timeoutMs}ms`));
    }, timeoutMs);

    const env = gitAuthEnv(token.authHeader);
    const git = (args: string[]) =>
      runGit(args, { cwd: dir, timeoutMs: GIT_TIMEOUT_MS, signal: controller.signal, env });

    try {
      await git(['init', '--quiet']);
      await git(['remote', 'add', 'origin', token.httpsUrl(fullName)]);
      await git([
        'fetch',
        '--filter=blob:none',
        '--quiet',
        'origin',
        `+refs/heads/${baseRef}:refs/remotes/origin/${baseRef}`,
      ]);
      await git([
        'fetch',
        '--filter=blob:none',
        '--quiet',
        'origin',
        `+refs/pull/${prNumber}/head:refs/pr/${prNumber}`,
      ]);

      // Size guard before checkout: don't materialize a giant tree for the graph.
      const bytes = await measureDir(dir, maxBytes);
      if (bytes > maxBytes) {
        throw new RepoTooLargeError(
          `checkout of ${fullName} PR #${prNumber} is ${bytes} bytes, over the ${maxBytes}-byte cap`,
        );
      }

      await git(['checkout', '--quiet', '--detach', `refs/pr/${prNumber}`]);
      const { stdout: headOut } = await git(['rev-parse', 'HEAD']);
      const { stdout: mergeBaseOut } = await git([
        'merge-base',
        `refs/remotes/origin/${baseRef}`,
        `refs/pr/${prNumber}`,
      ]);
      return {
        dir,
        headSha: headOut.trim(),
        mergeBase: mergeBaseOut.trim(),
        cleanup: () => removeDir(dir),
      };
    } catch (err) {
      await removeDir(dir);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  };
}

/** The production git runner: `git <args>` under both per-command and overall timeouts. */
const defaultRunGit: GitRunner = (args, { cwd, timeoutMs, signal, env }) =>
  execFileAsync('git', args, {
    cwd,
    timeout: timeoutMs,
    signal,
    // A provided env replaces (not augments) the child env, so merge explicitly.
    env: env ? { ...process.env, ...env } : undefined,
  });

/**
 * Build the git env that authenticates clones via `http.extraHeader` without
 * putting the token in the remote URL or the command line. `GIT_CONFIG_COUNT`
 * (+KEY/VALUE) injects config for this invocation only; the header is scoped to
 * `github.com` so it never rides along on an unexpected redirect. `GIT_TERMINAL_PROMPT=0`
 * fails fast instead of hanging on an auth prompt.
 */
function gitAuthEnv(authHeader: string): NodeJS.ProcessEnv {
  return {
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraHeader',
    GIT_CONFIG_VALUE_0: `Authorization: ${authHeader}`,
  };
}

/**
 * Sum file sizes under `dir`, stopping as soon as the running total exceeds
 * `cap` (so a huge tree is caught cheaply, without walking all of it).
 */
async function measureDirOnDisk(dir: string, cap: number): Promise<number> {
  let total = 0;
  const stack: string[] = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: Awaited<ReturnType<typeof readdir>>;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const abs = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(abs);
      } else if (entry.isFile()) {
        try {
          total += (await stat(abs)).size;
        } catch {
          // vanished/unreadable — ignore
        }
        if (total > cap) return total; // short-circuit
      }
    }
  }
  return total;
}

/** `rm -rf` that never throws — cleanup must not mask a handler's real error. */
async function removeDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}
