/**
 * `review-pr` handler — the PR review gate. It is the orchestration that turns a
 * webhook-triggered job into posted findings: gate on the repo being indexed,
 * clone the head commit, build the code graph, run the (pure) reviewer over
 * injected adapters, persist each finding, and report it on the PR.
 *
 * Three ways to run the reviewer, selected by `reviewerMode` (`REVIEWER_MODE` env
 * var, resolved in `buildHandlerDeps`; defaults to `'port'`):
 *  - `'port'` (default) — the `@repo/reviewer-2` port, driven via `runPortReview`
 *    over worker-side adapters; its Python-shaped findings are mapped to
 *    `@repo/core` findings before posting.
 *  - `'loop'` — the original single-loop `runReview`, unchanged.
 *  - `'orchestrated'` — builds the deterministic `ReviewPreamble`
 *    (`buildReviewPreamble`) then runs `runOrchestratedReview` (plan →
 *    investigate → synthesize). All paths post through the same `postReview`.
 *
 * Every dependency is injected (`ReviewPrDeps`) so the unit test drives the whole
 * flow with fakes — no git, no code graph, no DB, no network. The real adapters are
 * assembled once in `buildHandlerDeps` (`../deps.ts`).
 */
import { randomUUID } from 'node:crypto';
import type {
  Decision,
  DecisionRepository,
  Embedder,
  Finding,
  FindingRepository,
  IndexStateRepository,
  JobHandler,
  JobQueue,
  Repo,
  RepoIndexState,
  RepoRepository,
  ReviewRunStatus,
  UsageRepository,
} from '@repo/core';
import {
  INDEX_WAIT_LIMIT_MS,
  INDEX_WAIT_RETRY_SECONDS,
  JOB_NAMES,
  REVIEW_PR_RETRY,
  type ReviewCheckMode,
  type ReviewPrJob,
  type SandboxUsage,
  clampSeverityForEnforcement,
  classifyFailure,
  combineKeySources,
  reviewPrJobSchema,
  sandboxCostUsd,
} from '@repo/core';
import { type CheckRunConclusion, type ReviewCommentItem, renderReviewComment } from '@repo/github';
import { type TraceUsageSink, withAbortSignal } from '@repo/llm';
import { captureError } from '@repo/observability';
import {
  type DecisionSearchDeps,
  type GetModel,
  type OrchestratedReviewResult,
  type ReviewInput,
  type ReviewResult,
  buildReviewPreamble,
  runOrchestratedReview as realRunOrchestratedReview,
  runReview as realRunReview,
} from '@repo/reviewer';
import type { PrCheckout } from '../checkout.js';
import type { CreateCodeGraph } from '../codegraph.js';
import { reviewFailureOutput } from '../failure-copy.js';
import type { GithubPort } from '../github/port.js';
import { DEFAULT_JOB_TIMEOUT_MS, JobInterruptedError, withJobTimeout } from '../job-timeout.js';
import { inWorkspace } from '../links.js';
import { log } from '../logger.js';
import type { LoadReviewPrompts } from '../prompts.js';
import { describeFailure, redactError } from '../redact.js';
import {
  type OpenReviewWorkspace,
  type ReviewWorkspace,
  SandboxBusyError,
  localReviewWorkspace,
} from '../review-workspace.js';
import { runPortReview as realRunPortReview } from '../reviewer2/run.js';
import {
  failedRecently,
  hasUsableIndex,
  indexWaitDelaySeconds,
  requestOnDemandIndex,
} from './index-on-demand.js';
import { passRepoGate } from './repo-gate.js';

/**
 * How long a stopped review's work gets to wind down before its attempt is
 * recorded. Its model calls abort at once; this only bounds a hung tool call.
 * Short, because a shutdown interrupt comes with little drain time left.
 */
const WORK_SETTLE_MS = 5_000;
/** Longest a review waits for a free sandbox before it is reported as failed. */
export const CAPACITY_WAIT_LIMIT_MS = 30 * 60_000;
/** Delay before a waiting review tries again, plus up to this much jitter. */
const CAPACITY_RETRY_SECONDS = 30;
const CAPACITY_RETRY_JITTER_SECONDS = 15;

/** Which reviewer implementation runs. Defaults to `'port'` (the reviewer-2 port). */
export type ReviewerMode = 'loop' | 'orchestrated' | 'port';

/**
 * Resolve `REVIEWER_MODE` from the environment: `'loop'` and `'orchestrated'`
 * opt into those reviewers explicitly; anything else (including unset) is the
 * reviewer-2 port (`'port'`), which is now the default.
 */
export function resolveReviewerMode(env: NodeJS.ProcessEnv = process.env): ReviewerMode {
  return env.REVIEWER_MODE === 'loop'
    ? 'loop'
    : env.REVIEWER_MODE === 'orchestrated'
      ? 'orchestrated'
      : 'port';
}

/** The Langfuse trace label distinguishing which reviewer produced a run. */
export function reviewerLabel(mode: ReviewerMode): string {
  return mode === 'port' ? 'reviewer-2' : `reviewer:${mode}`;
}

export interface ReviewPrDeps {
  repos: RepoRepository;
  indexState: IndexStateRepository;
  findings: FindingRepository;
  decisions: DecisionRepository;
  /** Cost-tracking model factory the reviewer's `generateText` loop drives. */
  getModel: GetModel;
  embedder: Embedder;
  github: GithubPort;
  prCheckout: PrCheckout;
  createCodeGraph: CreateCodeGraph;
  /**
   * Where the PR's source is checked out and indexed (`REVIEW_SANDBOX`). Omitted
   * → the in-process backend built from `prCheckout` + `createCodeGraph`; the
   * composition root passes the E2B backend when the sandbox is enabled.
   */
  openWorkspace?: OpenReviewWorkspace;
  loadReviewPrompts: LoadReviewPrompts;
  /** Per-trace spend totals under the model factory; this review's LLM spend is
   * taken from it by trace id, logged, and recorded on its usage row. Every model
   * call is also traced to Langfuse independently. Optional so tests need not wire it. */
  traceUsage?: Pick<TraceUsageSink, 'take'>;
  /**
   * The usage ledger: every attempt is recorded with its spend. Optional so
   * tests and local runs need not wire it.
   */
  usage?: Pick<UsageRepository, 'recordRun'>;
  /** Workspace settings, linked when the workspace's own model key fails. */
  settingsUrl?: string;
  /** Flushes buffered LLM/embedding telemetry after this job. */
  flushTelemetry?: () => Promise<void>;
  /** Which reviewer runs. Defaults to `resolveReviewerMode()` (env `REVIEWER_MODE`). */
  reviewerMode?: ReviewerMode;
  /** Injectable for tests; defaults to the real single-loop reviewer. */
  runReview?: (
    input: ReviewInput,
    deps: Parameters<typeof realRunReview>[1],
  ) => Promise<ReviewResult>;
  /** Injectable for tests; defaults to the real orchestrated reviewer. */
  runOrchestratedReview?: (
    input: Parameters<typeof realRunOrchestratedReview>[0],
    deps: Parameters<typeof realRunOrchestratedReview>[1],
  ) => Promise<OrchestratedReviewResult>;
  /** Injectable for tests; defaults to the real reviewer-2 port (`REVIEWER_MODE=port`). */
  runPortReview?: (
    input: Parameters<typeof realRunPortReview>[0],
    deps: Parameters<typeof realRunPortReview>[1],
  ) => Promise<ReviewResult>;
  /** How long stopped work gets to wind down. Defaults to {@link WORK_SETTLE_MS}. */
  workSettleMs?: number;
  /** Per-job wall-clock budget. Defaults to {@link DEFAULT_JOB_TIMEOUT_MS}. */
  jobTimeoutMs?: number;
  /** Producer used to put a review back on the queue while every sandbox is busy. */
  jobs: Pick<JobQueue, 'enqueue'>;
  /** Aborted when the worker runs out of drain time; in-flight reviews stop and retry. */
  shutdownSignal?: AbortSignal;
}

export function makeReviewPrHandler(deps: ReviewPrDeps): JobHandler<ReviewPrJob> {
  const runReview = deps.runReview ?? realRunReview;
  const runOrchestratedReview = deps.runOrchestratedReview ?? realRunOrchestratedReview;
  const runPortReview = deps.runPortReview ?? realRunPortReview;
  const reviewerMode = deps.reviewerMode ?? resolveReviewerMode();
  const jobTimeoutMs = deps.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
  const openWorkspace =
    deps.openWorkspace ?? localReviewWorkspace(deps.prCheckout, deps.createCodeGraph);

  return async (job) => {
    const data = reviewPrJobSchema.parse(job.data);
    const {
      orgId,
      repoId,
      installationId,
      fullName,
      prNumber,
      headSha,
      baseRef,
      checkRunId: queuedCheckRunId,
      instruction,
    } = data;

    // Gate 1: the repo may have been disconnected after this job was enqueued
    // (the purge-on-disconnect races the webhook). The repo row is the tenancy
    // root — with it gone, every write below would fail on FK. Complete without
    // throwing: retrying can never succeed and only wastes clone + LLM spend.
    const repo = await deps.repos.findById(orgId, repoId);
    if (!repo) {
      log.info('review: repo disconnected, skipping', { orgId, repoId, fullName, pr: prNumber });
      return;
    }

    // Gate 1b: the repo is on. Off: a neutral check, nothing else.
    const gate = passRepoGate(repo);
    if (!gate.ok) {
      log.info('review: refused by the repository gate', {
        orgId,
        repoId,
        pr: prNumber,
        why: gate.why,
      });
      if (queuedCheckRunId) {
        await deps.github
          .completeCheckRun({
            installationId,
            fullName,
            checkRunId: queuedCheckRunId,
            conclusion: 'neutral',
            output: REPO_OFF_CHECK_OUTPUT,
          })
          .catch((error) => {
            log.warn('review: could not complete the check', { fullName, err: redactError(error) });
          });
      }
      return;
    }

    // Gate 2: the reviewer needs the repo's decision store (READY, or indexed
    // before and being re-indexed). A repo without one — a mention-only repo's
    // first mention, a repo never indexed — is indexed now, ahead of background
    // indexing, and this review waits for it: re-queued every minute rather than
    // retried, so waiting spends none of its retries. Before the timeout window.
    const state = await deps.indexState.get(orgId, repoId);
    if (!hasUsableIndex(state)) {
      await waitForIndex(deps, data, repo, state);
      return;
    }

    // One trace id per review, generated once and spread onto every stage's
    // attribution (`plan`/`investigate`/`synthesize`/`verify` all build their
    // own attribution as `{ ...attribution, stage: ... }`) so a single review
    // shows up as one Langfuse trace instead of scattering across one trace
    // per LLM call.
    const reviewTraceId = randomUUID();
    const attribution = {
      orgId,
      repoId,
      repoName: repo.fullName ?? repoId,
      pr: String(prNumber),
      operation: 'review',
      agent: 'reviewer',
      traceId: reviewTraceId,
      // Tags every LLM call in this run so the Langfuse trace is filterable by
      // which reviewer produced it (e.g. `reviewer-2`).
      label: reviewerLabel(reviewerMode),
    } as const;

    // Held outside `work` so the timeout path can destroy the ephemeral clone
    // (or the sandbox holding it) even while the inner work promise is pending.
    let reviewWorkspace: ReviewWorkspace | undefined;
    const startedAt = performance.now();
    const checkRunId =
      queuedCheckRunId ??
      (
        await deps.github.startCheckRun({
          installationId,
          fullName,
          headSha,
          output: progressOutput('Queued', 'The review worker is preparing the pull request.'),
        })
      ).checkRunId;

    // Usage: what this attempt recorded on its `review_runs` row. Captured as the
    // review progresses so a failure still records what it knew and spent.
    const runStartedAt = new Date();
    let prTitle: string | null = null;
    let prAuthor: string | null = null;
    // Non-model spend, metered as it happens: review sandbox time (reported when
    // each sandbox is killed).
    const sandbox = { seconds: 0, costUsd: 0, used: false };
    const onSandboxStopped = (usage: SandboxUsage) => {
      sandbox.used = true;
      sandbox.seconds += usage.seconds;
      sandbox.costUsd += sandboxCostUsd(usage);
    };
    const recordRun = (
      status: ReviewRunStatus,
      findingsCount: number | null,
      error: string | null = null,
    ) =>
      recordReviewRun(deps, {
        id: reviewTraceId,
        orgId,
        repoId,
        githubRepoId: repo.githubRepoId,
        repoFullName: repo.fullName ?? fullName,
        prNumber,
        headSha,
        prTitle,
        prAuthor,
        status,
        requestedAt: data.requestedAt ? new Date(data.requestedAt) : null,
        startedAt: runStartedAt,
        findingsCount,
        sandbox: sandbox.used ? { seconds: sandbox.seconds, costUsd: sandbox.costUsd } : null,
        error,
      });

    // The review never started (no sandbox free): drop its trace's spend, record
    // nothing.
    const discardUsage = () => {
      deps.traceUsage?.take(reviewTraceId);
    };

    try {
      await withJobTimeout({
        label: `review-pr ${fullName}#${prNumber}`,
        timeoutMs: jobTimeoutMs,
        interrupt: deps.shutdownSignal,
        onTimeout: () => reviewWorkspace?.cleanup(),
        // Let the abandoned work stop (its model calls abort below) before the
        // attempt is recorded, so no finished call's spend lands after the record.
        settleMs: deps.workSettleMs ?? WORK_SETTLE_MS,
        work: async (signal) => {
          // Every model call this review makes stops when the job gives up on it.
          const getModel: GetModel = (tier, callAttribution) =>
            withAbortSignal(deps.getModel(tier, callAttribution), signal);
          await updateReviewProgress(deps, {
            installationId,
            fullName,
            checkRunId,
            stage: 'Preparing workspace',
            detail: 'Checking out the PR head and building its code graph.',
          });
          // 👀 "review underway" indicator, alongside the in-progress Check Run.
          // Best-effort: a failed reaction must never fail the review.
          await deps.github
            .addPrReaction({ installationId, fullName, prNumber })
            .catch(() => undefined);

          // Clone the PR and index it — in-process or in an E2B sandbox. The
          // workspace owns the checkout AND the graph engine (an open SQLite
          // handle / MCP subprocess / sandbox), so its `cleanup` releases both.
          let postedFindings = 0;
          const ws = await openWorkspace({
            installationId,
            fullName,
            prNumber,
            baseRef,
            repoId,
            onSandboxStopped,
          });
          reviewWorkspace = ws;
          // Diff baseline: the merge-base of the base branch and the PR head (the
          // branch point), not the base branch's current tip — consumed by the
          // review's diff/preamble stage so upstream-only changes never get
          // attributed to the PR.
          const { mergeBase, codeGraph, workspace } = ws;
          try {
            await updateReviewProgress(deps, {
              installationId,
              fullName,
              checkRunId,
              stage: 'Analyzing changes',
              detail: 'Reviewing the diff, dependencies, and applicable decisions.',
            });

            const [{ title, author, body, diff }, prompts] = await Promise.all([
              deps.github.getPrDiff({ installationId, fullName, prNumber }),
              deps.loadReviewPrompts(),
            ]);
            prTitle = title;
            prAuthor = author;

            const decisionDeps: DecisionSearchDeps = {
              repo: deps.decisions,
              embedder: deps.embedder,
              orgId,
              repoId,
              attribution,
            };

            const result: ReviewResult =
              reviewerMode === 'loop'
                ? await runReview(
                    { diff, title, systemPrompt: prompts.review } satisfies ReviewInput,
                    {
                      getModel,
                      codeGraph,
                      workspace,
                      attribution,
                      decisions: decisionDeps,
                    },
                  )
                : reviewerMode === 'port'
                  ? // reviewer-2 owns its own system prompt — no prompt loading needed.
                    await runPortReview(
                      { diff, title, instruction, ...(body ? { prDescription: body } : {}) },
                      {
                        getModel,
                        decisions: deps.decisions,
                        embedder: deps.embedder,
                        codeGraph,
                        workspace,
                        mergeBase,
                        orgId,
                        repoId,
                        attribution,
                      },
                    )
                  : await (async () => {
                      const preamble = await buildReviewPreamble(
                        { rawDiff: diff, mergeBase },
                        { codeGraph, workspace, decisions: decisionDeps },
                      );
                      const orchestrated = await runOrchestratedReview(
                        {
                          preamble,
                          prompts: {
                            plan: prompts.plan,
                            investigate: prompts.investigate,
                            synthesize: prompts.synthesize,
                            verify: prompts.verify,
                          },
                        },
                        { getModel, codeGraph, workspace, attribution },
                      );
                      // No single "step count"/"stop reason" for the orchestrated
                      // path — total investigator turns stands in for the former,
                      // and the loop's per-turn cutoff concept doesn't apply here.
                      return {
                        findings: orchestrated.findings,
                        steps: orchestrated.investigatorRuns.reduce((n, r) => n + r.turns, 0),
                        stopReason: 'completed',
                      } satisfies ReviewResult;
                    })();

            await updateReviewProgress(deps, {
              installationId,
              fullName,
              checkRunId,
              stage: 'Publishing results',
              detail: `Review completed in ${result.steps} agent step${result.steps === 1 ? '' : 's'}; posting verified findings.`,
            });

            // A stopped review must not post after its check was closed.
            signal.throwIfAborted();
            await postReview(deps, {
              orgId,
              repoId,
              installationId,
              fullName,
              prNumber,
              headSha,
              result,
              prTitle: title,
              author,
              checkRunId,
              checkMode: repo.reviewCheckMode,
              durationMs: performance.now() - startedAt,
            });
            postedFindings = result.findings.length;
          } finally {
            // Best-effort and idempotent: a failed cleanup must never fail a
            // completed review.
            await ws.cleanup();
          }
          // Recorded after cleanup so the sandbox's full lifetime is in its cost.
          await recordRun('completed', postedFindings);
        },
      });
    } catch (error) {
      // Every sandbox is busy: hand the job back to the queue with a delay rather
      // than hold a review slot waiting, and finish without throwing so no retry
      // is spent. The same check run rides along, so the PR shows one check.
      if (error instanceof SandboxBusyError) {
        const since = data.capacityWaitSince ?? Date.now();
        const waitedMs = Date.now() - since;
        if (waitedMs < CAPACITY_WAIT_LIMIT_MS) {
          await deps.jobs.enqueue(
            JOB_NAMES.reviewPr,
            { ...data, checkRunId, capacityWaitSince: since },
            {
              ...REVIEW_PR_RETRY,
              startAfterSeconds:
                CAPACITY_RETRY_SECONDS +
                Math.floor(Math.random() * (CAPACITY_RETRY_JITTER_SECONDS + 1)),
            },
          );
          discardUsage();
          await updateReviewProgress(deps, {
            installationId,
            fullName,
            checkRunId,
            stage: 'Waiting for review capacity',
            detail:
              'All review sandboxes are busy. This review starts automatically when one is free.',
          });
          log.info('review: waiting for sandbox capacity', { repoId, pr: prNumber, waitedMs });
          return;
        }
        log.warn('review: gave up waiting for sandbox capacity', {
          repoId,
          pr: prNumber,
          waitedMs,
        });
        // Returns without throwing (no retry), so the job wrapper never sees it.
        captureError(error, { tags: { stage: 'sandbox-capacity' }, extra: { waitedMs } });
        discardUsage();
        await deps.github
          .completeCheckRun({
            installationId,
            fullName,
            checkRunId,
            conclusion: 'failure',
            output: {
              title: 'Tently review failed',
              summary: `No review capacity became free within ${CAPACITY_WAIT_LIMIT_MS / 60_000} minutes.`,
              text: 'Tently was too busy to start this review. Push a new commit or comment `@tently review` to try again.',
            },
          })
          .catch(() => undefined);
        return;
      }
      // Worker shutdown, not a fault in this review: leave the check in progress
      // and let pg-boss retry it on the next worker.
      if (error instanceof JobInterruptedError) {
        log.warn('review: interrupted by worker shutdown, will retry', { repoId, pr: prNumber });
        await recordRun('interrupted', null, describeFailure(error));
        const output = progressOutput(
          'Interrupted, retrying',
          'The review worker restarted before this review finished. It will run again automatically.',
        );
        // The retry reuses the queued check. One this attempt created itself is not
        // in the job data, so the retry would open another: close this one.
        await (queuedCheckRunId
          ? deps.github.updateCheckRun({ installationId, fullName, checkRunId, output })
          : deps.github.completeCheckRun({
              installationId,
              fullName,
              checkRunId,
              conclusion: 'neutral',
              output,
            })
        ).catch(() => undefined);
        throw error;
      }
      // The raw error is for the usage ledger, logs and Sentry; the PR gets
      // copy for what kind of failure it was (`failure-copy.ts`).
      await recordRun('failed', null, describeFailure(error));
      const failure = classifyFailure(error);
      const { conclusion, ...output } = reviewFailureOutput(failure.kind, {
        reference: job.id,
        checkMode: repo.reviewCheckMode,
        settingsUrl: inWorkspace(deps.settingsUrl, orgId),
      });
      await deps.github
        .completeCheckRun({ installationId, fullName, checkRunId, conclusion, output })
        .catch(() => undefined);
      if (!failure.retryable) {
        // Retrying can't help (too large, or the workspace's own key needs
        // fixing): finish without throwing.
        log.warn('review: failed, not retrying', {
          repoId,
          pr: prNumber,
          kind: failure.kind,
          err: redactError(error),
        });
        return;
      }
      throw error;
    } finally {
      await deps.flushTelemetry?.().catch(() => undefined);
    }
  };
}

/**
 * The finding's cited decision, or null when it cites none / can't resolve.
 * Supplies both the human-readable title (so the comment shows a title, not a
 * bare UUID) and the enforcement class that caps the finding's severity.
 */
async function lookupCitedDecision(
  deps: ReviewPrDeps,
  orgId: string,
  finding: Finding,
): Promise<Decision | null> {
  if (!finding.decisionId) return null;
  return deps.decisions.findById(orgId, finding.decisionId).catch(() => null);
}

/** Persist + post every finding, wrapped in a Check Run that reflects the outcome. */
async function postReview(
  deps: ReviewPrDeps,
  args: {
    orgId: string;
    repoId: string;
    installationId: number;
    fullName: string;
    prNumber: number;
    headSha: string;
    result: ReviewResult;
    /** PR title captured from the diff fetch, persisted on each finding. */
    prTitle: string;
    /** PR author login captured from the same fetch (null if unknown). */
    author: string | null;
    /** The in-progress check created before any expensive review work begins. */
    checkRunId: number;
    /** The repo's check mode — decides whether findings block (see `conclusionFor`). */
    checkMode: ReviewCheckMode;
    /** Wall-clock time from check creation to final report. */
    durationMs: number;
  },
): Promise<void> {
  const {
    orgId,
    repoId,
    installationId,
    fullName,
    prNumber,
    headSha,
    result,
    prTitle,
    author,
    checkRunId,
    checkMode,
    durationMs,
  } = args;

  // Persist every finding (for the dashboard / idempotent job retries), resolving
  // each cited decision's title so the comment shows the title, not a bare UUID.
  const items: Array<ReviewCommentItem & { storedId: string }> = [];
  for (const rawFinding of result.findings) {
    const decision = await lookupCitedDecision(deps, orgId, rawFinding);
    const decisionTitle = decision?.title ?? null;
    // Cap severity by the cited decision's enforcement class before anything is
    // persisted or posted. The reviewer picks severity freely, so without this an
    // ADVISORY rule ("modules should stay under ~300 lines") met by a 305-line
    // file lands as a HIGH drift finding — a correct detection reported at a
    // severity that makes teams mute the bot. Applied here rather than in a
    // prompt because every reviewer mode funnels through this one path.
    const severity = clampSeverityForEnforcement(rawFinding.severity, decision?.enforcement);
    const clamped = severity === rawFinding.severity ? rawFinding : { ...rawFinding, severity };
    const finding =
      decisionTitle && clamped.decisionId && clamped.body.includes(clamped.decisionId)
        ? { ...clamped, body: clamped.body.split(clamped.decisionId).join(decisionTitle) }
        : clamped;
    const stored = await deps.findings.create({
      orgId,
      repoId,
      prNumber,
      commitSha: headSha,
      finding,
      author,
      prTitle,
    });
    items.push({ finding, decisionTitle, storedId: stored.id });
  }

  // Post the whole review as ONE PR comment (all findings), upserted via a hidden
  // marker so re-runs update it in place instead of stacking duplicates. Posted
  // even with zero findings, so the PR always carries a visible review verdict.
  const body = renderReviewComment({
    items: items.map(({ finding, decisionTitle }) => ({ finding, decisionTitle })),
    prTitle,
  });
  const posted = await deps.github.postReviewComment({ installationId, fullName, prNumber, body });
  // Point every finding row at the single review comment.
  for (const item of items) {
    await deps.findings.setGithubCommentId(orgId, item.storedId, posted.githubCommentId);
  }

  await deps.github.completeCheckRun({
    installationId,
    fullName,
    checkRunId,
    conclusion: conclusionFor(result, checkMode),
    output: {
      title: 'Tently review',
      summary: summaryFor(result),
      text: detailsFor(result, durationMs),
    },
  });
}

/**
 * Gate 2's wait: start the repo's index if nothing is building it, show that on
 * the PR's check, and re-queue the review to look again in a minute. Gives up
 * with a neutral check (never a red one: this isn't the PR's fault) when access
 * is gone, the index failed (lately, or after we asked for it), or it took
 * longer than {@link INDEX_WAIT_LIMIT_MS}.
 */
async function waitForIndex(
  deps: ReviewPrDeps,
  data: ReviewPrJob,
  repo: Repo,
  state: RepoIndexState | null,
): Promise<void> {
  const { orgId, repoId, installationId, fullName, prNumber, headSha } = data;
  const since = data.indexWaitSince;
  const firstLook = since === undefined;
  // A mention or webhook usually opened the check already; open one if not, so
  // the PR shows why nothing has happened yet.
  const checkRunId =
    data.checkRunId ??
    (
      await deps.github
        .startCheckRun({
          installationId,
          fullName,
          headSha,
          output: progressOutput('Indexing this repository first', INDEXING_FIRST_DETAIL),
        })
        .catch((error) => {
          log.warn('review: could not open the check while waiting for the index', {
            fullName,
            err: redactError(error),
          });
          return undefined;
        })
    )?.checkRunId;
  const stop = async (title: string, summary: string): Promise<void> => {
    if (checkRunId === undefined) return;
    await deps.github
      .completeCheckRun({
        installationId,
        fullName,
        checkRunId,
        conclusion: 'neutral',
        output: { title, summary },
      })
      .catch((error) => {
        log.warn('review: could not complete the check', { fullName, err: redactError(error) });
      });
  };

  if (state?.status === 'DISCONNECTED') {
    log.info('review: repo disconnected on GitHub, not reviewed', { orgId, repoId, pr: prNumber });
    await stop(
      "Not reviewed — Tently can't reach this repository",
      'Tently no longer has access to this repository on GitHub. Give the Tently app access to it again, then comment `@tently review`.',
    );
    return;
  }

  const waitedMs = firstLook ? 0 : Date.now() - since;
  // FAILED after we asked for the index: it failed while we waited (asking
  // reset it to PENDING).
  if (!firstLook && (waitedMs >= INDEX_WAIT_LIMIT_MS || state?.status === 'FAILED')) {
    log.warn('review: gave up waiting for the index', {
      orgId,
      repoId,
      pr: prNumber,
      waitedMs,
      status: state?.status ?? 'MISSING',
    });
    await stop(
      'Not reviewed — indexing did not finish',
      "Tently couldn't finish indexing this repository in time, so this pull request wasn't reviewed. Comment `@tently review` to try again.",
    );
    return;
  }
  if (failedRecently(state)) {
    log.info('review: index failed lately, not re-run yet', { orgId, repoId, pr: prNumber });
    await stop(
      'Not reviewed — indexing this repository failed',
      'Tently tries indexing it again on a pull request after an hour, or a workspace owner can retry it now from the Tently dashboard.',
    );
    return;
  }

  // Asked again on every look (a no-op while one is queued or running), so an
  // index job lost meanwhile — purged, cancelled — is queued again.
  if (!(await requestOnDemandIndex(deps, repo, state))) {
    log.warn('review: repo has no installation, cannot be indexed', { orgId, repoId });
    await stop(
      'Not reviewed — repository not connected',
      "This repository isn't connected through the Tently GitHub app, so Tently can't index it. Reconnect it from the Tently dashboard.",
    );
    return;
  }

  await deps.jobs.enqueue(
    JOB_NAMES.reviewPr,
    {
      ...data,
      ...(checkRunId === undefined ? {} : { checkRunId }),
      indexWaitSince: since ?? Date.now(),
    },
    { ...REVIEW_PR_RETRY, startAfterSeconds: indexWaitDelaySeconds(INDEX_WAIT_RETRY_SECONDS) },
  );
  // Said once: a check update every minute would spend the installation's
  // GitHub budget the index is waiting for.
  if (firstLook && checkRunId !== undefined) {
    await updateReviewProgress(deps, {
      installationId,
      fullName,
      checkRunId,
      stage: 'Indexing this repository first',
      detail: INDEXING_FIRST_DETAIL,
    });
  }
  log.info('review: waiting for the index', {
    orgId,
    repoId,
    pr: prNumber,
    waitedMs,
    status: state?.status ?? 'MISSING',
  });
}

const INDEXING_FIRST_DETAIL =
  "Tently is building this repository's decision index — a one-time step that usually takes a few minutes. The review starts as soon as it's ready.";

/** The neutral check a review refused by the repository gate (the repo is off) ends with. */
const REPO_OFF_CHECK_OUTPUT = {
  title: 'Not reviewed — Tently is off for this repository',
  summary: 'A workspace owner can turn it on in the Tently dashboard.',
};

/** Best-effort status snapshots keep the Checks tab understandable during a long review. */
async function updateReviewProgress(
  deps: ReviewPrDeps,
  args: {
    installationId: number;
    fullName: string;
    checkRunId: number;
    stage: string;
    detail: string;
  },
): Promise<void> {
  await deps.github
    .updateCheckRun({
      installationId: args.installationId,
      fullName: args.fullName,
      checkRunId: args.checkRunId,
      output: progressOutput(args.stage, args.detail),
    })
    .catch((error) => {
      log.warn('review: could not update GitHub check progress', {
        fullName: args.fullName,
        err: redactError(error),
      });
    });
}

export function progressOutput(
  stage: string,
  detail: string,
): { title: string; summary: string; text: string } {
  return {
    title: `Tently review — ${stage}`,
    summary: detail,
    text: [
      '### Review in progress',
      '',
      `**Current stage:** ${stage}`,
      '',
      detail,
      '',
      'This check updates as Tently prepares the workspace, analyzes the change, and publishes verified findings.',
    ].join('\n'),
  };
}

/**
 * Map a review outcome to a Check Run conclusion, honoring the repo's check mode.
 * A clean PR is always `success`. In `advisory` mode (default) findings never
 * block — they conclude `neutral`. In `blocking` mode a HIGH/CRITICAL finding
 * concludes `action_required` (gating a required check); lesser findings stay
 * `neutral`.
 */
function conclusionFor(result: ReviewResult, checkMode: ReviewCheckMode): CheckRunConclusion {
  if (result.findings.length === 0) return 'success';
  if (checkMode === 'advisory') return 'neutral';
  const blocking = result.findings.some((f) => f.severity === 'HIGH' || f.severity === 'CRITICAL');
  return blocking ? 'action_required' : 'neutral';
}

// The Check Run is customer-facing: it reports the verdict, never our model
// usage or spend. That stays internal — the `review: cost` log line and Langfuse.
function summaryFor(result: ReviewResult): string {
  const n = result.findings.length;
  return n === 0
    ? 'No regressions or decision drift found.'
    : `${n} finding${n === 1 ? '' : 's'} reported.`;
}

/** Human-readable final Check Run details — GitHub renders this below the summary. */
function detailsFor(result: ReviewResult, durationMs: number): string {
  const findingLines =
    result.findings.length === 0
      ? ['- No verified regressions or decision-drift findings.']
      : result.findings.map((finding) => {
          const line = finding.location.line ? `:${finding.location.line}` : '';
          return `- **${finding.severity}** — ${finding.title} (\`${finding.location.path}${line}\`)`;
        });
  const durationSeconds = (durationMs / 1_000).toFixed(1);

  return ['### Findings', '', ...findingLines, '', `Reviewed in ${durationSeconds}s.`].join('\n');
}

/**
 * Record one finished review attempt on the usage ledger, with this trace's model
 * spend. Best-effort: a ledger failure must never fail or retry a review that
 * already posted.
 */
async function recordReviewRun(
  deps: ReviewPrDeps,
  run: {
    id: string;
    orgId: string;
    repoId: string;
    githubRepoId: number;
    repoFullName: string;
    prNumber: number;
    headSha: string;
    prTitle: string | null;
    prAuthor: string | null;
    status: ReviewRunStatus;
    requestedAt: Date | null;
    startedAt: Date;
    findingsCount: number | null;
    sandbox: { seconds: number; costUsd: number } | null;
    /** Redacted failure description (failed / interrupted attempts). */
    error: string | null;
  },
): Promise<void> {
  const spend = deps.traceUsage?.take(run.id) ?? null;
  const usage = spend
    ? {
        llmCalls: spend.calls,
        inputTokens: spend.inputTokens,
        outputTokens: spend.outputTokens,
        cachedInputTokens: spend.cachedInputTokens,
        costUsd: spend.costUsd,
        orgCostUsd: spend.orgCostUsd,
        keySource: combineKeySources(spend.keySources),
      }
    : null;
  if (usage || run.sandbox) {
    log.info('review: cost', {
      orgId: run.orgId,
      repoId: run.repoId,
      pr: run.prNumber,
      traceId: run.id,
      status: run.status,
      usd: (usage?.costUsd ?? 0) + (run.sandbox?.costUsd ?? 0),
      modelUsd: usage?.costUsd ?? 0,
      byokUsd: usage?.orgCostUsd ?? 0,
      sandboxUsd: run.sandbox?.costUsd ?? 0,
      sandboxSeconds: run.sandbox ? Math.round(run.sandbox.seconds) : null,
      calls: usage?.llmCalls ?? 0,
      inputTokens: usage?.inputTokens ?? 0,
      outputTokens: usage?.outputTokens ?? 0,
      cachedInputTokens: usage?.cachedInputTokens ?? 0,
    });
  }
  if (!deps.usage) return;
  try {
    await deps.usage.recordRun({ ...run, finishedAt: new Date(), usage });
  } catch (error) {
    log.error('review: could not record usage', {
      orgId: run.orgId,
      traceId: run.id,
      err: redactError(error),
    });
  }
}
