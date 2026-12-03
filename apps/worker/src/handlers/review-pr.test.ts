import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  CreateFindingArgs,
  DecisionRepository,
  Embedder,
  Finding,
  FindingRepository,
  IndexStateRepository,
  RecordReviewRunInput,
  Repo,
  RepoIndexState,
  RepoRepository,
  StoredFinding,
} from '@repo/core';
import { markLlmKeySource } from '@repo/core';
import type {
  GetModel,
  RunOrchestratedReviewInput as OrchestrateInput,
  ReviewInput,
  ReviewResult,
} from '@repo/reviewer';
import { generateText } from 'ai';
import { RateLimitError } from 'e2b';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type PrCheckoutHandle, RepoTooLargeError } from '../checkout.js';
import type { GithubPort } from '../github/port.js';
import { JobInterruptedError } from '../job-timeout.js';
import { SandboxBusyError } from '../review-workspace.js';
import { e2bReviewWorkspace } from '../sandbox/e2b-workspace.js';
import {
  type FakeSandbox,
  fakeFleet,
  fakeSandbox,
  fakeTokenApp,
} from '../sandbox/fake-e2b.test-support.js';
import {
  CAPACITY_WAIT_LIMIT_MS,
  type ReviewPrDeps,
  makeReviewPrHandler,
  resolveReviewerMode,
} from './review-pr.js';

const ORG = '11111111-1111-1111-1111-111111111111';
const REPO = '22222222-2222-2222-2222-222222222222';

const JOB = {
  orgId: ORG,
  repoId: REPO,
  installationId: 99,
  fullName: 'acme/widgets',
  prNumber: 7,
  headSha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
  baseRef: 'main',
};

const FINDING: Finding = {
  category: 'REGRESSION',
  severity: 'HIGH',
  confidence: 0.9,
  title: 'renames a public export in use',
  body: 'Caller acme/other breaks.',
  location: { path: 'src/a.ts', line: 3 },
  impactedSymbolUids: ['Function:src/a.ts:foo'],
  evidence: [{ path: 'src/a.ts', startLine: 3, quote: 'export function foo() {}' }],
};

/** A DRIFT finding — the shape reviewer-2's port produces and posts. */
const DRIFT_FINDING: Finding = {
  category: 'DRIFT',
  severity: 'MEDIUM',
  confidence: 0.8,
  title: 'contradicts a recorded decision',
  body: 'The change violates the "no direct SQL" decision.',
  location: { path: 'src/a.ts', line: 3 },
  impactedSymbolUids: [],
  evidence: [{ path: 'src/a.ts', startLine: 3, quote: 'export function foo() {}' }],
};

/** A working `Embedder` fake — orchestrated mode's preamble stage calls `.embed` for drift candidates. */
function fakeEmbedder(): Embedder {
  return {
    dimension: 3,
    embed: vi.fn(async ({ texts }) => ({
      embeddings: texts.map(() => [1, 0, 0]),
      model: 'fake',
      inputTokens: 0,
      costUsd: 0,
    })),
  };
}

function readyState(): RepoIndexState {
  return {
    orgId: ORG,
    repoId: REPO,
    status: 'READY',
    lastIndexedSha: 'abc',
    prMiningCursor: null,
    error: null,
    updatedAt: new Date(),
  };
}

/** A checkout backed by a real temp dir (a couple of files), plus a cleanup spy. */
async function fakeCheckout(): Promise<PrCheckoutHandle> {
  const dir = await mkdtemp(join(tmpdir(), 'tently-test-'));
  await writeFile(join(dir, 'a.ts'), 'export function foo() {}\n');
  await writeFile(join(dir, 'README.md'), '# widgets\n');
  return {
    dir,
    headSha: JOB.headSha,
    mergeBase: 'basebeefbaseebeefbaseebeefbaseebeefbasee',
    cleanup: vi.fn(async () => {
      await rm(dir, { recursive: true, force: true });
    }),
  };
}

function fakeGithub(overrides: Partial<GithubPort> = {}): GithubPort {
  return {
    getPrDiff: vi.fn(async () => ({
      title: 'Rename foo',
      author: 'octocat',
      body: 'Renames foo to bar across the package.',
      diff: 'diff --git a b',
    })),
    listRecentMergedPrs: vi.fn(async () => []),
    getMergedPr: vi.fn(async () => ({
      number: 7,
      title: '',
      body: '',
      comments: [],
      diffSummary: '',
    })),
    addPrReaction: vi.fn(async () => {}),
    startCheckRun: vi.fn(async () => ({ checkRunId: 555 })),
    updateCheckRun: vi.fn(async () => {}),
    postFinding: vi.fn(async () => ({ githubCommentId: 'gh-1' })),
    postReviewComment: vi.fn(async () => ({ githubCommentId: 'gh-review-1' })),
    completeCheckRun: vi.fn(async () => {}),
    ...overrides,
  };
}

class FakeFindingRepo {
  created: CreateFindingArgs[] = [];
  commentIds: Array<{ id: string; githubCommentId: string }> = [];
  async create(args: CreateFindingArgs): Promise<StoredFinding> {
    this.created.push(args);
    return {
      ...args.finding,
      id: `finding-${this.created.length}`,
      orgId: args.orgId,
      repoId: args.repoId,
      prNumber: args.prNumber,
      commitSha: args.commitSha,
      githubCommentId: null,
      feedback: null,
      author: args.author ?? null,
      prTitle: args.prTitle ?? null,
      state: 'POSTED',
      createdAt: new Date(),
      updatedAt: new Date(),
    };
  }
  async setGithubCommentId(_org: string, id: string, githubCommentId: string): Promise<void> {
    this.commentIds.push({ id, githubCommentId });
  }
  // Unused by the handler.
  findById = vi.fn();
  listByPr = vi.fn();
  setState = vi.fn();
  recordFeedback = vi.fn();
}

function baseDeps(
  handle: PrCheckoutHandle,
  overrides: Partial<ReviewPrDeps> = {},
): {
  deps: ReviewPrDeps;
  findings: FakeFindingRepo;
  github: GithubPort;
  codeGraphIndexed: () => boolean;
} {
  const findings = new FakeFindingRepo();
  const github = overrides.github ?? fakeGithub();
  let indexed = false;

  const indexState: Pick<IndexStateRepository, 'get' | 'ensure' | 'update'> = {
    get: vi.fn(async () => readyState()),
    ensure: vi.fn(async () => readyState()),
    update: vi.fn(async () => readyState()),
  };

  const deps: ReviewPrDeps = {
    // Repo-existence gate: connected by default; tests override with null.
    // `fullName` is real here so BUG-2's `attribution.repoName` wiring
    // (used to build a human-readable Langfuse trace name) is exercised.
    repos: {
      // `blocking` so the blocking-conclusion assertions below exercise that path;
      // the advisory default is covered by its own test.
      findById: vi.fn(
        async () =>
          ({
            id: REPO,
            fullName: JOB.fullName,
            reviewCheckMode: 'blocking',
            enabled: true,
          }) as Repo,
      ),
    } as unknown as RepoRepository,
    indexState: indexState as unknown as IndexStateRepository,
    findings: findings as unknown as FindingRepository,
    // `search` is stubbed (empty result) so orchestrated mode's preamble stage
    // (candidate-decision lookup) doesn't crash even when a test doesn't care
    // about decisions; loop-mode tests never reach it since `runReview` is faked.
    decisions: { search: vi.fn(async () => []) } as unknown as DecisionRepository,
    getModel: (() => ({})) as unknown as GetModel,
    embedder: {} as unknown as Embedder,
    github,
    prCheckout: vi.fn(async () => handle),
    createCodeGraph: vi.fn(() => ({
      index: vi.fn(async () => {
        indexed = true;
      }),
      impact: vi.fn(),
      detectChanges: vi.fn(async () => ({
        changedSymbols: [],
        affectedProcesses: [],
        risk: 'LOW' as const,
        truncated: false,
      })),
      symbolContext: vi.fn(),
      trace: vi.fn(),
      search: vi.fn(),
    })),
    loadReviewPrompts: vi.fn(async () => ({
      review: 'REVIEW',
      plan: 'PLAN',
      investigate: 'INVESTIGATE',
      synthesize: 'SYNTHESIZE',
      verify: 'VERIFY',
    })),
    jobs: { enqueue: vi.fn(async () => 'requeued') },
    // Tests default to the original single-loop reviewer; orchestrated-mode
    // tests opt in explicitly via `reviewerMode: 'orchestrated'`.
    reviewerMode: 'loop',
    runReview: vi.fn(
      async (_input: ReviewInput): Promise<ReviewResult> => ({
        findings: [FINDING],
        steps: 4,
        stopReason: 'completed',
      }),
    ),
    ...overrides,
  };
  return { deps, findings, github, codeGraphIndexed: () => indexed };
}

describe('review-pr handler', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs) await rm(d, { recursive: true, force: true });
    dirs.length = 0;
  });

  it('completes without reviewing when the repo was disconnected (no retry)', async () => {
    const handle = await fakeCheckout();
    dirs.push(handle.dir);
    const { deps } = baseDeps(handle);
    (deps.repos.findById as ReturnType<typeof vi.fn>).mockResolvedValue(null);

    // Resolves (job completes) — retrying an FK-doomed job wastes clone + LLM spend.
    await makeReviewPrHandler(deps)({ id: 'j0', data: JOB });

    expect(deps.indexState.get).not.toHaveBeenCalled();
    expect(deps.prCheckout).not.toHaveBeenCalled();
    expect(deps.runReview).not.toHaveBeenCalled();
  });

  describe('the repository gate', () => {
    async function gateDeps(repoOver: Partial<Repo>) {
      const handle = await fakeCheckout();
      dirs.push(handle.dir);
      const { deps, github } = baseDeps(handle, {
        repos: {
          findById: vi.fn(async () => ({
            id: REPO,
            orgId: ORG,
            installationId: 99,
            fullName: JOB.fullName,
            defaultBranch: 'main',
            prMiningLimit: 100,
            reviewCheckMode: 'advisory',
            enabled: true,
            ...repoOver,
          })),
        } as unknown as RepoRepository,
      });
      return { deps, github, enqueue: deps.jobs.enqueue as ReturnType<typeof vi.fn> };
    }

    it('an off repo: neutral check, no notice, no index, no checkout', async () => {
      const { deps, github, enqueue } = await gateDeps({ enabled: false });
      await makeReviewPrHandler(deps)({ id: 'j1', data: { ...JOB, checkRunId: 321 } });
      expect(github.completeCheckRun).toHaveBeenCalledWith(
        expect.objectContaining({
          conclusion: 'neutral',
          output: expect.objectContaining({ title: expect.stringContaining('off') }),
        }),
      );
      expect(github.postReviewComment).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
      expect(deps.prCheckout).not.toHaveBeenCalled();
    });
  });

  describe('a repo without an index', () => {
    const FULL_REPO = {
      id: REPO,
      orgId: ORG,
      installationId: 99,
      fullName: JOB.fullName,
      defaultBranch: 'main',
      prMiningLimit: 100,
      reviewCheckMode: 'advisory',
      enabled: true,
    } as Repo;

    async function waitingDeps(state: Record<string, unknown> | null) {
      const handle = await fakeCheckout();
      dirs.push(handle.dir);
      const { deps, github } = baseDeps(handle, {
        repos: { findById: vi.fn(async () => FULL_REPO) } as unknown as RepoRepository,
      });
      (deps.indexState.get as ReturnType<typeof vi.fn>).mockResolvedValue(
        state === null ? null : { ...readyState(), ...state },
      );
      const enqueue = deps.jobs.enqueue as ReturnType<typeof vi.fn>;
      return { deps, github, enqueue };
    }

    it('is indexed on demand while the review waits — re-queued, no retry spent, no checkout', async () => {
      const { deps, github, enqueue } = await waitingDeps(null);

      await expect(makeReviewPrHandler(deps)({ id: 'j1', data: JOB })).resolves.toBeUndefined();

      expect(deps.prCheckout).not.toHaveBeenCalled();
      expect(deps.indexState.ensure).toHaveBeenCalledWith(ORG, REPO);
      const [indexQueue, indexData, indexOptions] = enqueue.mock.calls[0]!;
      expect(indexQueue).toBe('index-repo');
      expect(indexData).toMatchObject({ repoId: REPO, trigger: 'on_demand' });
      expect(indexOptions).toMatchObject({ priority: 10, singletonKey: `index-repo:${REPO}` });
      const [reviewQueue, reviewData, reviewOptions] = enqueue.mock.calls[1]!;
      expect(reviewQueue).toBe('review-pr');
      // No check came with the job: one is opened so the PR shows the wait.
      expect(github.startCheckRun).toHaveBeenCalledTimes(1);
      expect(reviewData).toMatchObject({ checkRunId: 555, indexWaitSince: expect.any(Number) });
      expect(reviewOptions.startAfterSeconds).toBeGreaterThanOrEqual(60);
      expect(github.updateCheckRun).toHaveBeenCalledWith(
        expect.objectContaining({
          output: expect.objectContaining({
            title: 'Tently review — Indexing this repository first',
          }),
        }),
      );
      expect(github.completeCheckRun).not.toHaveBeenCalled();
    });

    it('keeps waiting without a second index while one runs', async () => {
      const { deps, enqueue } = await waitingDeps({ status: 'INDEXING', lastIndexedSha: null });
      const since = Date.now() - 5 * 60_000;
      await makeReviewPrHandler(deps)({
        id: 'j1',
        data: { ...JOB, checkRunId: 321, indexWaitSince: since },
      });
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(enqueue.mock.calls[0]![0]).toBe('review-pr');
      expect(enqueue.mock.calls[0]![1]).toMatchObject({ checkRunId: 321, indexWaitSince: since });
    });

    it('asks again on a later look while PENDING, so a lost index job is queued again', async () => {
      const { deps, enqueue } = await waitingDeps({ status: 'PENDING', lastIndexedSha: null });
      await makeReviewPrHandler(deps)({
        id: 'j1',
        data: { ...JOB, checkRunId: 321, indexWaitSince: Date.now() - 3 * 60_000 },
      });
      expect(enqueue.mock.calls.map((c) => c[0])).toEqual(['index-repo', 'review-pr']);
    });

    it('queues a new index when the INDEXING row is a dead one (no progress for over an hour)', async () => {
      const { deps, enqueue } = await waitingDeps({
        status: 'INDEXING',
        lastIndexedSha: null,
        updatedAt: new Date(Date.now() - 2 * 60 * 60_000),
      });
      await makeReviewPrHandler(deps)({ id: 'j1', data: JOB });
      expect(enqueue.mock.calls.map((c) => c[0])).toEqual(['index-repo', 'review-pr']);
    });

    it('re-runs an index that failed over an hour ago', async () => {
      const { deps, enqueue } = await waitingDeps({
        status: 'FAILED',
        lastIndexedSha: null,
        updatedAt: new Date(Date.now() - 2 * 60 * 60_000),
      });
      await makeReviewPrHandler(deps)({ id: 'j1', data: JOB });
      expect(deps.indexState.update).toHaveBeenCalledWith(ORG, REPO, {
        status: 'PENDING',
        error: null,
      });
      expect(enqueue.mock.calls.map((c) => c[0])).toEqual(['index-repo', 'review-pr']);
    });

    it('leaves an index that failed within the hour alone: neutral check, no re-mine', async () => {
      const { deps, github, enqueue } = await waitingDeps({
        status: 'FAILED',
        lastIndexedSha: null,
      });
      await makeReviewPrHandler(deps)({ id: 'j1', data: { ...JOB, checkRunId: 321 } });
      expect(enqueue).not.toHaveBeenCalled();
      expect(github.completeCheckRun).toHaveBeenCalledWith(
        expect.objectContaining({
          conclusion: 'neutral',
          output: expect.objectContaining({ title: expect.stringContaining('failed') }),
        }),
      );
    });

    it('updates the check once, not on every look', async () => {
      const { deps, github } = await waitingDeps({ status: 'INDEXING', lastIndexedSha: null });
      await makeReviewPrHandler(deps)({
        id: 'j1',
        data: { ...JOB, checkRunId: 321, indexWaitSince: Date.now() - 60_000 },
      });
      expect(github.updateCheckRun).not.toHaveBeenCalled();
    });

    it('reviews from the existing decisions while the repo is re-indexed', async () => {
      const { deps, enqueue } = await waitingDeps({ status: 'INDEXING', lastIndexedSha: 'abc' });
      await makeReviewPrHandler(deps)({ id: 'j1', data: JOB });
      expect(enqueue.mock.calls.map((c) => c[0])).not.toContain('index-repo');
      expect(deps.prCheckout).toHaveBeenCalled();
    });

    it('gives up with a neutral check when the index fails after asking, or takes too long', async () => {
      for (const [state, waitedMin] of [
        [{ status: 'FAILED', lastIndexedSha: null }, 2],
        [{ status: 'INDEXING', lastIndexedSha: null }, 46],
      ] as const) {
        const { deps, github, enqueue } = await waitingDeps(state);
        await makeReviewPrHandler(deps)({
          id: 'j1',
          data: { ...JOB, checkRunId: 321, indexWaitSince: Date.now() - waitedMin * 60_000 },
        });
        expect(enqueue).not.toHaveBeenCalled();
        expect(github.completeCheckRun).toHaveBeenCalledWith(
          expect.objectContaining({ checkRunId: 321, conclusion: 'neutral' }),
        );
      }
    });

    it('a repo Tently lost access to gets a neutral check and no index', async () => {
      const { deps, github, enqueue } = await waitingDeps({ status: 'DISCONNECTED' });
      await makeReviewPrHandler(deps)({ id: 'j1', data: { ...JOB, checkRunId: 321 } });
      expect(enqueue).not.toHaveBeenCalled();
      expect(github.completeCheckRun).toHaveBeenCalledWith(
        expect.objectContaining({
          conclusion: 'neutral',
          output: expect.objectContaining({ title: expect.stringContaining("can't reach") }),
        }),
      );
    });
  });

  it('runs the reviewer, persists + posts findings, and cleans up', async () => {
    const handle = await fakeCheckout();
    const { deps, findings, github, codeGraphIndexed } = baseDeps(handle);

    await makeReviewPrHandler(deps)({ id: 'j2', data: JOB });

    // Stamped the 👀 working indicator on the PR before cloning.
    expect(github.addPrReaction).toHaveBeenCalledWith({
      installationId: JOB.installationId,
      fullName: JOB.fullName,
      prNumber: JOB.prNumber,
    });

    // Indexed the graph and ran the reviewer with the injected prompts + diff.
    expect(codeGraphIndexed()).toBe(true);
    expect(deps.runReview).toHaveBeenCalledOnce();
    const [input, reviewDeps] = (deps.runReview as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(input.systemPrompt).toBe('REVIEW');
    expect(input.diff).toContain('diff --git');
    expect(reviewDeps.decisions).toMatchObject({ orgId: ORG, repoId: REPO });

    // Persisted the finding, posted it, and back-filled the comment id.
    expect(findings.created).toHaveLength(1);
    expect(findings.created[0]!.commitSha).toBe(JOB.headSha);
    // PR context captured from the diff fetch rides onto the created finding.
    expect(findings.created[0]!.author).toBe('octocat');
    expect(findings.created[0]!.prTitle).toBe('Rename foo');
    expect(github.postReviewComment).toHaveBeenCalledOnce();
    expect(findings.commentIds).toEqual([{ id: 'finding-1', githubCommentId: 'gh-review-1' }]);

    // Check Run opened and closed with a blocking conclusion (HIGH severity).
    expect(github.startCheckRun).toHaveBeenCalledOnce();
    expect(github.startCheckRun).toHaveBeenCalledWith(
      expect.objectContaining({
        output: expect.objectContaining({ title: 'Tently review — Queued' }),
      }),
    );
    expect(github.updateCheckRun).toHaveBeenCalledWith(
      expect.objectContaining({
        output: expect.objectContaining({ title: 'Tently review — Preparing workspace' }),
      }),
    );
    expect(github.updateCheckRun).toHaveBeenCalledWith(
      expect.objectContaining({
        output: expect.objectContaining({ title: 'Tently review — Analyzing changes' }),
      }),
    );
    const complete = (github.completeCheckRun as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(complete.conclusion).toBe('action_required');
    expect(complete.checkRunId).toBe(555);
    expect(complete.output.summary).toBe('1 finding reported.');
    expect(complete.output.text).toContain('### Findings');

    // Cleaned up the checkout.
    expect(handle.cleanup).toHaveBeenCalledOnce();
    expect(existsSync(handle.dir)).toBe(false);
  });

  it('advisory check mode never blocks: a HIGH finding still concludes neutral', async () => {
    const handle = await fakeCheckout();
    dirs.push(handle.dir);
    const { deps, github } = baseDeps(handle);
    // Same HIGH-severity finding as above, but the repo is advisory (the default).
    (deps.repos.findById as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: REPO,
      fullName: JOB.fullName,
      reviewCheckMode: 'advisory',
      enabled: true,
    } as Repo);

    await makeReviewPrHandler(deps)({ id: 'advisory1', data: JOB });

    const complete = (github.completeCheckRun as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(complete.conclusion).toBe('neutral');
  });

  it('tags the review with per-PR attribution and flushes telemetry', async () => {
    const handle = await fakeCheckout();
    dirs.push(handle.dir);
    const flushTelemetry = vi.fn(async () => {});
    const runReview = vi.fn(
      async (): Promise<ReviewResult> => ({ findings: [], steps: 1, stopReason: 'completed' }),
    );
    const { deps } = baseDeps(handle, { flushTelemetry, runReview });

    await makeReviewPrHandler(deps)({ id: 'attr-review', data: JOB });

    const [, reviewDeps] = runReview.mock.calls[0]!;
    expect(reviewDeps.attribution).toMatchObject({
      orgId: ORG,
      repoId: REPO,
      pr: String(JOB.prNumber),
      operation: 'review',
      agent: 'reviewer',
    });
    // One trace id per review (grouped Langfuse trace, BUG 2) and a
    // human-readable repo label for the trace name.
    expect(typeof reviewDeps.attribution.traceId).toBe('string');
    expect(reviewDeps.attribution.traceId).not.toHaveLength(0);
    expect(reviewDeps.attribution.repoName).toBe(JOB.fullName);
    expect(flushTelemetry).toHaveBeenCalled();
  });

  it('does not fail the review when the 👀 reaction errors (best-effort)', async () => {
    const handle = await fakeCheckout();
    const github = fakeGithub({
      addPrReaction: vi.fn(async () => {
        throw new Error('reaction boom');
      }),
    });
    const { deps } = baseDeps(handle, { github });

    await expect(makeReviewPrHandler(deps)({ id: 'jreact', data: JOB })).resolves.toBeUndefined();
    expect(github.postReviewComment).toHaveBeenCalledOnce();
    expect(handle.cleanup).toHaveBeenCalledOnce();
  });

  it('completes with success and cleans up when there are no findings', async () => {
    const handle = await fakeCheckout();
    const { deps, github } = baseDeps(handle, {
      runReview: vi.fn(async () => ({ findings: [], steps: 1, stopReason: 'completed' as const })),
    });

    await makeReviewPrHandler(deps)({ id: 'j3', data: JOB });

    const complete = (github.completeCheckRun as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(complete.conclusion).toBe('success');
    expect(github.postReviewComment).toHaveBeenCalledOnce();
    expect(handle.cleanup).toHaveBeenCalledOnce();
  });

  it('cleans up even when the reviewer throws', async () => {
    const handle = await fakeCheckout();
    const { deps } = baseDeps(handle, {
      runReview: vi.fn(async () => {
        throw new Error('reviewer boom');
      }),
    });

    await expect(makeReviewPrHandler(deps)({ id: 'j4', data: JOB })).rejects.toThrow(
      'reviewer boom',
    );
    expect(handle.cleanup).toHaveBeenCalledOnce();
    expect(existsSync(handle.dir)).toBe(false);
  });

  it('runs on an injected workspace backend (E2B) instead of the local checkout', async () => {
    const handle = await fakeCheckout();
    dirs.push(handle.dir);
    const workspace = { readFile: vi.fn(), grep: vi.fn() };
    const codeGraph = { index: vi.fn() };
    const cleanup = vi.fn(async () => {});
    const openWorkspace = vi.fn(async () => ({
      headSha: JOB.headSha,
      mergeBase: 'sandbox-merge-base',
      codeGraph: codeGraph as never,
      workspace,
      cleanup,
    }));
    const { deps } = baseDeps(handle, { openWorkspace });

    await makeReviewPrHandler(deps)({ id: 'e2b-1', data: JOB });

    expect(openWorkspace).toHaveBeenCalledWith({
      installationId: JOB.installationId,
      fullName: JOB.fullName,
      prNumber: JOB.prNumber,
      baseRef: JOB.baseRef,
      repoId: REPO,
      onSandboxStopped: expect.any(Function),
    });
    // The local clone path is bypassed entirely.
    expect(deps.prCheckout).not.toHaveBeenCalled();
    expect(deps.createCodeGraph).not.toHaveBeenCalled();
    // The reviewer is handed the backend's graph + reader.
    const [, reviewDeps] = (deps.runReview as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(reviewDeps.codeGraph).toBe(codeGraph);
    expect(reviewDeps.workspace).toBe(workspace);
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it('destroys an injected workspace even when the reviewer throws', async () => {
    const handle = await fakeCheckout();
    dirs.push(handle.dir);
    const cleanup = vi.fn(async () => {});
    const { deps } = baseDeps(handle, {
      openWorkspace: vi.fn(async () => ({
        headSha: JOB.headSha,
        mergeBase: 'm',
        codeGraph: { index: vi.fn() } as never,
        workspace: { readFile: vi.fn(), grep: vi.fn() },
        cleanup,
      })),
      runReview: vi.fn(async () => {
        throw new Error('reviewer boom');
      }),
    });

    await expect(makeReviewPrHandler(deps)({ id: 'e2b-2', data: JOB })).rejects.toThrow(
      'reviewer boom',
    );
    expect(cleanup).toHaveBeenCalledOnce();
  });

  describe('E2B sandbox size tiers', () => {
    /** The real E2B backend over fake sandboxes: `fakes` are handed out in order. */
    function e2bBackend(...fakes: FakeSandbox[]) {
      const fleet = fakeFleet(...fakes);
      return e2bReviewWorkspace({
        app: fakeTokenApp(),
        apiKey: 'e2b-key',
        sandboxTimeoutMs: 16 * 60_000,
        createSandbox: fleet.create,
        loadServerBundle: async () => '// bundled server',
        fetch: fleet.fetch,
      });
    }

    /** Every payload the handler sent to GitHub, flattened for searching. */
    function githubTraffic(github: GithubPort): string {
      return JSON.stringify(
        Object.values(github).flatMap((fn) => (fn as ReturnType<typeof vi.fn>).mock.calls),
      );
    }

    it('reports NOTHING about a first-tier OOM to GitHub — the step-up is silent', async () => {
      const handle = await fakeCheckout();
      dirs.push(handle.dir);
      const small = fakeSandbox({ id: 'small', dieOnIndex: true });
      const large = fakeSandbox({ id: 'large' });
      const { deps, github } = baseDeps(handle, { openWorkspace: e2bBackend(small, large) });

      await makeReviewPrHandler(deps)({ id: 'tier-1', data: JOB });

      // The review completed on the larger tier…
      expect(large.inner.graph.index).toHaveBeenCalledOnce();
      expect(small.sandbox.kill).toHaveBeenCalledOnce();
      expect(large.sandbox.kill).toHaveBeenCalledOnce();
      // …and GitHub saw one normal review: no failed check, no trace of the retry.
      expect(github.completeCheckRun).toHaveBeenCalledOnce();
      const complete = (github.completeCheckRun as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(complete.conclusion).not.toBe('failure');
      expect(github.postReviewComment).toHaveBeenCalledOnce();
      const traffic = githubTraffic(github);
      expect(traffic).not.toMatch(/fail|died|capacity|memory|retry|tier/i);
    });

    it('reports a failure exactly once, only after the larger tier also fails', async () => {
      const handle = await fakeCheckout();
      dirs.push(handle.dir);
      const { deps, github } = baseDeps(handle, {
        openWorkspace: e2bBackend(
          fakeSandbox({ id: 'small', dieOnIndex: true }),
          fakeSandbox({ id: 'large', dieOnIndex: true }),
        ),
      });

      await expect(makeReviewPrHandler(deps)({ id: 'tier-2', data: JOB })).rejects.toThrow(
        /review server died while indexing/,
      );

      expect(github.completeCheckRun).toHaveBeenCalledOnce();
      const complete = (github.completeCheckRun as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(complete.conclusion).toBe('failure');
      expect(github.postReviewComment).not.toHaveBeenCalled();
    });
  });

  describe('E2B capacity and worker shutdown', () => {
    /** The real E2B backend whose sandbox creation is supplied by the test. */
    function e2bBackendWith(
      createSandbox: Parameters<typeof e2bReviewWorkspace>[0]['createSandbox'],
      fetch?: typeof globalThis.fetch,
    ) {
      return e2bReviewWorkspace({
        app: fakeTokenApp(),
        apiKey: 'e2b-key',
        sandboxTimeoutMs: 16 * 60_000,
        createSandbox,
        loadServerBundle: async () => '// bundled server',
        fetch,
      });
    }
    /** E2B at its sandbox limit: every create is rejected with a 429. */
    const fullE2b = () =>
      e2bBackendWith(async () => {
        throw new RateLimitError('429: sandbox limit reached');
      });
    const titles = (fn: unknown) =>
      (fn as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0].output?.title as string);

    it('re-queues the review and shows a waiting check when E2B is full (429)', async () => {
      const handle = await fakeCheckout();
      dirs.push(handle.dir);
      const { deps, github } = baseDeps(handle, { openWorkspace: fullE2b() });
      const enqueue = deps.jobs.enqueue as ReturnType<typeof vi.fn>;
      const before = Date.now();

      // Resolves: no throw, so pg-boss spends no retry.
      await expect(makeReviewPrHandler(deps)({ id: 'busy1', data: JOB })).resolves.toBeUndefined();

      expect(enqueue).toHaveBeenCalledOnce();
      const [queue, data, options] = enqueue.mock.calls[0]!;
      expect(queue).toBe('review-pr');
      // Same job, same check run, and the moment the wait began.
      expect(data).toMatchObject({ ...JOB, checkRunId: 555 });
      expect(data.capacityWaitSince).toBeGreaterThanOrEqual(before);
      expect(options.retryLimit).toBe(10);
      expect(options.startAfterSeconds).toBeGreaterThanOrEqual(30);
      expect(options.startAfterSeconds).toBeLessThanOrEqual(45);

      expect(titles(github.updateCheckRun)).toContain(
        'Tently review — Waiting for review capacity',
      );
      expect(github.completeCheckRun).not.toHaveBeenCalled();
    });

    it('keeps the original wait start across re-queues', async () => {
      const handle = await fakeCheckout();
      dirs.push(handle.dir);
      const { deps } = baseDeps(handle, { openWorkspace: fullE2b() });
      const since = Date.now() - 10 * 60_000;

      await makeReviewPrHandler(deps)({
        id: 'busy2',
        data: { ...JOB, checkRunId: 900, capacityWaitSince: since },
      });

      const [, data] = (deps.jobs.enqueue as ReturnType<typeof vi.fn>).mock.calls[0]!;
      expect(data).toMatchObject({ checkRunId: 900, capacityWaitSince: since });
    });

    it('fails the check with a clear message after 30 minutes of waiting, without re-queueing', async () => {
      const handle = await fakeCheckout();
      dirs.push(handle.dir);
      const { deps, github } = baseDeps(handle, { openWorkspace: fullE2b() });

      await expect(
        makeReviewPrHandler(deps)({
          id: 'busy3',
          data: {
            ...JOB,
            checkRunId: 900,
            capacityWaitSince: Date.now() - CAPACITY_WAIT_LIMIT_MS - 1,
          },
        }),
      ).resolves.toBeUndefined();

      expect(deps.jobs.enqueue).not.toHaveBeenCalled();
      expect(github.completeCheckRun).toHaveBeenCalledOnce();
      expect(github.completeCheckRun).toHaveBeenCalledWith(
        expect.objectContaining({
          checkRunId: 900,
          conclusion: 'failure',
          output: expect.objectContaining({
            summary: 'No review capacity became free within 30 minutes.',
          }),
        }),
      );
    });

    it('treats any other sandbox error as before: failed check, thrown for retry', async () => {
      const handle = await fakeCheckout();
      dirs.push(handle.dir);
      const { deps, github } = baseDeps(handle, {
        openWorkspace: e2bBackendWith(async () => {
          throw new Error('e2b: template not found');
        }),
      });

      await expect(makeReviewPrHandler(deps)({ id: 'err1', data: JOB })).rejects.toThrow(
        /template not found/,
      );

      expect(deps.jobs.enqueue).not.toHaveBeenCalled();
      expect(github.completeCheckRun).toHaveBeenCalledWith(
        expect.objectContaining({ conclusion: 'failure' }),
      );
    });

    it('on shutdown kills the sandbox and marks the check interrupted, not failed', async () => {
      const handle = await fakeCheckout();
      dirs.push(handle.dir);
      const sandbox = fakeSandbox({ id: 'live' });
      const fleet = fakeFleet(sandbox);
      const shutdown = new AbortController();
      const { deps, github } = baseDeps(handle, {
        openWorkspace: e2bBackendWith(fleet.create, fleet.fetch),
        shutdownSignal: shutdown.signal,
        // The fake below never settles; don't wait out the wind-down window.
        workSettleMs: 0,
        // A review still running when the worker runs out of drain time.
        runReview: vi.fn(async () => {
          shutdown.abort();
          return new Promise<never>(() => {});
        }),
      });

      await expect(
        makeReviewPrHandler(deps)({ id: 'stop1', data: { ...JOB, checkRunId: 900 } }),
      ).rejects.toBeInstanceOf(JobInterruptedError);

      expect(sandbox.sandbox.kill).toHaveBeenCalledOnce();
      expect(titles(github.updateCheckRun).at(-1)).toBe('Tently review — Interrupted, retrying');
      expect(github.completeCheckRun).not.toHaveBeenCalled();
    });

    it('on timeout aborts the in-flight model call and posts nothing', async () => {
      const handle = await fakeCheckout();
      dirs.push(handle.dir);
      // A model call that only ends when its abort signal fires.
      let callSignal: AbortSignal | undefined;
      const model = {
        specificationVersion: 'v4',
        provider: 'fake',
        modelId: 'fake',
        supportedUrls: {},
        doGenerate: (options: { abortSignal?: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            callSignal = options.abortSignal;
            options.abortSignal?.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      };
      const { deps, findings, github } = baseDeps(handle, {
        jobTimeoutMs: 20,
        getModel: (() => model) as unknown as GetModel,
        runReview: vi.fn(async (_input: ReviewInput, reviewDeps: { getModel: GetModel }) => {
          await generateText({ model: reviewDeps.getModel('judge'), prompt: 'p', maxRetries: 0 });
          return { findings: [FINDING], steps: 1, stopReason: 'completed' as const };
        }),
      });

      await makeReviewPrHandler(deps)({ id: 'slow1', data: JOB }).catch(() => undefined);

      expect(callSignal?.aborted).toBe(true);
      expect(findings.created).toHaveLength(0);
      expect(github.completeCheckRun).toHaveBeenCalledWith(
        expect.objectContaining({ conclusion: 'failure' }),
      );
    });
  });

  describe('orchestrated mode', () => {
    it('builds the preamble and runs the orchestrated reviewer instead of the loop', async () => {
      const handle = await fakeCheckout();
      dirs.push(handle.dir);
      const runOrchestratedReview = vi.fn(async (input: OrchestrateInput) => {
        expect(input.prompts).toEqual({
          plan: 'PLAN',
          investigate: 'INVESTIGATE',
          synthesize: 'SYNTHESIZE',
          verify: 'VERIFY',
        });
        // The preamble was actually built (Stage A ran) before the orchestrator.
        expect(input.preamble).toMatchObject({ risk: 'LOW', fileChanges: [] });
        return {
          findings: [FINDING],
          plan: { hypotheses: [] },
          packets: [],
          investigatorRuns: [{ hypothesisId: 'h1', turns: 3, toolCallLog: ['grep'] }],
        };
      });
      const { deps, findings, github } = baseDeps(handle, {
        reviewerMode: 'orchestrated',
        runOrchestratedReview,
        embedder: fakeEmbedder(),
      });

      await makeReviewPrHandler(deps)({ id: 'orch1', data: JOB });

      expect(deps.runReview).not.toHaveBeenCalled();
      expect(runOrchestratedReview).toHaveBeenCalledOnce();
      expect(findings.created).toHaveLength(1);
      expect(github.postReviewComment).toHaveBeenCalledOnce();
      const complete = (github.completeCheckRun as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(complete.output.text).toContain('### Findings');
      // Customer-facing: no model usage, spend, or agent internals on the check.
      expect(complete.output.summary).not.toMatch(/cost|tok/i);
      expect(complete.output.text).not.toMatch(/model|tokens|cost|agent steps|stop reason/i);
    });

    it('posts a clean success check when the orchestrated reviewer finds nothing', async () => {
      const handle = await fakeCheckout();
      const { deps, github } = baseDeps(handle, {
        reviewerMode: 'orchestrated',
        runOrchestratedReview: vi.fn(async () => ({
          findings: [],
          plan: { hypotheses: [] },
          packets: [],
          investigatorRuns: [],
        })),
        embedder: fakeEmbedder(),
      });

      await makeReviewPrHandler(deps)({ id: 'orch2', data: JOB });

      const complete = (github.completeCheckRun as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(complete.conclusion).toBe('success');
      expect(github.postReviewComment).toHaveBeenCalledOnce();
      expect(handle.cleanup).toHaveBeenCalledOnce();
    });
  });

  describe('port mode', () => {
    it('runs the reviewer-2 port and flows its findings through postReview', async () => {
      const handle = await fakeCheckout();
      const runPortReview = vi.fn(
        async (): Promise<ReviewResult> => ({
          findings: [DRIFT_FINDING],
          steps: 2,
          stopReason: 'completed',
        }),
      );
      const { deps, findings, github } = baseDeps(handle, {
        reviewerMode: 'port',
        runPortReview,
      });

      await makeReviewPrHandler(deps)({ id: 'port1', data: JOB });

      // The port ran instead of the loop, with the PR's diff, title and description.
      expect(deps.runReview).not.toHaveBeenCalled();
      expect(runPortReview).toHaveBeenCalledOnce();
      const [input] = runPortReview.mock.calls[0]!;
      expect(input.diff).toContain('diff --git');
      expect(input.title).toBe('Rename foo');
      expect(input.prDescription).toBe('Renames foo to bar across the package.');

      // The DRIFT finding was persisted and posted through the shared path.
      expect(findings.created).toHaveLength(1);
      expect(findings.created[0]!.finding.category).toBe('DRIFT');
      expect(github.postReviewComment).toHaveBeenCalledOnce();

      // MEDIUM severity is non-blocking (only HIGH/CRITICAL block).
      const complete = (github.completeCheckRun as ReturnType<typeof vi.fn>).mock.calls[0]![0];
      expect(complete.conclusion).toBe('neutral');
      expect(handle.cleanup).toHaveBeenCalledOnce();
    });
  });
});

describe('usage', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs) await rm(d, { recursive: true, force: true });
    dirs.length = 0;
  });

  const REQUESTED_AT = Date.parse('2026-10-11T08:00:00Z');
  const SPEND = {
    calls: 6,
    inputTokens: 12_000,
    outputTokens: 900,
    cachedInputTokens: 30_000,
    costUsd: 0.042,
    orgCostUsd: 0,
    keySources: ['platform' as const],
  };

  /** Deps with a usage ledger + trace spend wired, the repo carrying its GitHub id. */
  async function usageDeps(overrides: Partial<ReviewPrDeps> = {}) {
    const handle = await fakeCheckout();
    dirs.push(handle.dir);
    const usage = { recordRun: vi.fn(async (_run: RecordReviewRunInput) => {}) };
    const traceUsage = { take: vi.fn(() => SPEND) };
    const built = baseDeps(handle, {
      usage,
      traceUsage,
      repos: {
        findById: vi.fn(
          async () =>
            ({
              id: REPO,
              githubRepoId: 4242,
              fullName: JOB.fullName,
              reviewCheckMode: 'advisory',
              enabled: true,
            }) as Repo,
        ),
      } as unknown as RepoRepository,
      ...overrides,
    });
    return { ...built, usage, traceUsage, handle };
  }

  it('records the completed review with its spend, under the trace id', async () => {
    const { deps, usage, traceUsage } = await usageDeps();

    await makeReviewPrHandler(deps)({ id: 'ok1', data: { ...JOB, requestedAt: REQUESTED_AT } });

    expect(usage.recordRun).toHaveBeenCalledOnce();
    const run = usage.recordRun.mock.calls[0]![0];
    expect(run).toMatchObject({
      orgId: ORG,
      repoId: REPO,
      githubRepoId: 4242,
      repoFullName: JOB.fullName,
      prNumber: 7,
      headSha: JOB.headSha,
      prTitle: 'Rename foo',
      prAuthor: 'octocat',
      status: 'completed',
      requestedAt: new Date(REQUESTED_AT),
      findingsCount: 1,
      usage: {
        llmCalls: 6,
        inputTokens: 12_000,
        outputTokens: 900,
        cachedInputTokens: 30_000,
        costUsd: 0.042,
        orgCostUsd: 0,
        keySource: 'platform',
      },
    });
    expect(traceUsage.take).toHaveBeenCalledWith(run.id);
    expect(deps.jobs.enqueue).not.toHaveBeenCalled();
  });

  it('records a failed attempt with what it spent, then rethrows for retry', async () => {
    const { deps, usage } = await usageDeps({
      runReview: vi.fn(async () => {
        throw new Error('reviewer boom');
      }),
    });

    await expect(makeReviewPrHandler(deps)({ id: 'f1', data: JOB })).rejects.toThrow(
      'reviewer boom',
    );
    expect(usage.recordRun).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        usage: expect.objectContaining({ costUsd: 0.042 }),
      }),
    );
  });

  it('records nothing when no sandbox is free (the review never started)', async () => {
    const { deps, usage, traceUsage } = await usageDeps({
      openWorkspace: vi.fn(async () => {
        throw new SandboxBusyError('all sandboxes busy');
      }),
    });

    await makeReviewPrHandler(deps)({ id: 'b1', data: JOB });

    // The trace's spend so far is dropped, not left behind.
    expect(traceUsage.take).toHaveBeenCalledOnce();
    expect(usage.recordRun).not.toHaveBeenCalled();
  });

  it('records the all-in cost: model and sandbox time', async () => {
    const { deps, usage, handle } = await usageDeps({
      reviewerMode: 'port',
      runPortReview: vi.fn(async () => ({
        findings: [],
        steps: 2,
        stopReason: 'completed' as const,
      })),
    });
    // A sandbox-backed workspace that reports its lifetime when killed.
    deps.openWorkspace = vi.fn(async (args) => ({
      headSha: JOB.headSha,
      mergeBase: handle.mergeBase,
      codeGraph: { index: vi.fn(), close: vi.fn() } as never,
      workspace: { readFile: vi.fn(), grep: vi.fn() } as never,
      cleanup: async () => {
        args.onSandboxStopped?.({ seconds: 180, cpuCount: 1, memoryMB: 2048 });
      },
    }));

    await makeReviewPrHandler(deps)({ id: 'cost1', data: JOB });

    const run = usage.recordRun.mock.calls[0]![0] as {
      status: string;
      sandbox: { seconds: number; costUsd: number };
      usage: { costUsd: number };
    };
    expect(run.status).toBe('completed');
    // 180 s on the base tier: 180 × (0.000014 + 2 × 0.0000045).
    expect(run.sandbox.seconds).toBe(180);
    expect(run.sandbox.costUsd).toBeCloseTo(0.00414, 8);
    expect(run.usage.costUsd).toBe(0.042);
  });

  it('a ledger outage never fails a review that already posted', async () => {
    const { deps, github, usage } = await usageDeps();
    usage.recordRun.mockRejectedValueOnce(new Error('db down'));

    await expect(makeReviewPrHandler(deps)({ id: 'd1', data: JOB })).resolves.toBeUndefined();
    expect(github.completeCheckRun).toHaveBeenCalledWith(
      expect.objectContaining({ conclusion: 'neutral' }),
    );
  });
});

describe('review failure copy', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs) await rm(d, { recursive: true, force: true });
    dirs.length = 0;
  });

  /** Deps whose review throws `error`, with a usage ledger to see the attempt recorded. */
  async function failingDeps(error: Error) {
    const handle = await fakeCheckout();
    dirs.push(handle.dir);
    const usage = { recordRun: vi.fn(async (_run: RecordReviewRunInput) => {}) };
    const built = baseDeps(handle, {
      usage,
      settingsUrl: 'https://app.tently.dev/settings',
      runReview: vi.fn(async () => {
        throw error;
      }),
    });
    const completed = () =>
      (built.deps.github.completeCheckRun as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    return { ...built, usage, completed };
  }

  it('shows copy, never the raw error, and still retries an internal failure', async () => {
    const raw =
      'Invalid `prisma.finding.create()` invocation: connection to db.internal:5432 refused';
    const { deps, usage, completed } = await failingDeps(new Error(raw));

    await expect(makeReviewPrHandler(deps)({ id: 'job-77', data: JOB })).rejects.toThrow(raw);

    const check = completed();
    expect(check.conclusion).toBe('failure');
    expect(check.output.title).toBe('Tently review failed');
    expect(check.output.summary).toBe(
      "Something went wrong on our side, so this review didn't finish.",
    );
    expect(check.output.text).toContain('Reference: `job-77`');
    expect(JSON.stringify(check)).not.toMatch(/prisma|db\.internal|5432/);
    expect(usage.recordRun).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed', error: expect.stringContaining('prisma') }),
    );
  });

  it('never quotes the model output an AI SDK parse error carries', async () => {
    const parse = Object.assign(
      new Error('JSON parsing failed: Text: [{"evidence":"const SECRET_ALGO = 1"}]'),
      { name: 'AI_JSONParseError' },
    );
    const { deps, completed } = await failingDeps(new Error('synthesize failed', { cause: parse }));
    await expect(makeReviewPrHandler(deps)({ id: 'job-78', data: JOB })).rejects.toThrow();
    expect(JSON.stringify(completed())).not.toContain('SECRET_ALGO');
  });

  it("tells the workspace its own key failed, links settings, and doesn't retry", async () => {
    const credits = Object.assign(new Error('Insufficient credits'), {
      name: 'AI_APICallError',
      statusCode: 402,
    });
    markLlmKeySource(credits, 'org');
    const { deps, usage, completed } = await failingDeps(credits);

    await makeReviewPrHandler(deps)({ id: 'job-79', data: JOB });

    const check = completed();
    expect(check.conclusion).toBe('failure');
    expect(check.output.summary).toMatch(/OpenRouter API key was rejected, has run out of credits/);
    expect(check.output.text).toMatch(/\(https:\/\/app\.tently\.dev\/settings\?ws=[0-9a-f-]+\)/);
    expect(check.output.text).toMatch(/applies within a minute/);
    expect(check.output.text).not.toContain('Insufficient credits');
    expect(usage.recordRun).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }));
  });

  it('blames our provider, not the workspace, when the platform key fails', async () => {
    const credits = Object.assign(new Error('Insufficient credits'), {
      name: 'AI_APICallError',
      statusCode: 402,
    });
    markLlmKeySource(credits, 'platform');
    const { deps, completed } = await failingDeps(credits);
    await expect(makeReviewPrHandler(deps)({ id: 'job-80', data: JOB })).rejects.toBe(credits);
    expect(completed().output.summary).toBe(
      "Tently couldn't reach its AI provider, so this review didn't finish.",
    );
  });

  it('keeps blocking a too-large PR in blocking mode, without retrying', async () => {
    // baseDeps' repo is in blocking mode: `neutral` would pass a required check
    // and let the PR merge with no review at all.
    const { deps, usage, completed } = await failingDeps(
      new RepoTooLargeError('checkout of acme/api PR #7 is 3000000000 bytes, over the cap'),
    );
    await makeReviewPrHandler(deps)({ id: 'job-81', data: JOB });
    const check = completed();
    expect(check.conclusion).toBe('action_required');
    expect(check.output.title).toBe('Tently review skipped — too large');
    expect(check.output.text).not.toContain('3000000000');
    expect(check.output.text).not.toContain('@tently.dev');
    expect(usage.recordRun).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }));
  });

  it('skips a too-large PR as neutral in advisory mode', async () => {
    const { deps, completed } = await failingDeps(new RepoTooLargeError('over the cap'));
    deps.repos = {
      findById: vi.fn(
        async () =>
          ({
            id: REPO,
            fullName: JOB.fullName,
            reviewCheckMode: 'advisory',
            enabled: true,
          }) as Repo,
      ),
    } as unknown as RepoRepository;
    await makeReviewPrHandler(deps)({ id: 'job-82', data: JOB });
    expect(completed().conclusion).toBe('neutral');
  });

  it('never promises a retry it may not make', async () => {
    const { deps, completed } = await failingDeps(new Error('boom'));
    await expect(makeReviewPrHandler(deps)({ id: 'job-83', data: JOB })).rejects.toThrow();
    expect(completed().output.text).not.toMatch(/retries automatically/);
  });
});

describe('resolveReviewerMode', () => {
  it('defaults to port; "loop" and "orchestrated" opt out explicitly', () => {
    expect(resolveReviewerMode({})).toBe('port');
    expect(resolveReviewerMode({ REVIEWER_MODE: 'loop' })).toBe('loop');
    expect(resolveReviewerMode({ REVIEWER_MODE: 'orchestrated' })).toBe('orchestrated');
    expect(resolveReviewerMode({ REVIEWER_MODE: 'port' })).toBe('port');
    expect(resolveReviewerMode({ REVIEWER_MODE: 'nonsense' })).toBe('port');
  });
});
