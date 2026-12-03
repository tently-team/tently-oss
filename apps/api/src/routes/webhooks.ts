import type { EnqueueOptions, PurgedReview, WebhookDeliveryStore } from '@repo/core';
import { JOB_NAMES, MENTION_RETRY, REVIEW_PR_RETRY, mentionJobSchema } from '@repo/core';
import { PgWebhookDeliveryStore } from '@repo/db';
import type { GitHubApp } from '@repo/github';
import type {
  JobEnvelope,
  OctokitLike,
  ParsedFindingCommandEvent,
  ParsedMentionEvent,
  ParsedPullRequestEvent,
  ParsedWebhookEvent,
  RepoScope,
  RepoScopeResolver,
} from '@repo/github';
import {
  addIssueCommentReaction,
  addReviewCommentReaction,
  canTriggerReview,
  completeCheckRun,
  createCheckRun,
  getCollaboratorPermission,
  getPullRequest,
  parseFindingCommand,
  parseRepoTarget,
  parseWebhookEvent,
  postIssueComment,
  skipsDependencyPr,
  startCheckRun,
  verifyWebhookSignature,
  webhookEventToJobs,
} from '@repo/github';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { type Config, isGithubWebhookConfigured } from '../config.js';
import { DeliveryDedup } from '../lib/delivery-dedup.js';
import { effectForCommand } from '../lib/finding-commands.js';
import { syncInstallationEvent } from '../lib/installation-sync.js';
import type { Repositories } from '../plugins/db.js';

/**
 * GitHub App webhook receiver.
 *
 * The classic Fastify webhook gotcha: the `X-Hub-Signature-256` HMAC is computed
 * over the *exact bytes* GitHub sent, so the default JSON body parser (which
 * re-materializes an object and discards the raw bytes) breaks verification. We
 * register a content-type parser **scoped to this plugin** that keeps the body as
 * the raw string, verify against it, then `JSON.parse` ourselves. Because the
 * parser is added inside this encapsulated `register`, it does not affect the
 * JSON parsing of any other route.
 */

const enqueuedResponseSchema = z.object({
  /** How many background jobs the event produced (0 for understood-but-no-op events). */
  enqueued: z.number().int().nonnegative(),
  /** Repos in the payload we could not resolve to a tenant scope (job skipped). */
  skipped: z.number().int().nonnegative(),
});

/** Response for a redelivered `X-GitHub-Delivery` we've already handled (ack, no re-enqueue). */
const duplicateResponseSchema = z.object({
  duplicate: z.literal(true),
  enqueued: z.literal(0),
});

const errorResponseSchema = z.object({ error: z.string() });

/**
 * Retry policy per queue. pg-boss's default (2 retries, zero delay) is wrong
 * for `review-pr`: the handler deliberately throws while the repo is still
 * indexing, relying on retries to wait it out — three attempts within seconds
 * would dead-letter the job and the PR would silently never get reviewed.
 * Minute-scale backed-off retries ride out an indexing run (minutes) with
 * headroom. `extract-decisions` keeps a modest delayed policy so a transient
 * GitHub/network flake doesn't burn every retry at once.
 */
function enqueueOptionsFor(job: JobEnvelope): EnqueueOptions {
  if (job.name === JOB_NAMES.reviewPr) {
    return REVIEW_PR_RETRY;
  }
  return { retryLimit: 3, retryDelaySeconds: 60 };
}

/** Create a visible in-progress check before a review waits in the job queue. */
async function startQueuedReviewCheck(
  app: FastifyInstance,
  job: Extract<JobEnvelope, { name: typeof JOB_NAMES.reviewPr }>,
): Promise<number | undefined> {
  if (!app.githubApp) return undefined;
  try {
    const octokit = (await app.githubApp.getInstallationOctokit(
      job.data.installationId,
    )) as unknown as OctokitLike;
    const run = await startCheckRun(octokit, {
      ...parseRepoTarget(job.data.fullName),
      headSha: job.data.headSha,
      output: {
        title: 'Tently review — queued',
        summary: 'Review queued and waiting for a worker.',
        text: [
          '### Review queued',
          '',
          'Tently received this pull request and will begin analysis shortly.',
          'The check updates as the workspace is prepared, the diff is analyzed, and findings are published.',
        ].join('\n'),
      },
    });
    return run.id;
  } catch (err) {
    app.log.warn(
      { err, fullName: job.data.fullName, prNumber: job.data.prNumber },
      'webhook: could not create queued Tently Check Run; worker will create one when it starts',
    );
    return undefined;
  }
}

/**
 * Close the checks of the queued reviews a new push replaced — each opened one
 * when it was queued, and it would otherwise stay "queued" (or "Indexing this
 * repository first") on the old commit forever. Best-effort.
 */
async function closeSupersededChecks(
  app: FastifyInstance,
  purged: readonly PurgedReview[],
): Promise<void> {
  if (!app.githubApp) return;
  for (const { installationId, fullName, checkRunId } of purged) {
    if (checkRunId === null) continue;
    try {
      const octokit = (await app.githubApp.getInstallationOctokit(
        installationId,
      )) as unknown as OctokitLike;
      await completeCheckRun(octokit, {
        ...parseRepoTarget(fullName),
        checkRunId,
        conclusion: 'neutral',
        output: {
          title: 'Superseded by a newer commit',
          summary: 'A newer commit on this pull request is reviewed instead.',
        },
      });
    } catch (err) {
      app.log.warn({ err, fullName, checkRunId }, 'webhook: could not close a superseded check');
    }
  }
}

/**
 * Post a completed, neutral Tently check on a dependency-update PR we skip. With no
 * check at all, a repo whose branch protection requires the Tently check would
 * leave every Dependabot/Renovate PR waiting forever. Neutral passes a required
 * check. Best-effort, like the queued check.
 */
async function postSkippedDependencyCheck(
  app: FastifyInstance,
  event: ParsedPullRequestEvent,
): Promise<void> {
  if (!app.githubApp) return;
  try {
    const octokit = (await app.githubApp.getInstallationOctokit(
      event.installationId,
    )) as unknown as OctokitLike;
    await createCheckRun(octokit, {
      ...parseRepoTarget(event.fullName),
      headSha: event.headSha,
      status: 'completed',
      conclusion: 'neutral',
      output: {
        title: 'Dependency update, not reviewed',
        summary:
          'Tently skips dependency updates by default. Comment `@tently review` to review this ' +
          'one, or turn on "Review dependency updates" in the repository settings.',
      },
    });
  } catch (err) {
    app.log.warn(
      { err, fullName: event.fullName, prNumber: event.prNumber },
      'webhook: could not post the skipped-dependency Tently Check Run',
    );
  }
}

/**
 * Collect the `owner/name` slugs a parsed event references, so we can resolve
 * their tenant scope up front (the resolver the mapper calls must be sync).
 */
function fullNamesForEvent(event: ParsedWebhookEvent): string[] {
  // Installation events are synced by `syncInstallationEvent`, not mapped to jobs.
  return event.kind === 'installation' ? [] : [event.fullName];
}

/**
 * Resolve each repo the event touches to its `RepoScope` (orgId, repoId,
 * defaultBranch, and the PR-review gates: branches, trigger, dependency PRs).
 *
 * The tenant is recovered from the webhook's GitHub App `installationId` (plus
 * the repo's full name), not the repo owner login: a repo is onboarded into
 * whichever org the installing user belongs to — the org keyed to their personal
 * login — which need not match the repo owner (e.g. a repo under an org the user
 * was merely granted access to). Only the installation id, recorded on the repo
 * at onboarding, reliably maps a webhook back to its org. Repos are registered
 * through the dashboard onboarding flow with that installationId, so a registered
 * repo resolves here; anything not registered returns `undefined` → the job is
 * skipped and logged, degrading safely.
 */
async function resolveScopes(
  event: ParsedWebhookEvent,
  repositories: Repositories,
  log: FastifyInstance['log'],
): Promise<Map<string, RepoScope>> {
  const scopes = new Map<string, RepoScope>();
  for (const fullName of fullNamesForEvent(event)) {
    const repo = await repositories.repos.findByInstallation(event.installationId, fullName);
    if (!repo) {
      log.warn(
        { fullName, installationId: event.installationId },
        'webhook: repo not registered for installation — job skipped',
      );
      continue;
    }
    scopes.set(fullName, {
      orgId: repo.orgId,
      repoId: repo.id,
      defaultBranch: repo.defaultBranch,
      reviewConfig: {
        mode: repo.reviewBranchMode,
        patterns: repo.reviewBranchPatterns,
      },
      triggerMode: repo.reviewTriggerMode,
      reviewDependencyPrs: repo.reviewDependencyPrs,
      enabled: repo.enabled,
    });
  }
  return scopes;
}

/**
 * Apply a reviewer's `/tently <cmd>` reply to the finding it targets. Fully
 * fail-safe: a non-command body, an unknown finding, or an unresolved repo all
 * return without error (the route acks 2xx regardless). Returns whether the
 * command was recognized and applied — the route only uses it for the response.
 *
 * Effect (see {@link effectForCommand} / api README): record a thumbs signal
 * (folds into the cited decision's accept-rate) as the commenter, move the
 * finding's lifecycle state, and ack on GitHub with a reaction.
 */
async function applyFindingCommand(
  event: ParsedFindingCommandEvent,
  repositories: Repositories,
  githubApp: GitHubApp | null,
  log: FastifyInstance['log'],
): Promise<boolean> {
  const command = parseFindingCommand(event.body);
  if (!command) {
    // A reply that isn't an /tently command — ignore quietly.
    return false;
  }

  // Recover the tenant from the installation id (never the repo owner login):
  // the repo may live under an org whose github_login differs from its owner.
  const repo = await repositories.repos.findByInstallation(event.installationId, event.fullName);
  if (!repo) {
    log.warn(
      { fullName: event.fullName, installationId: event.installationId },
      'finding-command: repo not registered for installation — ignored',
    );
    return false;
  }
  const org = { id: repo.orgId };

  // Correlate the reply to the finding it replies to (parent comment id).
  const finding = await repositories.findings.findByGithubCommentId(org.id, event.inReplyToId);
  if (!finding) {
    log.info(
      { fullName: event.fullName, inReplyToId: event.inReplyToId, command },
      'finding-command: no finding for parent comment — ignored',
    );
    return false;
  }

  const effect = effectForCommand(command);

  // 1. Record the thumbs opinion (feeds accept-rate + surfaces as feedback). A
  //    thumbs signal never moves lifecycle state on its own, so we...
  await repositories.findings.recordFeedback(
    org.id,
    finding.id,
    effect.signal,
    event.commenterLogin,
  );
  // 2. ...move the lifecycle state explicitly when the command implies one.
  if (effect.state !== finding.state) {
    await repositories.findings.setState(org.id, finding.id, effect.state);
  }

  // 3. Acknowledge on GitHub — best-effort, never fails the handler.
  if (githubApp) {
    try {
      const octokit = (await githubApp.getInstallationOctokit(
        event.installationId,
      )) as unknown as OctokitLike;
      await addReviewCommentReaction(octokit, {
        ...parseRepoTarget(event.fullName),
        commentId: event.commentId,
        content: effect.reaction,
      });
    } catch (err) {
      log.warn({ err }, 'finding-command: failed to add ack reaction (ignored)');
    }
  }

  log.info(
    { findingId: finding.id, command, state: effect.state, actor: event.commenterLogin },
    'finding-command: applied',
  );
  return true;
}

/**
 * Explain a mention we accepted but cannot act on, on the PR itself.
 *
 * A `@tently …` mention is explicit human intent, so dropping it silently is a
 * bug in its own right: the commenter has no way to tell "Tently is broken" from
 * "Tently isn't listening to this repo". Every abandoned path below therefore
 * lands a 👎 plus one short comment saying *why* and what to do next. Safe to do
 * unconditionally here because a human triggered it — unlike the `pull_request`
 * path, which fires on every PR in every installed repo and must stay silent.
 *
 * Best-effort throughout: a reaction/comment failure is logged, never thrown, so
 * feedback can never turn an acked webhook into a 500 that GitHub retries.
 */
async function replyToMention(
  app: FastifyInstance,
  event: ParsedMentionEvent,
  octokit: OctokitLike,
  body: string,
): Promise<void> {
  const target = parseRepoTarget(event.fullName);
  try {
    await addIssueCommentReaction(octokit, {
      ...target,
      commentId: event.commentId,
      content: '-1',
    });
  } catch (err) {
    app.log.warn({ err }, 'mention: failed to add 👎 reaction (ignored)');
  }
  try {
    await postIssueComment(octokit, { ...target, prNumber: event.prNumber, body });
  } catch (err) {
    app.log.warn({ err }, 'mention: failed to post explanation comment (ignored)');
  }
}

/**
 * Handle a `@tently …` mention on a PR: authorize the commenter, resolve the PR
 * head, and enqueue a `mention` job — the worker classifies the intent (review /
 * answer / ignore) and dispatches. Returns the number of jobs enqueued (0 or 1).
 * Fully fail-safe: an unregistered repo, an unauthorized commenter, no GitHub App,
 * or a GitHub error all return 0 without throwing (the route acks 2xx regardless).
 *
 * Authorization (product decision): only a commenter with **write access or
 * above** may spend agent work, checked via the collaborator permission API. An
 * unauthorized attempt is acked with 👎 and enqueues nothing — deliberately with
 * *no* comment, so an outsider can't use the bot as a megaphone. Every other dead
 * end explains itself via {@link replyToMention}. A bare acknowledge (👀) is left
 * to the worker once it knows what the mention actually is.
 */
async function applyMention(app: FastifyInstance, event: ParsedMentionEvent): Promise<number> {
  const log = app.log;
  if (!app.githubApp || !app.repositories || !app.jobs) {
    // No GitHub App (can't authorize/fetch the PR) or no DB — degrade to no-op.
    // Nothing to reply *with*: posting a comment needs the very App client we lack.
    return 0;
  }

  // Mint the client before the repo lookup: it only needs the installation id, and
  // the unregistered-repo branch below needs it to explain itself.
  const octokit = (await app.githubApp.getInstallationOctokit(
    event.installationId,
  )) as unknown as OctokitLike;
  const target = parseRepoTarget(event.fullName);

  // Authorize the commenter: write access or above. A non-collaborator lookup can
  // 404 — treat any failure as "deny", never as a handler error. Checked before the
  // repo lookup so an unauthorized mention can't probe which repos we know about.
  let permission: Awaited<ReturnType<typeof getCollaboratorPermission>> = 'none';
  try {
    permission = await getCollaboratorPermission(octokit, {
      ...target,
      username: event.commenterLogin,
    });
  } catch (err) {
    log.info({ err, login: event.commenterLogin }, 'mention: permission lookup failed');
  }
  if (!canTriggerReview(permission)) {
    log.info(
      { login: event.commenterLogin, permission, fullName: event.fullName },
      'mention: commenter lacks write access — denied',
    );
    // Best-effort 👎 so the commenter sees the mention was rejected. No comment:
    // see the authorization note above.
    try {
      await addIssueCommentReaction(octokit, {
        ...target,
        commentId: event.commentId,
        content: '-1',
      });
    } catch {
      /* best-effort */
    }
    return 0;
  }

  const repo = await app.repositories.repos.findByInstallation(
    event.installationId,
    event.fullName,
  );
  if (!repo) {
    log.warn(
      { fullName: event.fullName, installationId: event.installationId },
      'mention: repo not registered for installation — ignored',
    );
    // The common cause is drift, not a missing install: repos are keyed by
    // `(installationId, fullName)`, and both halves change when a repo is renamed
    // or transferred to another owner — the stored row then matches nothing and
    // every trigger goes quiet. Name the cause so it's fixable without reading logs.
    await replyToMention(
      app,
      event,
      octokit,
      [
        `**Tently can't review \`${event.fullName}\`** — this repository isn't connected to a Tently organization under this installation.`,
        '',
        'If it *was* connected before, it has most likely been **renamed or transferred** since: Tently stores the repository under its previous owner/name, so webhooks from the new one no longer match.',
        '',
        'Reconnect the repository from your Tently dashboard to relink it, then mention `@tently review` again.',
      ].join('\n'),
    );
    return 0;
  }

  // The issue_comment payload lacks head/base — resolve them from the PR (a review
  // dispatch needs them, and it lets the worker skip a second GitHub round-trip).
  let prRef: Awaited<ReturnType<typeof getPullRequest>>;
  try {
    prRef = await getPullRequest(octokit, { ...target, prNumber: event.prNumber });
  } catch (err) {
    log.warn(
      { err, fullName: event.fullName, prNumber: event.prNumber },
      'mention: could not fetch PR head — skipped',
    );
    await replyToMention(
      app,
      event,
      octokit,
      "**Tently couldn't read this pull request** from the GitHub API, so there's nothing to review yet. This is usually transient or a permissions gap on the installation — mention `@tently review` again to retry.",
    );
    return 0;
  }

  const data = mentionJobSchema.parse({
    orgId: repo.orgId,
    repoId: repo.id,
    installationId: event.installationId,
    fullName: event.fullName,
    prNumber: event.prNumber,
    headSha: prRef.headSha,
    baseRef: prRef.baseRef,
    commentId: event.commentId,
    commenterLogin: event.commenterLogin,
    instruction: event.instruction,
    // Carried onto the review it may dispatch, to measure time to review.
    requestedAt: Date.now(),
  });
  // Classification is quick; a transient flake gets a few delayed retries (the
  // same default policy the non-review queues use).
  await app.jobs.enqueue(JOB_NAMES.mention, data, MENTION_RETRY);

  // Ack receipt with 👀 (best-effort) — "seen"; the worker performs the action.
  try {
    await addIssueCommentReaction(octokit, {
      ...target,
      commentId: event.commentId,
      content: 'eyes',
    });
  } catch (err) {
    log.warn({ err }, 'mention: failed to add ack reaction (ignored)');
  }

  log.info(
    { fullName: event.fullName, prNumber: event.prNumber, actor: event.commenterLogin },
    'mention: enqueued',
  );
  return 1;
}

export async function webhooksRoutes(app: FastifyInstance, opts: { config: Config }) {
  const { config } = opts;

  // Dedup redelivered events by X-GitHub-Delivery. Durable (Postgres) when a DB
  // client is wired, so a redelivery is ignored across restarts and replicas; a
  // no-DB boot (or a test with fake repositories) falls back to the per-instance
  // in-memory guard. Both keep record-after-success semantics: a delivery that
  // failed handling is NOT marked seen, so GitHub's retry gets a real second try.
  const memoryDedup = new DeliveryDedup();
  const deliveries: WebhookDeliveryStore = app.dbClient
    ? new PgWebhookDeliveryStore(app.dbClient)
    : {
        seen: async (id) => memoryDedup.seen(id),
        record: async (id) => {
          memoryDedup.remember(id);
        },
      };

  // Raw-body parser, scoped to this plugin only (see file header).
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) =>
    done(null, body),
  );

  app.withTypeProvider<ZodTypeProvider>().post(
    '/webhooks/github',
    {
      // GitHub push payloads can be large (many commits/files); cap higher than
      // the conservative global limit but still bounded. Oversized → 413.
      bodyLimit: config.WEBHOOK_BODY_LIMIT_BYTES,
      // Tighter rate-limit cap on the unauthenticated receiver (keyed by IP via
      // the global keyGenerator in security.ts).
      config: {
        rateLimit: {
          max: config.RATE_LIMIT_WEBHOOK_MAX,
          timeWindow: config.RATE_LIMIT_WINDOW_MS,
        },
      },
      schema: {
        tags: ['webhooks'],
        summary: 'GitHub App webhook receiver',
        description:
          'Verifies the X-Hub-Signature-256 HMAC over the raw body, parses the event, ' +
          'and enqueues review/extract jobs (installation events sync repo access instead). ' +
          '202 handled, 200 duplicate delivery, ' +
          '204 ignored, 401 bad signature, 503 unconfigured.',
        response: {
          200: duplicateResponseSchema,
          202: enqueuedResponseSchema,
          204: z.null(),
          400: errorResponseSchema,
          401: errorResponseSchema,
          503: errorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      if (!isGithubWebhookConfigured(config) || !config.GITHUB_WEBHOOK_SECRET) {
        return reply.code(503).send({ error: 'GitHub webhooks are not configured.' });
      }
      if (!app.jobs || !app.repositories) {
        return reply.code(503).send({ error: 'Database is not configured.' });
      }

      // The parser above leaves the raw JSON string on `request.body`.
      const rawBody = typeof request.body === 'string' ? request.body : '';
      const signature = request.headers['x-hub-signature-256'];
      if (
        !verifyWebhookSignature(
          config.GITHUB_WEBHOOK_SECRET,
          rawBody,
          Array.isArray(signature) ? signature[0] : signature,
        )
      ) {
        return reply.code(401).send({ error: 'Invalid webhook signature.' });
      }

      // Idempotency: GitHub redelivers on our timeout/5xx, so the same delivery
      // can arrive twice. Once the signature is verified, ack a delivery we've
      // already handled with 200 and enqueue nothing. Best-effort/in-memory —
      // see delivery-dedup.ts for the durable-store upgrade.
      const deliveryHeader = request.headers['x-github-delivery'];
      const deliveryId = Array.isArray(deliveryHeader) ? deliveryHeader[0] : deliveryHeader;
      if (deliveryId && (await deliveries.seen(deliveryId))) {
        return reply.code(200).send({ duplicate: true, enqueued: 0 });
      }

      const eventName = request.headers['x-github-event'];
      const eventHeader = Array.isArray(eventName) ? eventName[0] : eventName;

      let payload: unknown;
      try {
        payload = JSON.parse(rawBody);
      } catch {
        return reply.code(400).send({ error: 'Body is not valid JSON.' });
      }

      const event = parseWebhookEvent(eventHeader ?? '', payload);
      if (!event) {
        // An event/action we don't act on. Signature was valid, so 204 (ack).
        if (deliveryId) await deliveries.record(deliveryId);
        return reply.code(204).send();
      }

      // A reviewer's `/tently …` reply to a finding comment: apply feedback +
      // lifecycle synchronously (a couple of org-scoped DB writes, no clone/LLM),
      // then ack. Fail-safe — unknown finding / non-command still 2xx.
      if (event.kind === 'finding_command') {
        const applied = await applyFindingCommand(event, app.repositories, app.githubApp, app.log);
        if (deliveryId) await deliveries.record(deliveryId);
        if (!applied) {
          return reply.code(204).send();
        }
        return reply.code(202).send({ enqueued: 0, skipped: 0 });
      }

      // A `@tently …` mention: authorize the commenter, resolve the PR head, and
      // enqueue a `mention` job for the worker to classify + dispatch. The GitHub
      // I/O (permission check, PR lookup) happens here, not in the pure mapper.
      // Fail-safe — unauthorized / unresolved still 2xx.
      if (event.kind === 'mention') {
        const enqueued = await applyMention(app, event);
        if (deliveryId) await deliveries.record(deliveryId);
        if (enqueued === 0) {
          return reply.code(204).send();
        }
        return reply.code(202).send({ enqueued, skipped: 0 });
      }

      // Repos granted or removed on GitHub: bring the repos we know up to date,
      // register new ones (off, unless the workspace's new repos start on). See
      // installation-sync.ts.
      if (event.kind === 'installation') {
        const synced = await syncInstallationEvent(
          {
            repositories: app.repositories,
            jobs: app.jobs,
            log: app.log,
            githubApp: app.githubApp,
          },
          event,
        );
        app.log.info(
          { installationId: event.installationId, action: event.action, ...synced },
          'webhook: installation synced',
        );
        if (deliveryId) await deliveries.record(deliveryId);
        return reply.code(202).send({ enqueued: 0, skipped: synced.unknown });
      }

      const scopes = await resolveScopes(event, app.repositories, app.log);
      const resolver: RepoScopeResolver = (_installationId, fullName) => scopes.get(fullName);
      const jobs = webhookEventToJobs(event, resolver);

      const skipped = fullNamesForEvent(event).length - scopes.size;
      if (event.kind === 'pull_request') {
        const scope = scopes.get(event.fullName);
        if (scope && skipsDependencyPr(event, scope)) {
          await postSkippedDependencyCheck(app, event);
        }
      }
      for (const job of jobs) {
        if (job.name === JOB_NAMES.reviewPr) {
          // A new head SHA supersedes any queued (not yet started) review of
          // the same PR — reviewing an outdated commit is pure wasted LLM spend.
          const superseded = await app.jobs.purgeForPr(job.data.repoId, job.data.prNumber);
          await closeSupersededChecks(app, superseded);
          const checkRunId = await startQueuedReviewCheck(app, job);
          // `requestedAt` starts the review's time-to-review clock (usage page).
          const data = { ...job.data, requestedAt: Date.now() };
          await app.jobs.enqueue(
            job.name,
            checkRunId === undefined ? data : { ...data, checkRunId },
            enqueueOptionsFor(job),
          );
          continue;
        }
        await app.jobs.enqueue(job.name, job.data, enqueueOptionsFor(job));
      }

      // Record the delivery only after a successful handling, so a failure that
      // GitHub retries is not swallowed as a duplicate.
      if (deliveryId) await deliveries.record(deliveryId);
      return reply.code(202).send({ enqueued: jobs.length, skipped });
    },
  );
}
