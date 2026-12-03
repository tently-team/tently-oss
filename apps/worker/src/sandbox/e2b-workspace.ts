/**
 * The E2B backend for {@link OpenReviewWorkspace}: the PR is cloned and indexed
 * inside a disposable E2B sandbox (a Firecracker microVM), and the worker reaches
 * it over RPC. Untrusted repo content — and the native parser that chews it —
 * never runs in the process holding the DB, LLM and GitHub App secrets.
 *
 * Per review:
 *  1. mint a token scoped to this ONE repo, `contents: read`, and count the
 *     repo's files to pick a sandbox size tier (`template.ts`);
 *  2. create the sandbox from that tier's template with
 *     egress locked to `github.com`, and the token injected as the
 *     `Authorization` header BY E2B'S EGRESS PROXY — it is never an env var,
 *     file, or argv inside the sandbox, so repo code cannot read it;
 *  3. clone the PR head + base branch and resolve their merge-base (the same
 *     git steps as the local `createPrCheckout`), then enforce the size cap;
 *  4. upload the bundled review server (`dist/sandbox-server.mjs`), start it,
 *     and wait for it — its port is private (`allowPublicTraffic: false`, so
 *     E2B demands the traffic token) and it additionally checks a bearer secret
 *     minted per sandbox;
 *  5. build the code graph in the sandbox (`index`).
 * `cleanup` kills the sandbox, which destroys the checkout and the graph with it.
 * The sandbox also carries its own timeout, so a crashed worker can't leak one.
 *
 * If the index server dies while indexing — almost always the tier's memory
 * running out on a repo denser than its file count suggested — the sandbox is
 * discarded and the review retried ONCE on the next tier up.
 */
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { GitHubApp } from '@repo/github';
import {
  ALL_TRAFFIC,
  CommandExitError,
  RateLimitError,
  Sandbox,
  type SandboxOpts,
  ServiceBusyError,
} from 'e2b';
import {
  DEFAULT_MAX_CHECKOUT_BYTES,
  type RepoSizeFetcher,
  RepoTooLargeError,
  assertRepoWithinApiCap,
} from '../checkout.js';
import { log } from '../logger.js';
import {
  type OpenReviewWorkspace,
  type ReviewWorkspace,
  SandboxBusyError,
  once,
} from '../review-workspace.js';
import { RemoteCodeGraph, RemoteWorkspaceReader, httpTransport, waitForHealthy } from './remote.js';
import {
  SANDBOX_SERVER_PATH,
  SANDBOX_TIERS,
  TEMPLATE_NAME,
  templateName,
  tierForFileCount,
} from './template.js';

/** Where the checkout lives inside the sandbox. */
const REPO_DIR = '/home/user/repo';
/** Port the review server listens on inside the sandbox. */
const RPC_PORT = 8080;
/** Budget for each git step (a blobless fetch of a large repo can be slow). */
const GIT_STEP_TIMEOUT_MS = 180_000;
/** Hobby-plan ceiling on a sandbox's lifetime. */
const MAX_SANDBOX_TIMEOUT_MS = 60 * 60_000;

/** The slice of an E2B sandbox this module drives — injectable for tests. */
export interface SandboxLike {
  readonly sandboxId: string;
  readonly trafficAccessToken?: string;
  getHost(port: number): string;
  files: { write(path: string, data: string): Promise<unknown> };
  commands: {
    run(
      cmd: string,
      opts?: {
        cwd?: string;
        envs?: Record<string, string>;
        timeoutMs?: number;
        background?: boolean;
        onStderr?: (data: string) => void;
      },
    ): Promise<{ exitCode?: number; stdout: string; stderr: string }>;
  };
  kill(): Promise<unknown>;
}

export type CreateSandbox = (opts: SandboxOpts) => Promise<SandboxLike>;

/**
 * Count the repo's tracked files at `ref` (one Git Trees API call). `truncated`
 * when GitHub cut the listing short — i.e. a very large repo. `null` when the
 * count is unavailable; the base tier is used then.
 */
export type RepoFileCounter = (
  installationId: number,
  fullName: string,
  ref: string,
) => Promise<{ files: number; truncated: boolean } | null>;

/** The review server died mid-index — the signature of the tier running out of memory. */
export class SandboxCapacityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxCapacityError';
  }
}

export interface E2bReviewWorkspaceOptions {
  app: Pick<GitHubApp, 'getRepoReadToken'>;
  /** `E2B_API_KEY`. */
  apiKey: string;
  /** Base template name; tiers append their suffix. Defaults to {@link TEMPLATE_NAME}. */
  template?: string;
  /** Sizes the sandbox. Omitted → every review runs on the base tier. */
  countRepoFiles?: RepoFileCounter;
  /**
   * Sandbox lifetime — the backstop that reaps a sandbox the worker never killed
   * (crash, OOM). Set just above the job timeout. Capped at the plan ceiling.
   */
  sandboxTimeoutMs: number;
  /** On-disk cap for the checkout. Defaults to the local backend's cap. */
  maxCheckoutBytes?: number;
  /** Optional pre-clone GitHub size gate, shared with the local backend. */
  fetchRepoSizeBytes?: RepoSizeFetcher;
  /** Injectable for tests. Defaults to `Sandbox.create`. */
  createSandbox?: CreateSandbox;
  /** Injectable for tests. Defaults to reading `dist/sandbox-server.mjs`. */
  loadServerBundle?: () => Promise<string>;
  /** How long to wait for the in-sandbox server to answer. Defaults to 30s. */
  healthTimeoutMs?: number;
  /** Injectable for tests. Defaults to global `fetch`. */
  fetch?: typeof fetch;
}

/** The bundled review server, built by `scripts/build-sandbox-server.mjs`. */
const SERVER_BUNDLE_URL = new URL('../../dist/sandbox-server.mjs', import.meta.url);

async function readServerBundle(): Promise<string> {
  try {
    return await readFile(SERVER_BUNDLE_URL, 'utf8');
  } catch {
    throw new Error(
      `sandbox server bundle missing at ${SERVER_BUNDLE_URL.pathname} — run \`pnpm --filter @repo/worker build\``,
    );
  }
}

/** Build the E2B-backed {@link OpenReviewWorkspace}. */
export function e2bReviewWorkspace(opts: E2bReviewWorkspaceOptions): OpenReviewWorkspace {
  const createSandbox: CreateSandbox = opts.createSandbox ?? ((o) => Sandbox.create(o));
  const loadServerBundle = opts.loadServerBundle ?? readServerBundle;
  const maxBytes = opts.maxCheckoutBytes ?? DEFAULT_MAX_CHECKOUT_BYTES;
  const timeoutMs = Math.min(opts.sandboxTimeoutMs, MAX_SANDBOX_TIMEOUT_MS);
  const baseTemplate = opts.template ?? TEMPLATE_NAME;

  return async ({ installationId, fullName, prNumber, baseRef, repoId, onSandboxStopped }) => {
    await assertRepoWithinApiCap(opts.fetchRepoSizeBytes, undefined, installationId, fullName);
    const [token, bundle, count] = await Promise.all([
      opts.app.getRepoReadToken(installationId, fullName),
      loadServerBundle(),
      // Best-effort: sizing must never fail a review.
      opts.countRepoFiles?.(installationId, fullName, baseRef).catch(() => null) ?? null,
    ]);

    const open = (tier: number): Promise<ReviewWorkspace> => {
      const startedAt = performance.now();
      const size = SANDBOX_TIERS[tier]!;
      const template = templateName(baseTemplate, size);
      return openOnTier({
        createSandbox,
        onStopped: (seconds) =>
          onSandboxStopped?.({ seconds, cpuCount: size.cpuCount, memoryMB: size.memoryMB }),
        sandboxOpts: {
          apiKey: opts.apiKey,
          template,
          timeoutMs,
          metadata: { repoId, pr: String(prNumber) },
          network: {
            // github.com only. The clone token rides on the proxy, not in the VM.
            allowOut: ['github.com'],
            denyOut: [ALL_TRAFFIC],
            rules: {
              'github.com': [{ transform: { headers: { Authorization: token.authHeader } } }],
            },
            // Sandbox URLs demand E2B's traffic token — the RPC port is not public.
            allowPublicTraffic: false,
          },
        },
        clone: { url: token.httpsUrl(fullName), prNumber, baseRef, maxBytes },
        bundle,
        healthTimeoutMs: opts.healthTimeoutMs,
        fetch: opts.fetch,
        onReady: ({ sandboxId, cloneMs, peakRssMb }) =>
          log.info('review: e2b workspace ready', {
            sandboxId,
            repoId,
            pr: prNumber,
            template,
            files: count?.files ?? null,
            filesTruncated: count?.truncated ?? null,
            cloneMs: Math.round(cloneMs),
            readyMs: Math.round(performance.now() - startedAt),
            peakRssMb,
          }),
      });
    };

    const tier = tierForFileCount(count);
    try {
      return await open(tier);
    } catch (error) {
      if (!(error instanceof SandboxCapacityError) || tier + 1 >= SANDBOX_TIERS.length) throw error;
      log.warn('review: sandbox ran out of capacity, retrying one tier up', {
        repoId,
        pr: prNumber,
        files: count?.files ?? null,
        from: templateName(baseTemplate, SANDBOX_TIERS[tier]!),
        to: templateName(baseTemplate, SANDBOX_TIERS[tier + 1]!),
        err: error.message,
      });
      return open(tier + 1);
    }
  };
}

/** Everything one attempt on one tier needs. */
interface OpenOnTierArgs {
  createSandbox: CreateSandbox;
  sandboxOpts: SandboxOpts;
  clone: { url: string; prNumber: number; baseRef: string; maxBytes: number };
  bundle: string;
  healthTimeoutMs?: number;
  fetch?: typeof fetch;
  onReady(info: { sandboxId: string; cloneMs: number; peakRssMb: number | null }): void;
  /** The sandbox was killed after `seconds` alive — what E2B bills. */
  onStopped?(seconds: number): void;
}

/** One sandbox: create, clone, serve, index. Kills the sandbox on any failure. */
async function openOnTier(args: OpenOnTierArgs): Promise<ReviewWorkspace> {
  const startedAt = performance.now();
  // E2B rejects a create over the plan's sandbox limit (429) or when it has no
  // room to place one (503) instead of queuing it. Both mean "wait for a slot".
  const sandbox = await args.createSandbox(args.sandboxOpts).catch((error: unknown) => {
    if (error instanceof RateLimitError || error instanceof ServiceBusyError) {
      throw new SandboxBusyError(error.message);
    }
    throw error;
  });
  let ready = false;
  // E2B bills from create to kill; measured here so the review can be costed.
  const createdAt = performance.now();
  const cleanup = once(async () => {
    // The lifetime peak — including the TypeScript resolver's compiler, started
    // lazily on the first caller query, i.e. after `ready` — is what a tier must
    // hold. Logged per review so the tier ceilings can be tuned from real data.
    if (ready) {
      log.info('review: e2b workspace done', {
        sandboxId: sandbox.sandboxId,
        peakRssMb: await peakRssMb(sandbox),
      });
    }
    await sandbox.kill();
    args.onStopped?.((performance.now() - createdAt) / 1000);
  });

  try {
    const { headSha, mergeBase } = await cloneInSandbox(sandbox, args.clone);
    const cloneMs = performance.now() - startedAt;

    const rpcToken = randomBytes(32).toString('hex');
    await sandbox.files.write(SANDBOX_SERVER_PATH, args.bundle);
    const serverStderr: string[] = [];
    const stderrTail = () => {
      const tail = serverStderr.join('').trim().slice(-2_000);
      return tail ? `; server stderr: ${tail}` : '';
    };
    await sandbox.commands.run(`node ${SANDBOX_SERVER_PATH}`, {
      background: true,
      // The server must live as long as its sandbox. Without this the SDK's
      // default command timeout (60s) KILLS it — background or not — and every
      // graph/file call after the first minute of a review failed with a 502
      // (seen on a large Unleash PR: server killed at start+60s, mid-review).
      timeoutMs: args.sandboxOpts.timeoutMs ?? MAX_SANDBOX_TIMEOUT_MS,
      envs: {
        TENTLY_REPO_DIR: REPO_DIR,
        TENTLY_RPC_TOKEN: rpcToken,
        TENTLY_RPC_PORT: String(RPC_PORT),
      },
      // Keep a short tail for diagnostics if the server dies.
      onStderr: (data) => {
        serverStderr.push(data);
        if (serverStderr.length > 20) serverStderr.shift();
      },
    });

    const baseUrl = `https://${sandbox.getHost(RPC_PORT)}`;
    const headers: Record<string, string> = sandbox.trafficAccessToken
      ? { 'e2b-traffic-access-token': sandbox.trafficAccessToken }
      : {};
    try {
      await waitForHealthy({
        baseUrl,
        headers,
        timeoutMs: args.healthTimeoutMs,
        fetch: args.fetch,
      });
    } catch (error) {
      throw new Error(`${(error as Error).message}${stderrTail()}`);
    }

    const call = httpTransport({ baseUrl, token: rpcToken, headers, fetch: args.fetch });
    const codeGraph = new RemoteCodeGraph(call);
    try {
      await codeGraph.index();
    } catch (error) {
      // A server that is gone after a failed index was killed under it — on a
      // healthy-at-start server that is the OOM killer. Anything else (a parse
      // error the server reported, a slow index) is not a sizing problem.
      if (!(await isServerAlive(sandbox))) {
        throw new SandboxCapacityError(
          `review server died while indexing: ${(error as Error).message}${stderrTail()}`,
        );
      }
      throw error;
    }

    args.onReady({ sandboxId: sandbox.sandboxId, cloneMs, peakRssMb: await peakRssMb(sandbox) });
    ready = true;
    return { headSha, mergeBase, codeGraph, workspace: new RemoteWorkspaceReader(call), cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/** Whether the review server process still runs. Unknown counts as alive (no escalation). */
async function isServerAlive(sandbox: SandboxLike): Promise<boolean> {
  try {
    await sandbox.commands.run(`pgrep -f ${SANDBOX_SERVER_PATH}`);
    return true;
  } catch (error) {
    return !(error instanceof CommandExitError && error.exitCode === 1);
  }
}

/**
 * Peak resident memory (`VmHWM`), in MB, of the server plus its child processes
 * — the TypeScript resolver's compiler runs as one. Summed peaks overstate a
 * little (they need not coincide), which is the safe side for sizing a tier.
 * Logged per review to tune the tiers. `[.]` keeps the pattern from matching
 * the shell running it.
 */
async function peakRssMb(sandbox: SandboxLike): Promise<number | null> {
  const pattern = SANDBOX_SERVER_PATH.replace('.', '[.]');
  try {
    const { stdout } = await sandbox.commands.run(
      `S=$(pgrep -of '${pattern}') && for p in $S $(pgrep -P $S); do grep VmHWM /proc/$p/status; done`,
    );
    const kb = [...stdout.matchAll(/VmHWM:\s*(\d+)\s*kB/g)].reduce(
      (sum, m) => sum + Number(m[1]),
      0,
    );
    return kb > 0 ? Math.round(kb / 1024) : null;
  } catch {
    return null;
  }
}

/**
 * The clone, as shell steps inside the sandbox. Mirrors `createPrCheckout`:
 * blobless fetch of the base branch and the PR head (history is needed for
 * `merge-base`, blobs are not), detached checkout of the head, merge-base.
 * The size cap is enforced AFTER checkout — before it, a blobless repo has no
 * file contents on disk yet, so measuring then says nothing about the tree.
 */
async function cloneInSandbox(
  sandbox: SandboxLike,
  args: { url: string; prNumber: number; baseRef: string; maxBytes: number },
): Promise<{ headSha: string; mergeBase: string }> {
  const { url, prNumber, baseRef, maxBytes } = args;
  const git = (step: string, argv: string[]) =>
    run(sandbox, step, ['git', ...argv].map(shellQuote).join(' '), REPO_DIR);

  await run(sandbox, 'mkdir', `mkdir -p ${REPO_DIR}`);
  await git('init', ['init', '--quiet']);
  await git('remote add', ['remote', 'add', 'origin', url]);
  await git('fetch base', [
    'fetch',
    '--filter=blob:none',
    '--quiet',
    'origin',
    `+refs/heads/${baseRef}:refs/remotes/origin/${baseRef}`,
  ]);
  await git('fetch head', [
    'fetch',
    '--filter=blob:none',
    '--quiet',
    'origin',
    `+refs/pull/${prNumber}/head:refs/pr/${prNumber}`,
  ]);
  await git('checkout', ['checkout', '--quiet', '--detach', `refs/pr/${prNumber}`]);

  const kb = Number.parseInt(
    (await run(sandbox, 'measure', `du -sk ${REPO_DIR} | cut -f1`)).trim(),
    10,
  );
  if (Number.isFinite(kb) && kb * 1024 > maxBytes) {
    throw new RepoTooLargeError(
      `checkout of PR #${prNumber} is ${kb * 1024} bytes, over the ${maxBytes}-byte cap`,
    );
  }

  const headSha = (await git('rev-parse', ['rev-parse', 'HEAD'])).trim();
  const mergeBase = (
    await git('merge-base', ['merge-base', `refs/remotes/origin/${baseRef}`, `refs/pr/${prNumber}`])
  ).trim();
  return { headSha, mergeBase };
}

/** Run one foreground step; a non-zero exit becomes an error naming the step. */
async function run(sandbox: SandboxLike, step: string, cmd: string, cwd?: string): Promise<string> {
  try {
    const result = await sandbox.commands.run(cmd, { cwd, timeoutMs: GIT_STEP_TIMEOUT_MS });
    return result.stdout;
  } catch (error) {
    if (error instanceof CommandExitError) {
      throw new Error(
        `sandbox ${step} failed (exit ${error.exitCode}): ${error.stderr.trim().slice(-1_000)}`,
      );
    }
    throw error;
  }
}

/** Single-quote one argument for `sh`. Refs and URLs come from our own job data. */
function shellQuote(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}
