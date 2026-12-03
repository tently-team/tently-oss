/**
 * ReviewWorkspace — everything a review needs from the PR's source, independent
 * of WHERE that source lives: the indexed code graph, a reader over the
 * checkout, the head/merge-base pair, and a `cleanup` that destroys it all.
 *
 * Two backends, selected by `REVIEW_SANDBOX` (`resolveReviewSandbox`):
 * - **`local`** (default) — clone into the worker's temp dir and index in
 *   process ({@link localReviewWorkspace}). What dev, tests and `bench` use.
 * - **`e2b`** — clone and index inside an E2B sandbox and reach it over RPC
 *   (`sandbox/e2b-workspace.ts`). Untrusted repo content never touches the
 *   process that holds the DB, LLM and GitHub App secrets.
 *
 * The review-pr handler only sees this interface, so every reviewer mode runs
 * identically on either backend.
 */
import type { SandboxUsage, WorkspaceReader } from '@repo/core';
import type { PrCheckout } from './checkout.js';
import type { CreateCodeGraph, IndexableCodeGraph } from './codegraph.js';
import { FsWorkspaceReader } from './workspace/fs-workspace-reader.js';

export interface ReviewWorkspace {
  /** The PR head commit that was checked out. */
  headSha: string;
  /** Merge-base of the PR head and its base branch — the diff baseline. */
  mergeBase: string;
  /** The code graph over the checkout, already indexed. */
  codeGraph: IndexableCodeGraph;
  /** Read-only access to the checkout. */
  workspace: WorkspaceReader;
  /** Destroy the checkout and release the graph. Idempotent; never throws. */
  cleanup(): Promise<void>;
}

export interface OpenReviewWorkspaceArgs {
  installationId: number;
  fullName: string;
  prNumber: number;
  baseRef: string;
  /** Our repo id — names the graph index and tags the sandbox. */
  repoId: string;
  /**
   * Called once per sandbox when it is killed, with its lifetime and size, so
   * the review can be costed (a sandbox that ran out of memory and was replaced
   * by a larger one reports too). Local checkouts have no sandbox and never call it.
   */
  onSandboxStopped?: (usage: SandboxUsage) => void;
}

/**
 * No sandbox is free right now. Not a failure of this review: the handler puts
 * the job back on the queue and waits for a slot. Backend-neutral so the handler
 * never sees a sandbox SDK's own error types.
 */
export class SandboxBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxBusyError';
  }
}

/** Check out a PR and index it. On failure, whatever was created is cleaned up. */
export type OpenReviewWorkspace = (args: OpenReviewWorkspaceArgs) => Promise<ReviewWorkspace>;

/** Which backend hosts the PR's source during a review. */
export type ReviewSandbox = 'local' | 'e2b';

/** Resolve `REVIEW_SANDBOX`: the literal `'e2b'` opts in; anything else is `'local'`. */
export function resolveReviewSandbox(env: NodeJS.ProcessEnv = process.env): ReviewSandbox {
  return env.REVIEW_SANDBOX === 'e2b' ? 'e2b' : 'local';
}

/**
 * Reviews in flight at once in this worker process, per backend.
 *
 * `e2b`: each review is one sandbox and holds only light work here (model calls,
 * a query embedding, a few DB reads), so the ceiling is your E2B account's
 * concurrent-sandbox limit. `selfhost/compose.yml` runs ONE worker container; with
 * more workers the limit is shared, so lower `REVIEW_CONCURRENCY` to keep
 * workers × concurrency within it.
 *
 * `local`: the clone and the code graph run inside this process, so one at a time.
 */
export const REVIEW_CONCURRENCY: Record<ReviewSandbox, number> = { e2b: 20, local: 1 };

/** Resolve `REVIEW_CONCURRENCY` (a positive integer), else the backend's default. */
export function resolveReviewConcurrency(
  sandbox: ReviewSandbox,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.REVIEW_CONCURRENCY?.trim();
  const n = raw ? Number(raw) : Number.NaN;
  return Number.isInteger(n) && n > 0 ? n : REVIEW_CONCURRENCY[sandbox];
}

/** Run `fn` at most once; later calls return the first call's promise. */
export function once(fn: () => Promise<void>): () => Promise<void> {
  let done: Promise<void> | undefined;
  return () => {
    done ??= fn().catch(() => undefined);
    return done;
  };
}

/** The in-process backend: the worker's own temp-dir clone and code graph. */
export function localReviewWorkspace(
  prCheckout: PrCheckout,
  createCodeGraph: CreateCodeGraph,
): OpenReviewWorkspace {
  return async ({ installationId, fullName, prNumber, baseRef, repoId }) => {
    const checkout = await prCheckout(installationId, fullName, { prNumber, baseRef });
    let codeGraph: IndexableCodeGraph | undefined;
    // Release the engine before deleting the checkout it indexed — the SDK
    // engine holds an open SQLite handle.
    const cleanup = once(async () => {
      await Promise.resolve(codeGraph?.close?.()).catch(() => undefined);
      await checkout.cleanup();
    });
    try {
      codeGraph = createCodeGraph({ cwd: checkout.dir, repoName: repoId });
      await codeGraph.index();
      return {
        headSha: checkout.headSha,
        mergeBase: checkout.mergeBase,
        codeGraph,
        workspace: new FsWorkspaceReader(checkout.dir),
        cleanup,
      };
    } catch (error) {
      await cleanup();
      throw error;
    }
  };
}
