/**
 * Handler dependency assembly — the one place the real, I/O-capable adapters are
 * constructed and handed to the (otherwise pure-orchestration) handlers.
 *
 * `buildHandlerDeps` is the composition root: GitHub App auth + token-based
 * checkout, the LLM router + embedder (which degrade to Noop without a key), the
 * Postgres repositories, and the code graph factory. `registerJobHandlers`
 * wires each handler to its queue name from `JOB_NAMES`. Tests never call these —
 * they build handlers directly with fakes.
 */
import type { JobData, JobHandler, JobQueue, JobWorker, RegisterOptions } from '@repo/core';
import { JOB_NAMES, createOrgApiKeyResolver } from '@repo/core';
import {
  type DbClient,
  PgDecisionRepository,
  PgFindingRepository,
  PgIndexStateRepository,
  PgOrgLlmKeyRepository,
  PgRepoRepository,
  PgUsageRepository,
  createClient,
  createSecretCipher,
} from '@repo/db';
import {
  type GitHubApp,
  type OctokitLike,
  createGitHubApp,
  loadGitHubConfig,
  parseRepoTarget,
} from '@repo/github';
import { buildEmbedder, buildLlmRouter, checkFallbackKey, loadLlmConfig } from '@repo/llm';
import { reportLlmBackupKeyProblem, reportLlmKeyFailover } from '@repo/observability';
import { type Checkout, type PrCheckout, createCheckout, createPrCheckout } from './checkout.js';
import { type CreateCodeGraph, makeCreateCodeGraph } from './codegraph.js';
import { type GithubPort, createGithubPort } from './github/port.js';
import { makeExtractDecisionsHandler } from './handlers/extract-decisions.js';
import { makeMentionHandler } from './handlers/mention.js';
import {
  type ReviewerMode,
  makeReviewPrHandler,
  resolveReviewerMode,
} from './handlers/review-pr.js';
import { makeIndexRepoHandler } from './indexer.js';
import { resolveJobTimeoutMs } from './job-timeout.js';
import { log } from './logger.js';
import {
  type LoadMiningPrompts,
  type LoadReviewPrompts,
  type LoadServiceDetectionPrompt,
  loadMiningPrompts,
  loadReviewPrompts,
  loadServiceDetectionPrompt,
} from './prompts.js';
import { reportJobFailures } from './report-failures.js';
import {
  type OpenReviewWorkspace,
  type ReviewSandbox,
  localReviewWorkspace,
  resolveReviewConcurrency,
  resolveReviewSandbox,
} from './review-workspace.js';
import { e2bReviewWorkspace } from './sandbox/e2b-workspace.js';
import { createRepoFileCounter } from './sandbox/repo-files.js';

/** Everything the three handlers need. A superset of each handler's own deps. */
export interface HandlerDeps {
  app: GitHubApp;
  client: DbClient;
  checkout: Checkout;
  /** PR-specific checkout: fetches head + base branch and resolves their merge-base,
   * the correct diff baseline (see `../checkout.ts`). Used by the review-pr handler. */
  prCheckout: PrCheckout;
  github: GithubPort;
  /** Cost-tracking AI SDK model factory the handlers drive via `generateText`/`generateObject`. */
  getModel: ReturnType<typeof buildLlmRouter>['getModel'];
  /** Per-trace spend totals layered under the model factory — the review handler
   * takes its own trace's total to record the review's cost. Numbers only and
   * bounded. Every model call is also traced to Langfuse independently when
   * configured. */
  traceUsage: ReturnType<typeof buildLlmRouter>['usage'];
  /** The usage ledger (`review_runs`): every review attempt with its spend. */
  usage: PgUsageRepository;
  /** Workspace settings, AI provider tab (`${WEB_ORIGIN}/settings?tab=ai`), linked when a workspace's own model key fails. */
  settingsUrl?: string;
  /** Flushes LLM and embedding telemetry at the end of each agent run. */
  flushTelemetry: () => Promise<void>;
  embedder: ReturnType<typeof buildEmbedder>['embedder'];
  /** Repo-existence gate: handlers skip cleanly when the repo was disconnected
   * after their job was enqueued (retrying an FK-doomed job wastes LLM spend). */
  repos: PgRepoRepository;
  decisions: PgDecisionRepository;
  findings: PgFindingRepository;
  indexState: PgIndexStateRepository;
  createCodeGraph: CreateCodeGraph;
  /** Where a review's source is cloned and indexed (`REVIEW_SANDBOX`: local | e2b). */
  reviewSandbox: ReviewSandbox;
  /** The workspace backend matching {@link reviewSandbox}, used by the review-pr handler. */
  openWorkspace: OpenReviewWorkspace;
  /** Reviews processed at once (`REVIEW_CONCURRENCY`, else 20 on E2B / 1 local). */
  reviewConcurrency: number;
  /** Indexes processed at once (`INDEX_CONCURRENCY`, default 2). */
  indexConcurrency: number;
  loadReviewPrompts: LoadReviewPrompts;
  loadMiningPrompts: LoadMiningPrompts;
  /** Loads the service-detection system prompt for the index handler. */
  loadServiceDetectionPrompt: LoadServiceDetectionPrompt;
  /** Per-job wall-clock budget applied to the heavy handlers (from `WORKER_JOB_TIMEOUT_MS`). */
  jobTimeoutMs: number;
  /** Which reviewer `review-pr` runs (from `REVIEWER_MODE`; defaults to `'port'`). */
  reviewerMode: ReviewerMode;
}

/**
 * Construct the real handler deps from the environment. Throws if GitHub App
 * config or `DATABASE_URL` is missing — those are mandatory for the worker to do
 * real work (the caller in `startWorker` catches this and skips registering the
 * real handlers so local/demo runs still boot).
 */
export function buildHandlerDeps(env: NodeJS.ProcessEnv = process.env): HandlerDeps {
  // Jobs have minutes to spare: wait out short rate limits, retry failed reads.
  const app = createGitHubApp(loadGitHubConfig(env), { requestPolicy: 'patient' });
  const client = createClient({ connectionString: env.DATABASE_URL });
  // Bring-your-own-key: with LLM_KEY_ENCRYPTION_KEY set, every model requested
  // for an org bills that org's stored OpenRouter key when it has one (else the
  // platform key). Unset → BYOK is off and all traffic uses the platform key.
  const cipher = createSecretCipher(env.LLM_KEY_ENCRYPTION_KEY);
  const llm = buildLlmRouter({
    env,
    // A long-lived process: keep no full events in memory (each holds a whole
    // prompt). Per-review spend comes from the bounded `usage` totals instead.
    metricsMaxEvents: 0,
    // Our key failed and a call moved to OPENROUTER_API_KEY_FALLBACK.
    onKeyFailover: (event) => {
      log.warn('llm: platform key failed, using the backup key', {
        reason: event.reason,
        status: event.status,
        model: event.model,
      });
      reportLlmKeyFailover(event);
    },
    ...(cipher
      ? {
          resolveOrgApiKey: createOrgApiKeyResolver({
            repository: new PgOrgLlmKeyRepository(client),
            cipher,
            onError: (err, orgId) =>
              console.warn(
                `[worker] org ${orgId}: stored LLM key could not be decrypted, using the platform key (${err instanceof Error ? err.message : 'unknown error'})`,
              ),
          }),
        }
      : {}),
  });
  if (llm.platformConfigured && !llm.failoverConfigured) {
    log.info('llm: no backup key — if OPENROUTER_API_KEY fails, platform reviews fail');
  }
  if (llm.failoverConfigured) {
    // Find out now, not during the emergency, whether the backup would work.
    // In the background: startup never waits on OpenRouter.
    const llmConfig = loadLlmConfig(env);
    void checkFallbackKey({
      apiKey: llmConfig.openRouterFallbackApiKey as string,
      baseUrl: llmConfig.openRouterBaseUrl,
      models: Object.values(llmConfig.models),
    }).then((found) => {
      if (!found) {
        log.info('llm: backup key configured and usable (OPENROUTER_API_KEY_FALLBACK)');
        return;
      }
      log.warn('llm: backup key is not usable', { problem: found.problem, detail: found.detail });
      reportLlmBackupKeyProblem(found);
    });
  }
  const embeddings = buildEmbedder({ env, metricsMaxEvents: 0 });

  // Pre-clone size gate: ask GitHub for the repo size (KB) and refuse a
  // pathologically huge repo before fetching. Best-effort — any failure returns
  // null and the checkout falls through to its on-disk cap.
  const fetchRepoSizeBytes = async (
    installationId: number,
    fullName: string,
  ): Promise<number | null> => {
    try {
      const octokit = (await app.getInstallationOctokit(installationId)) as unknown as OctokitLike;
      const { data } = await octokit.request('GET /repos/{owner}/{repo}', {
        ...parseRepoTarget(fullName),
      });
      const kb = (data as { size?: number }).size;
      return typeof kb === 'number' ? kb * 1024 : null;
    } catch {
      return null;
    }
  };

  const prCheckout = createPrCheckout(app, { fetchRepoSizeBytes });
  const createCodeGraph = makeCreateCodeGraph();
  const jobTimeoutMs = resolveJobTimeoutMs(env);
  const reviewSandbox = resolveReviewSandbox(env);
  const openWorkspace =
    reviewSandbox === 'e2b'
      ? e2bReviewWorkspace({
          app,
          apiKey: requireE2bApiKey(env),
          template: env.E2B_TEMPLATE || undefined,
          // Just past the job's own budget: the sandbox outlives a slow review
          // but still reaps itself if this worker dies mid-review.
          sandboxTimeoutMs: jobTimeoutMs + 60_000,
          fetchRepoSizeBytes,
          countRepoFiles: createRepoFileCounter(app),
        })
      : localReviewWorkspace(prCheckout, createCodeGraph);
  const reviewConcurrency = resolveReviewConcurrency(reviewSandbox, env);
  log.info('worker: review sandbox', { backend: reviewSandbox, concurrency: reviewConcurrency });
  const indexConcurrency = resolveIndexConcurrency(env);

  return {
    app,
    client,
    checkout: createCheckout(app, { fetchRepoSizeBytes }),
    prCheckout,
    github: createGithubPort(app),
    getModel: llm.getModel,
    traceUsage: llm.usage,
    usage: new PgUsageRepository(client),
    settingsUrl: env.WEB_ORIGIN
      ? new URL('/settings?tab=ai', env.WEB_ORIGIN).toString()
      : undefined,
    flushTelemetry: async () => {
      await Promise.all([llm.flush(), embeddings.flush()]);
    },
    embedder: embeddings.embedder,
    repos: new PgRepoRepository(client),
    decisions: new PgDecisionRepository(client),
    findings: new PgFindingRepository(client),
    indexState: new PgIndexStateRepository(client),
    createCodeGraph,
    reviewSandbox,
    openWorkspace,
    reviewConcurrency,
    indexConcurrency,
    loadReviewPrompts,
    loadMiningPrompts,
    loadServiceDetectionPrompt,
    jobTimeoutMs,
    reviewerMode: resolveReviewerMode(env),
  };
}

/** Default for `INDEX_CONCURRENCY`, and its ceiling. */
const DEFAULT_INDEX_CONCURRENCY = 2;
const MAX_INDEX_CONCURRENCY = 4;

/**
 * Indexes run at once (`INDEX_CONCURRENCY`, 1–4, default 2). More than one, so a
 * workspace's long index — or a backlog of them — doesn't hold the only slot
 * while another workspace's first index waits. Each index is API calls and
 * model calls (no clone), so a slot costs little. GitHub budgets are per
 * installation, and each index checks its own before starting.
 */
export function resolveIndexConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.INDEX_CONCURRENCY?.trim() || Number.NaN);
  return Number.isInteger(n) && n >= 1
    ? Math.min(n, MAX_INDEX_CONCURRENCY)
    : DEFAULT_INDEX_CONCURRENCY;
}

/**
 * `REVIEW_SANDBOX=e2b` without a key is a misconfiguration, not a degraded mode:
 * silently falling back to `local` would run untrusted repo code next to the
 * worker's secrets. Fail the boot instead.
 */
function requireE2bApiKey(env: NodeJS.ProcessEnv): string {
  const key = env.E2B_API_KEY;
  if (!key) throw new Error('REVIEW_SANDBOX=e2b requires E2B_API_KEY');
  return key;
}

/**
 * Register all real handlers against their `JOB_NAMES` queues. `worker` is the
 * pg-boss queue, which is both the consumer (`JobWorker`) and the producer
 * (`JobQueue`) — the mention handler uses the producer side to dispatch a
 * `review-pr` job when a mention asks for a review, and the review handler uses
 * it to put a review back on the queue while every sandbox is busy.
 * `shutdownSignal` aborts when the worker runs out of drain time. Every handler
 * reports its failures to Sentry (`report-failures.ts`) before pg-boss retries.
 */
export function registerJobHandlers(
  worker: JobWorker & JobQueue,
  deps: HandlerDeps,
  shutdownSignal?: AbortSignal,
): void {
  const register = <T extends JobData>(
    queue: string,
    handler: JobHandler<T>,
    options?: RegisterOptions,
  ): void => worker.register(queue, reportJobFailures(queue, handler), options);

  register(JOB_NAMES.indexRepo, makeIndexRepoHandler({ ...deps, jobs: worker }), {
    concurrency: deps.indexConcurrency,
  });
  register(JOB_NAMES.reviewPr, makeReviewPrHandler({ ...deps, jobs: worker, shutdownSignal }), {
    concurrency: deps.reviewConcurrency,
  });
  register(JOB_NAMES.extractDecisions, makeExtractDecisionsHandler(deps));
  register(
    JOB_NAMES.mention,
    makeMentionHandler({
      getModel: deps.getModel,
      traceUsage: deps.traceUsage,
      github: deps.github,
      decisions: deps.decisions,
      embedder: deps.embedder,
      findings: deps.findings,
      jobs: worker,
      repos: deps.repos,
      indexState: deps.indexState,
      settingsUrl: deps.settingsUrl,
    }),
  );
}
