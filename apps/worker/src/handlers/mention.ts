/**
 * `mention` job handler — the worker side of the conversational trigger.
 *
 * The API enqueues a `mention` job for any authorized `@tently …` PR comment. This
 * handler classifies the intent (a cheap model call) and dispatches:
 *
 *  - `review`  → enqueue a `review-pr` job for the resolved head (reusing the
 *                whole review pipeline), bypassing the repo's trigger/branch gates
 *                — the human explicitly asked. Any steering text rides along as the
 *                review `instruction`.
 *  - `answer`  → run the conversational responder over the PR's prior findings +
 *                the decision store (no checkout) and post the reply as a PR
 *                comment. A repo with no index yet is indexed first: one reply
 *                says so, and the mention waits (re-queued) until it's ready.
 *  - `ignore`  → no-op (chatter / thanks). The API already stamped 👀 on receipt.
 *
 * Everything the responder needs is I/O-free at its core: the model + decision
 * store + prior findings are injected. Classification/response are swappable for
 * tests via {@link MentionDeps}.
 */
import { randomUUID } from 'node:crypto';
import type {
  CallAttribution,
  DecisionRepository,
  Embedder,
  FindingRepository,
  IndexStateRepository,
  JobQueue,
  MentionJob,
  PurgedReview,
  RepoRepository,
  ReviewPrJob,
  StoredFinding,
} from '@repo/core';
import type { JobHandler } from '@repo/core';
import {
  INDEX_WAIT_LIMIT_MS,
  INDEX_WAIT_RETRY_SECONDS,
  JOB_NAMES,
  MENTION_RETRY,
  REVIEW_PR_RETRY,
  classifyFailure,
  mentionJobSchema,
} from '@repo/core';
import type { TraceUsageSink } from '@repo/llm';
import { captureError } from '@repo/observability';
import type { GetModel } from '@repo/reviewer';
import { type PriorFinding, classifyMention, respondToMention } from '@repo/reviewer-2';
import { mentionFailureReply } from '../failure-copy.js';
import type { GithubPort } from '../github/port.js';
import { inWorkspace } from '../links.js';
import { log } from '../logger.js';
import { DecisionStoreAdapter } from '../reviewer2/decision-store-adapter.js';
import {
  failedRecently,
  hasUsableIndex,
  indexWaitDelaySeconds,
  requestOnDemandIndex,
} from './index-on-demand.js';
import { passRepoGate } from './repo-gate.js';
import { progressOutput } from './review-pr.js';

/** The narrow deps the mention handler needs — a subset of the worker's, plus the queue. */
export interface MentionDeps {
  getModel: GetModel;
  github: GithubPort;
  decisions: DecisionRepository;
  embedder: Embedder;
  findings: Pick<FindingRepository, 'listByPr'>;
  /** Producer used to dispatch a `review-pr` job when the mention asks for a review. */
  jobs: JobQueue;
  /** The repo row, for indexing it when an answer needs its decisions first. */
  repos: Pick<RepoRepository, 'findById'>;
  /** Whether the repo has a decision index an answer can draw on. */
  indexState: Pick<IndexStateRepository, 'get' | 'ensure' | 'update'>;
  /** Workspace settings, linked when the workspace's own model key fails. */
  settingsUrl?: string;
  /**
   * Per-trace spend under the model factory. The mention's classify + answer
   * calls share one trace; it is taken when the mention ends and logged as
   * `mention: cost` (Langfuse holds the per-call detail).
   */
  traceUsage?: Pick<TraceUsageSink, 'take'>;
  /** Test seam: classify the mention. Defaults to the real classifier. */
  classify?: typeof classifyMention;
  /** Test seam: run the responder. Defaults to the real responder. */
  respond?: typeof respondToMention;
}

/** How much of a finding body to carry into the responder as its summary. */
const FINDING_SUMMARY_BUDGET = 400;

/** Map a stored finding onto the responder's minimal context shape. */
function toPriorFinding(f: StoredFinding): PriorFinding {
  const body = f.body.trim();
  return {
    title: f.title,
    severity: f.severity,
    category: f.category,
    summary:
      body.length > FINDING_SUMMARY_BUDGET ? `${body.slice(0, FINDING_SUMMARY_BUDGET)}…` : body,
  };
}

/**
 * Strip a leading "review" verb from the mention text so it doesn't echo into the
 * reviewer's steering (the intent is already known). "review the migrations" →
 * "the migrations"; a bare "review" → "".
 */
function reviewSteering(instruction: string): string {
  return instruction.replace(/^review\b[:,]?\s*/i, '').trim();
}

/**
 * Close the checks of queued reviews a newer request replaced — a review that
 * was waiting for the repo's index would otherwise stay "in progress" on the PR
 * next to the new one. Best-effort.
 */
export async function closeSupersededChecks(
  github: Pick<GithubPort, 'completeCheckRun'>,
  purged: readonly PurgedReview[],
): Promise<void> {
  for (const { installationId, fullName, checkRunId } of purged) {
    if (checkRunId === null) continue;
    await github
      .completeCheckRun({
        installationId,
        fullName,
        checkRunId,
        conclusion: 'neutral',
        output: {
          title: 'Superseded by a newer review',
          summary: 'A newer review request for this pull request replaced this one.',
        },
      })
      .catch((err) => {
        log.warn('mention: could not close a superseded check', {
          fullName,
          err: err instanceof Error ? err.message : String(err),
        });
      });
  }
}

export function makeMentionHandler(deps: MentionDeps): JobHandler<MentionJob> {
  const classify = deps.classify ?? classifyMention;
  const respond = deps.respond ?? respondToMention;

  const handle = async (job: MentionJobArg, traceId: string): Promise<void> => {
    const data = mentionJobSchema.parse(job.data);
    const {
      orgId,
      repoId,
      installationId,
      fullName,
      prNumber,
      headSha,
      baseRef,
      commenterLogin,
      instruction,
      requestedAt,
    } = data;

    const attribution: CallAttribution = {
      orgId,
      repoId,
      repoName: fullName,
      pr: String(prNumber),
      operation: 'mention',
      agent: 'mention',
      traceId,
      label: 'reviewer-2',
    };

    // A model failure no retry can fix — the workspace's own key, a moderation
    // refusal — gets one reply saying so instead of silence (the 👀 alone) and
    // three retries. Anything else, a provider outage included, fails the job
    // so pg-boss retries it (and the job wrapper reports it).
    const repliedToModelFailure = async (err: unknown): Promise<boolean> => {
      const { kind } = classifyFailure(err);
      const body = mentionFailureReply(kind, inWorkspace(deps.settingsUrl, orgId));
      if (!body) return false;
      log.warn('mention: model call failed, replying', {
        orgId,
        repoId,
        pr: prNumber,
        kind,
        err: err instanceof Error ? err.message : String(err),
      });
      // A refusal is worth seeing; a workspace's own key is theirs to fix.
      if (kind === 'llm_refused') captureError(err, { tags: { stage: 'mention' } });
      await deps.github.postPrComment({ installationId, fullName, prNumber, body }).catch((e) => {
        log.warn('mention: could not post the failure reply', {
          fullName,
          err: e instanceof Error ? e.message : String(e),
        });
      });
      return true;
    };

    // A repo turned off answers every mention with that, before anything is
    // spent on classifying it.
    const gateRepo = await deps.repos.findById(orgId, repoId);
    if (!gateRepo) return; // disconnected from Tently since the mention arrived
    if (!passRepoGate(gateRepo).ok) {
      log.info('mention: repo is off', { orgId, repoId, pr: prNumber });
      // Added but never indexed: switching it on isn't the way — indexing it is.
      const state = await deps.indexState.get(orgId, repoId);
      const neverIndexed = state?.status !== 'READY' && !state?.lastIndexedSha;
      await deps.github
        .postPrComment({
          installationId,
          fullName,
          prNumber,
          body: neverIndexed
            ? "Tently isn't set up on this repository yet. A workspace owner can index it from the Tently dashboard."
            : 'Tently is turned off for this repository. A workspace owner can turn it on in the Tently dashboard.',
        })
        .catch((err) => {
          log.warn('mention: could not post the off reply', {
            fullName,
            err: err instanceof Error ? err.message : String(err),
          });
        });
      return;
    }

    // A mention re-queued to wait for the repo's index was classified already.
    let intent: Awaited<ReturnType<typeof classify>>;
    if (data.intent) {
      intent = data.intent;
    } else {
      try {
        intent = await classify(
          deps.getModel('classification', { ...attribution, operation: 'mention-classify' }),
          instruction,
        );
      } catch (err) {
        if (await repliedToModelFailure(err)) return;
        throw err;
      }
      log.info('mention: classified', { orgId, repoId, pr: prNumber, intent, commenterLogin });
    }

    if (intent === 'ignore') {
      return;
    }

    if (intent === 'review') {
      // Dispatch to the full review pipeline. Bypass trigger/branch gates (the
      // human asked directly) and supersede any queued review of a stale head.
      const superseded = await deps.jobs.purgeForPr(repoId, prNumber);
      await closeSupersededChecks(deps.github, superseded);
      const steering = reviewSteering(instruction);
      // Open the check now and carry its id in the job, so every attempt of this
      // review updates the same check. Best-effort: without it the review handler
      // opens one itself.
      let checkRunId: number | undefined;
      try {
        const run = await deps.github.startCheckRun({
          installationId,
          fullName,
          headSha,
          output: progressOutput('Queued', 'Review requested and waiting for a worker.'),
        });
        checkRunId = run.checkRunId;
      } catch (err) {
        log.warn('mention: could not open the review check', {
          repoId,
          pr: prNumber,
          err: err instanceof Error ? err.message : String(err),
        });
      }
      const reviewJob: ReviewPrJob = {
        orgId,
        repoId,
        installationId,
        fullName,
        prNumber,
        headSha,
        baseRef,
        ...(checkRunId ? { checkRunId } : {}),
        ...(steering ? { instruction: steering } : {}),
        // Time to review counts from when the mention arrived, not from dispatch.
        requestedAt: requestedAt ?? Date.now(),
      };
      await deps.jobs.enqueue(JOB_NAMES.reviewPr, reviewJob, REVIEW_PR_RETRY);
      log.info('mention: dispatched review', { orgId, repoId, pr: prNumber });
      return;
    }

    // intent === 'answer' — reply over prior findings + decisions (no checkout).
    // An answer draws on the repo's decision store (READY, or indexed before and
    // being re-indexed). A repo without one (a mention-only repo's first mention)
    // is indexed now, ahead of background indexing, and the answer waits: one
    // reply saying so, then the job is re-queued every minute until it's ready.
    const state = await deps.indexState.get(orgId, repoId);
    if (!hasUsableIndex(state)) {
      const reply = (body: string) =>
        deps.github.postPrComment({ installationId, fullName, prNumber, body }).catch((err) => {
          log.warn('mention: could not post the indexing reply', {
            fullName,
            err: err instanceof Error ? err.message : String(err),
          });
        });
      const repo = await deps.repos.findById(orgId, repoId);
      if (!repo) return; // disconnected from Tently since the mention arrived
      if (state?.status === 'DISCONNECTED') {
        await reply(
          "Tently no longer has access to this repository on GitHub, so it can't answer here. Give the Tently app access to it again, then mention me once more.",
        );
        return;
      }
      const since = data.indexWaitSince;
      const waitedMs = since === undefined ? 0 : Date.now() - since;
      if (since !== undefined && (waitedMs >= INDEX_WAIT_LIMIT_MS || state?.status === 'FAILED')) {
        log.warn('mention: gave up waiting for the index', { orgId, repoId, pr: prNumber });
        await reply(
          "Sorry, indexing this repository didn't finish, so I can't answer yet. Mention me again in a little while.",
        );
        return;
      }
      if (failedRecently(state)) {
        await reply(
          "Sorry, indexing this repository failed a little while ago, so I can't answer yet. I'll try again on a mention after an hour, or a workspace owner can retry it now from the Tently dashboard.",
        );
        return;
      }
      // Asked again on every look (a no-op while one is queued or running), so an
      // index job lost meanwhile is queued again.
      if (!(await requestOnDemandIndex(deps, repo, state))) {
        await reply(
          "This repository isn't connected through the Tently GitHub app, so I can't index it to answer. A workspace owner can reconnect it from the Tently dashboard.",
        );
        return;
      }
      if (since === undefined) {
        await reply(
          "Indexing this repository first — a one-time step that usually takes a few minutes. I'll answer as soon as it's done.",
        );
      }
      await deps.jobs.enqueue(
        JOB_NAMES.mention,
        { ...data, intent: 'answer', indexWaitSince: since ?? Date.now() },
        { ...MENTION_RETRY, startAfterSeconds: indexWaitDelaySeconds(INDEX_WAIT_RETRY_SECONDS) },
      );
      log.info('mention: waiting for the index', { orgId, repoId, pr: prNumber, waitedMs });
      return;
    }

    const priorFindings = await deps.findings.listByPr(orgId, repoId, prNumber);
    const store = new DecisionStoreAdapter({
      repo: deps.decisions,
      embedder: deps.embedder,
      orgId,
      repoId,
      attribution,
    });
    let reply: Awaited<ReturnType<typeof respond>>;
    try {
      reply = await respond(
        { question: instruction, priorFindings: priorFindings.map(toPriorFinding) },
        { model: deps.getModel('judge', { ...attribution, operation: 'mention-answer' }), store },
      );
    } catch (err) {
      if (await repliedToModelFailure(err)) return;
      throw err;
    }
    const { answer, decisionsUsed } = reply;
    await deps.github.postPrComment({ installationId, fullName, prNumber, body: answer });
    log.info('mention: answered', {
      orgId,
      repoId,
      pr: prNumber,
      priorFindings: priorFindings.length,
      decisionsUsed,
    });
  };

  return async (job) => {
    const traceId = randomUUID();
    try {
      await handle(job, traceId);
    } finally {
      // Taken whatever the outcome, so the trace never lingers in the sink.
      const spend = deps.traceUsage?.take(traceId);
      if (spend) {
        const { orgId, repoId, prNumber } = job.data as Partial<MentionJob>;
        log.info('mention: cost', {
          orgId,
          repoId,
          pr: prNumber,
          traceId,
          usd: spend.costUsd,
          byokUsd: spend.orgCostUsd,
          calls: spend.calls,
          inputTokens: spend.inputTokens,
          outputTokens: spend.outputTokens,
          cachedInputTokens: spend.cachedInputTokens,
        });
      }
    }
  };
}

type MentionJobArg = Parameters<JobHandler<MentionJob>>[0];
