import fastifyMultipart from '@fastify/multipart';
import {
  type CreateDecisionInput,
  type Decision,
  type FailureKind,
  JOB_NAMES,
  LLM_REFUSED_MESSAGE,
  MAX_PR_MINING_LIMIT,
  ORG_KEY_FAILURE_MESSAGE,
  type Repo,
  type ServiceManifest,
  type UpdateDecisionInput,
  classifyFailure,
  createDecisionSchema,
  decisionEditAuditData,
  decisionEnforcementSchema,
  decisionSchema,
  decisionScopeSchema,
  decisionStatusSchema,
  dedupeByTitle,
  exemplarSchema,
  findingCategorySchema,
  findingFeedbackSignalSchema,
  findingOutcomesSchema,
  findingSeveritySchema,
  findingStateSchema,
  indexErrorReason,
  indexProgressSchema,
  newRepoSettings,
  prSummarySchema,
  repoBranchConfigSchema,
  repoBulkSettingsSchema,
  repoSelectionSchema,
  restoredStatus,
  reviewCheckModeSchema,
  reviewTriggerModeSchema,
  serviceManifestSchema,
  storedFindingSchema,
  suggestOnboardingMode,
  tierOnApproval,
  wrapUntrusted,
} from '@repo/core';
import { type OctokitLike, parseRepoTarget } from '@repo/github';
import { extractDecisions, loadMiningPrompt } from '@repo/llm';
import { captureError } from '@repo/observability';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authorize } from '../auth/authorization.js';
import type { Config } from '../config.js';
import { type AuditEntry, recordAudit } from '../lib/audit.js';
import {
  type DuplicateRef,
  type KeptCandidate,
  findExistingDuplicates,
  findTwinInRequest,
} from '../lib/decision-dedupe.js';
import { DocParseError, UnsupportedDocTypeError, extractDocText } from '../lib/doc-text.js';
import { installUrlsFor, verifyInstallState } from '../lib/install-state.js';
import { accountLoginsFor, writableRepoIds } from '../lib/installation-access.js';
import {
  InstallationNotAccessibleError,
  syncInstallationRepos,
} from '../lib/installation-onboarding.js';
import { rememberWorkspace } from '../lib/last-workspace.js';
import {
  byFullName,
  indexJobFor,
  needsFirstIndex,
  turnReposOff,
  turnReposOn,
} from '../lib/repo-activation.js';
import { workspaceRepoDefaults } from '../lib/repo-defaults.js';

/**
 * Dashboard-facing REST API — the surface the web app (a separate `apps/web`
 * session) wires to. Unlike the MCP `/v1/decisions/search` route (API-key auth),
 * every endpoint here is authenticated by the session cookie and scoped to
 * `request.session.user.orgId`: a request without a session is a 401, and a
 * decision/finding belonging to another org reads as a 404 (never leaked).
 *
 * zod-first throughout: request/response schemas here validate input and feed the
 * OpenAPI spec, and the `Decision`/`StoredFinding` response shapes are reused
 * straight from `@repo/core` rather than re-declared.
 */

const errorSchema = z.object({ error: z.string() });

// ---------------------------------------------------------------------------
// Repos
// ---------------------------------------------------------------------------

const indexStatusSchema = z.enum(['PENDING', 'INDEXING', 'READY', 'FAILED', 'DISCONNECTED']);

const reviewBranchModeSchema = z.enum(['default_only', 'all', 'custom']);

/**
 * Body for `PATCH /v1/repos/:id/settings`: the branch-targeting config (from
 * core, validated once) plus optional trigger + check modes and the
 * dependency-PR switch. Each is optional so a save touching only one area leaves
 * the others untouched.
 */
const repoReviewSettingsSchema = repoBranchConfigSchema.and(
  z.object({
    reviewTriggerMode: reviewTriggerModeSchema.optional(),
    reviewCheckMode: reviewCheckModeSchema.optional(),
    reviewDependencyPrs: z.boolean().optional(),
  }),
);

const repoResponseSchema = z.object({
  id: z.string().uuid(),
  fullName: z.string(),
  defaultBranch: z.string(),
  /** Recent merged PRs mined per index; remembered so reindex pre-fills it. */
  prMiningLimit: z.number().int(),
  /** Which base branches trigger a PR review (see @repo/core shouldReviewBase). */
  reviewBranchMode: reviewBranchModeSchema,
  reviewBranchPatterns: z.array(z.string()),
  /** On which PR events an automatic review fires (see @repo/core shouldReviewOnEvent). */
  reviewTriggerMode: reviewTriggerModeSchema,
  /** How the review Check Run concludes: advisory (never blocks) or blocking. */
  reviewCheckMode: reviewCheckModeSchema,
  /** Whether dependency-update PRs (Dependabot, Renovate, …) auto-review. Off by default. */
  reviewDependencyPrs: z.boolean(),
  /** Detected services the dashboard groups decisions under (empty until indexed). */
  services: serviceManifestSchema,
  /** On: Tently reviews, mines and indexes it. Off: connected, nothing runs. */
  enabled: z.boolean(),
  /** The GitHub App installation it's connected through (its settings page: `GET /v1/github/repos`). */
  installationId: z.number().int().nullable(),
  indexState: z
    .object({
      status: indexStatusSchema,
      lastIndexedSha: z.string().nullable(),
      prMiningCursor: z.number().int().nullable(),
      progress: indexProgressSchema.nullable(),
      updatedAt: z.coerce.date(),
      /** Why a FAILED / DISCONNECTED index stopped, in customer copy (never the raw error). */
      error: z.string().nullable(),
      /** A PENDING index waiting out GitHub's rate limit: when it's due. */
      deferredUntil: z.coerce.date().nullable(),
    })
    .nullable(),
});

const reposResponseSchema = z.object({ repos: z.array(repoResponseSchema) });

/** A repo the Tently App can access for the org, plus whether it's already registered. */
const githubRepoSchema = z.object({
  githubRepoId: z.number().int(),
  fullName: z.string(),
  defaultBranch: z.string(),
  installationId: z.number().int(),
  /** True when this repo has already been added to the org (cross-checked in the DB). */
  alreadyAdded: z.boolean(),
  /** True when another workspace already connected this repo — can't be added here. */
  claimedElsewhere: z.boolean(),
});

/**
 * An App installation on one of the caller's GitHub accounts: where the add
 * dialog sends an owner to pick that account's repositories on GitHub.
 */
const githubInstallationSchema = z.object({
  id: z.number().int(),
  /** The account it's installed on. */
  login: z.string(),
  accountType: z.enum(['User', 'Organization']),
  /** `all`: every repo of the account; `selected`: the ones picked on GitHub. */
  repositorySelection: z.enum(['all', 'selected']),
  /** Its settings page on GitHub (org owners only, for an organization). */
  settingsUrl: z.string(),
});

const githubReposResponseSchema = z.object({
  repos: z.array(githubRepoSchema),
  installations: z.array(githubInstallationSchema),
});

/** Body for registering (onboarding) a repo — the fields `GET /v1/github/repos` returns. */
/** User-chosen PR mine budget: 1–1000 recent merged PRs. Optional on input. */
const prMiningLimitInput = z.number().int().min(1).max(MAX_PR_MINING_LIMIT).optional();

const createRepoBodySchema = z.object({
  githubRepoId: z.number().int(),
  fullName: z.string().min(1),
  defaultBranch: z.string().min(1),
  installationId: z.number().int(),
  prMiningLimit: prMiningLimitInput,
});

/** Body for re-running indexing — an optional new PR budget to remember. */
const reindexBodySchema = z.object({
  prMiningLimit: prMiningLimitInput,
  /**
   * Index a repo that is off: turn it on with it (the first index of a repo
   * that was only added). Without it, an off repo is refused.
   */
  enable: z.boolean().optional(),
  /** The review mode to set with a first index. */
  reviewTriggerMode: reviewTriggerModeSchema.optional(),
});

/** A refused index: the repo is off. */
const repoOffErrorSchema = z.object({
  error: z.string(),
  code: z.literal('repo_off'),
});

const REPO_OFF_MESSAGE = 'This repository is off. Turn it on first.';

const setEnabledBodySchema = z.object({
  repoIds: repoSelectionSchema,
  enabled: z.boolean(),
});

/** Index many repos at once: the Repositories page's bulk "Index". */
const indexReposBodySchema = z.object({
  /** Repos to index, in order. Repos that already have an index (or one running) are ignored. */
  repoIds: z.array(z.string().uuid()).min(1).max(1000),
  reviewTriggerMode: reviewTriggerModeSchema,
  prMiningLimit: prMiningLimitInput,
});

/** What onboarding shows after an install: its repos, and how to start. */
const onboardingSyncSchema = z.object({
  installationId: z.number().int(),
  repos: z.array(
    z.object({
      id: z.string().uuid(),
      fullName: z.string(),
      enabled: z.boolean(),
      /** Brought in by this install (off): the owner decides it now. */
      isNew: z.boolean(),
      reviewTriggerMode: reviewTriggerModeSchema,
      /** null = never indexed. */
      indexStatus: indexStatusSchema.nullable(),
    }),
  ),
  /** New repos left out: the user can't write to them on GitHub. */
  inaccessible: z.number().int(),
  /** Repos already connected to another workspace: they stay there. */
  claimedElsewhere: z.number().int().optional(),
  /** Whether repos granted on GitHub later start on (the workspace's default). */
  newRepoEnabled: z.boolean(),
  suggestion: z.object({ reviewTriggerMode: reviewTriggerModeSchema }),
});

const onboardingStartBodySchema = z.object({
  installationId: z.number().int().positive(),
  /** The repos to turn on (this installation's; others are ignored). */
  repoIds: z.array(z.string().uuid()).max(1000),
  reviewTriggerMode: reviewTriggerModeSchema,
  /** Keep the review mode as the workspace's default for repos added later. */
  saveAsDefaults: z.boolean().default(false),
  /** Whether repos granted on GitHub later start on; omitted = unchanged. */
  newRepoEnabled: z.boolean().optional(),
});

const activationResultSchema = z.object({
  id: z.string().uuid(),
  enabled: z.boolean(),
  indexing: z.boolean(),
  skipped: z.enum(['not_connected', 'not_indexed']).optional(),
});

/** The persisted repo returned after onboarding. */
const registeredRepoSchema = z.object({
  id: z.string().uuid(),
  githubRepoId: z.number().int(),
  fullName: z.string(),
  defaultBranch: z.string(),
  installationId: z.number().int().nullable(),
  prMiningLimit: z.number().int(),
});

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

/**
 * A repeatable/CSV enum query param. Accepts `?status=A&status=B` (Fastify parses
 * repeated keys to an array) or `?status=A,B`, and normalizes to a validated array.
 * Absent → undefined (no filter).
 */
function enumArrayParam<T extends z.ZodTypeAny>(schema: T) {
  return z
    .preprocess((v) => {
      if (v == null) return undefined;
      const parts = (Array.isArray(v) ? v : String(v).split(',')).map((s) => String(s).trim());
      const filtered = parts.filter(Boolean);
      return filtered.length ? filtered : undefined;
    }, z.array(schema))
    .optional();
}

/** A free-text filter param: trimmed, empty → undefined (no filter). */
const textFilterParam = z
  .string()
  .trim()
  .optional()
  .transform((v) => (v ? v : undefined));

const decisionsListQuerySchema = z.object({
  repoId: z.string().uuid().optional(),
  status: enumArrayParam(decisionStatusSchema),
  enforcement: enumArrayParam(decisionEnforcementSchema),
  q: textFilterParam,
  // A repo's decisions are bounded (~500), so the dashboard fetches them in one
  // page — see MAX_DECISION_LIST_LIMIT in @repo/db.
  limit: z.coerce.number().int().min(1).max(500).optional(),
  cursor: z.string().optional(),
});

const decisionsListResponseSchema = z.object({
  decisions: z.array(decisionSchema),
  nextCursor: z.string().optional(),
});

/** Count filters mirror the list's, minus status/pagination. */
const decisionsCountQuerySchema = z.object({
  repoId: z.string().uuid().optional(),
  enforcement: enumArrayParam(decisionEnforcementSchema),
  q: textFilterParam,
});

const decisionsCountResponseSchema = z.object({
  counts: z.object({
    ACTIVE: z.number().int().nonnegative(),
    PROPOSED: z.number().int().nonnegative(),
    SUPERSEDED: z.number().int().nonnegative(),
    REJECTED: z.number().int().nonnegative(),
    ARCHIVED: z.number().int().nonnegative(),
  }),
});

const idParamsSchema = z.object({ id: z.string().uuid() });

const decisionImpactResponseSchema = z.object({
  findings: z.number().int().nonnegative(),
  lastCitedAt: z.string().datetime().nullable(),
});

/**
 * Curation actions the dashboard maps to a target lifecycle status. `restore`
 * undoes reject/archive — its target depends on where the decision is now
 * (core's `restoredStatus`), so it isn't in the fixed map.
 */
const decisionActionSchema = z.enum(['approve', 'reject', 'archive', 'restore']);
const STATUS_BY_ACTION = {
  approve: 'ACTIVE',
  reject: 'REJECTED',
  archive: 'ARCHIVED',
} as const;

/** The history event each curation verb records. */
const AUDIT_BY_ACTION = {
  approve: 'decision.approved',
  reject: 'decision.rejected',
  archive: 'decision.archived',
  restore: 'decision.restored',
} as const;

/**
 * The status change a curation verb makes to a decision as it stands: approve
 * also ratifies a PROPOSED-tier inference as EXPLICIT (so an approved decision
 * never still reads as "Proposed"); restore goes back to where reject/archive
 * took it from, and is refused from anywhere else. One rule for the single and
 * the bulk PATCH.
 */
function curationStatusPatch(
  existing: Pick<Decision, 'status' | 'tier'>,
  action: z.infer<typeof decisionActionSchema>,
): { patch: UpdateDecisionInput } | { error: string } {
  if (action === 'restore') {
    const target = restoredStatus(existing.status);
    return target
      ? { patch: { status: target } }
      : { error: 'Only a rejected or archived decision can be restored.' };
  }
  const patch: UpdateDecisionInput = { status: STATUS_BY_ACTION[action] };
  if (action === 'approve') {
    const tier = tierOnApproval(existing.tier);
    if (tier !== existing.tier) patch.tier = tier;
  }
  return { patch };
}

/** Most decisions one bulk curation call takes. */
const DECISIONS_BULK_MAX = 200;

const decisionPatchBodySchema = z.object({
  /**
   * approve → ACTIVE (a PROPOSED-tier inference becomes EXPLICIT), reject →
   * REJECTED, archive → ARCHIVED, restore → back to the queue (REJECTED) or to
   * active (ARCHIVED); 409 from any other status.
   */
  status: decisionActionSchema.optional(),
  title: z.string().min(1).max(300).optional(),
  rationale: z.string().optional(),
  scope: decisionScopeSchema.optional(),
  /** Curation can promote a rule to BLOCKING (or walk one back to ADVISORY). */
  enforcement: decisionEnforcementSchema.optional(),
  exemplars: z.array(exemplarSchema).optional(),
});

/**
 * Body for `POST /v1/decisions`: the full create shape from core plus the target
 * `repoId`. `orgId` is never client-set — it comes from the session.
 */
const createDecisionBodySchema = createDecisionSchema.extend({
  repoId: z.string().uuid(),
});

/**
 * Body for `POST /v1/decisions/batch`: the confirmed rows from a doc import. One
 * `repoId` for the whole batch; capped so one request can't create unboundedly.
 */
const batchCreateDecisionsBodySchema = z.object({
  repoId: z.string().uuid(),
  decisions: z.array(createDecisionSchema).min(1).max(50),
  /**
   * Where the rows came from, for their history: `import` (a doc import's
   * confirmed rows) or `manual` (typed in — the default).
   */
  source: z.enum(['manual', 'import']).optional(),
});

/** An existing decision a candidate said the same thing as. */
const duplicateRefSchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  similarity: z.number(),
});

/** 409 body for a single create the store already has — the error plus the row. */
const duplicateConflictSchema = z.object({
  error: z.string(),
  duplicateOf: duplicateRefSchema,
});

const batchCreateDecisionsResponseSchema = z.object({
  decisions: z.array(decisionSchema),
  /**
   * Rows that were not created because the store (or an earlier row in the same
   * batch) already says the same thing. Reported rather than silently dropped, so
   * the UI can say "8 added, 3 already existed" instead of losing three rows.
   */
  skipped: z.array(
    z.object({
      index: z.number().int(),
      title: z.string(),
      duplicateOf: duplicateRefSchema.nullable(),
    }),
  ),
});

/**
 * Response for `POST /v1/decisions/import`: candidate decisions extracted from the
 * uploaded doc, in the create shape so the browser can edit and re-submit them,
 * each with the verbatim `sourceQuote` it was extracted from (preview-only, shown
 * in the review UI — not persisted). Nothing is saved until the user confirms via
 * `POST /v1/decisions/batch`.
 */
const importPreviewResponseSchema = z.object({
  decisions: z.array(
    z.object({
      decision: createDecisionSchema,
      sourceQuote: z.string(),
      /**
       * The decision already in the store that says this — the reviewer sees it
       * before saving, and the row arrives unselected. Null when it's new.
       */
      duplicateOf: duplicateRefSchema.nullable(),
    }),
  ),
});

/** Upload cap for doc import — large enough for a book-length PRD, bounded. */
const IMPORT_MAX_BYTES = 15 * 1024 * 1024;

/**
 * Most candidates one import preview will return. Matches the cap on
 * `/v1/decisions/batch`, which is where the confirmed rows go — previewing more
 * than one save can carry is a dead end, and every extra candidate costs an
 * embed plus a vector-recall query inside a single request.
 */
const IMPORT_MAX_CANDIDATES = 50;

/**
 * The repo's detected services, rendered for the import prompt's `serviceKey`
 * field: the model picks one of these keys and the route resolves it back to the
 * service's own globs. Empty manifest (repo not indexed yet) → no section, and the
 * prompt's service instructions become inert.
 */
function renderServiceManifest(services: ServiceManifest): string {
  if (services.length === 0) return '';
  const lines = services.map(
    (s) =>
      `- \`${s.key}\` — ${clip(s.label)}${s.description ? `: ${clip(s.description)}` : ''} (paths: ${s.globs.map(clip).join(', ')})`,
  );
  // The manifest is repo-derived: the worker's service detection writes it from
  // files in the repo, so its labels and descriptions are untrusted text on the
  // same footing as the uploaded document. Fence it as DATA rather than letting
  // a hostile repo's service description land in the trusted instruction channel.
  return `\n${wrapUntrusted(lines.join('\n'), 'detected repo services')}`;
}

/** Cap one manifest field so a pathological label can't crowd out the prompt. */
function clip(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** The history event a decision's creation records — typed in, or a doc import's row. */
function createdAuditEntry(decision: Decision, source: 'manual' | 'import'): AuditEntry {
  return {
    action: source === 'import' ? 'decision.imported' : 'decision.created',
    subjectType: 'decision',
    subjectId: decision.id,
    subjectLabel: decision.title,
    data: { status: decision.status, tier: decision.tier, enforcement: decision.enforcement },
  };
}

// ---------------------------------------------------------------------------
// Findings
// ---------------------------------------------------------------------------

const findingsListQuerySchema = z.object({
  repoId: z.string().uuid().optional(),
  state: enumArrayParam(findingStateSchema),
  category: enumArrayParam(findingCategorySchema),
  severity: enumArrayParam(findingSeveritySchema),
  decision: z.string().uuid().optional(),
  q: textFilterParam,
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: z.string().optional(),
});

const findingsListResponseSchema = z.object({
  findings: z.array(storedFindingSchema),
  nextCursor: z.string().optional(),
});

/** Count filters mirror the list's, minus state/pagination. */
const findingsCountQuerySchema = z.object({
  repoId: z.string().uuid().optional(),
  category: enumArrayParam(findingCategorySchema),
  severity: enumArrayParam(findingSeveritySchema),
  decision: z.string().uuid().optional(),
  q: textFilterParam,
});

const findingsCountResponseSchema = z.object({
  counts: z.object({
    POSTED: z.number().int().nonnegative(),
    RESOLVED: z.number().int().nonnegative(),
    DISMISSED: z.number().int().nonnegative(),
  }),
});

const findingOutcomesQuerySchema = z.object({
  repoId: z.string().uuid().optional(),
  /** Only findings raised in the last N days; omitted = all time. */
  days: z.coerce.number().int().min(1).max(365).optional(),
});

/**
 * A reaction, or `null` / `CLEAR` to take a 👍/👎 back (stored as a CLEARED
 * event, so the trail stays append-only).
 */
const findingFeedbackBodySchema = z.object({
  signal: z.union([findingFeedbackSignalSchema, z.literal('CLEAR'), z.null()]),
});
const findingStateBodySchema = z.object({ state: findingStateSchema });
/** Bulk resolve / dismiss / reopen from the Findings list's selection. */
const findingsStateBodySchema = z.object({
  ids: z.array(z.string().uuid()).min(1).max(200),
  state: findingStateSchema,
});

// ---------------------------------------------------------------------------
// Pull requests (a PR-centric view over findings)
// ---------------------------------------------------------------------------

/**
 * Derived PR status filter: `open` = needs attention (open findings, or a failed
 * last review), `clear` = doesn't, `all`.
 */
const prAttentionSchema = z.enum(['open', 'clear', 'all']);

const prsListQuerySchema = z.object({
  repoId: z.string().uuid().optional(),
  attention: prAttentionSchema.optional(),
  category: enumArrayParam(findingCategorySchema),
  q: textFilterParam,
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: z.string().optional(),
});

const prsListResponseSchema = z.object({
  prs: z.array(prSummarySchema),
  nextCursor: z.string().optional(),
});

/** Count filters mirror the list's, minus attention/pagination. */
const prsCountQuerySchema = z.object({
  repoId: z.string().uuid().optional(),
  category: enumArrayParam(findingCategorySchema),
  q: textFilterParam,
});

const prsCountResponseSchema = z.object({
  counts: z.object({
    open: z.number().int().nonnegative(),
    clear: z.number().int().nonnegative(),
    all: z.number().int().nonnegative(),
  }),
});

/** A PR is addressed by its repo + number (there is no PR id — it's a derived view). */
const prParamsSchema = z.object({
  repoId: z.string().uuid(),
  prNumber: z.coerce.number().int().nonnegative(),
});

const prDetailResponseSchema = z.object({
  summary: prSummarySchema,
  findings: z.array(storedFindingSchema),
});

/** One changed file in a PR diff, fetched live from GitHub (never persisted). */
const prDiffFileSchema = z.object({
  path: z.string(),
  /** GitHub's file status: added | modified | removed | renamed | copied | changed. */
  status: z.string(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  /** Unified-diff hunk text; null when GitHub omits it (binary or too large). */
  patch: z.string().nullable(),
  /** Prior path for a rename, else null. */
  previousPath: z.string().nullable(),
});

/** Most changed files a PR diff returns (three pages of GitHub's 100). */
const PR_DIFF_MAX_FILES = 300;

const prDiffResponseSchema = z.object({
  files: z.array(prDiffFileSchema),
  /** True when the PR changes more files than `maxFiles`, the most returned. */
  truncated: z.boolean(),
  /** The most files a diff returns ({@link PR_DIFF_MAX_FILES}), for "showing the first N". */
  maxFiles: z.number().int().positive(),
});

/** The subset of GitHub's `pulls/{}/files` item we read. */
interface GithubPrFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
  previous_filename?: string;
}

/**
 * Embed the title+rationale of each decision for storage, in one batched call —
 * the same text the miner embeds (`storeMinedDecisions`), so manually-created and
 * mined decisions are searchable alike. Returns one vector per input in order;
 * an entry is `null` when the embedder is a no-op (unkeyed) or returns nothing.
 */
async function embedDecisions(
  app: FastifyInstance,
  orgId: string,
  repoId: string,
  inputs: CreateDecisionInput[],
): Promise<(number[] | null)[]> {
  const texts = inputs.map((d) => `${d.title}\n\n${d.rationale ?? ''}`.trim());
  const { embeddings } = await app.embedder.embed({
    texts,
    attribution: { orgId, repoId, operation: 'decision-create' },
  });
  return inputs.map((_, i) => embeddings[i] ?? null);
}

export async function dashboardRoutes(app: FastifyInstance, opts: { config: Config }) {
  const { config } = opts;
  const typed = app.withTypeProvider<ZodTypeProvider>();

  // Multipart parsing is registered on this (encapsulated) dashboard scope only —
  // it adds `request.file()` for the doc-import route without touching the global
  // JSON body pipeline the other routes use. The size cap rejects oversize files.
  await app.register(fastifyMultipart, {
    limits: { fileSize: IMPORT_MAX_BYTES, files: 1, fields: 4 },
  });

  // ----- Repos ------------------------------------------------------------

  typed.get(
    '/v1/repos',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'List the org repos with their index status',
        response: { 200: reposResponseSchema, 401: errorSchema, 503: errorSchema },
      },
    },
    async (request, reply) => {
      // Reads require membership too (viewer floor) — re-derived per request, so a
      // removed member loses access immediately, not at session expiry.
      const auth = await authorize(app, request, 'viewer');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      const user = auth;
      const repositories = app.repositories;
      const { orgId } = user;

      const repos = await repositories.repos.listByOrg(orgId);
      // One read for every repo's state (not one per repo: a workspace can have hundreds).
      const states = new Map(
        (await repositories.indexState.listByOrg(orgId)).map((st) => [st.repoId, st]),
      );
      // When a PENDING index is waiting out GitHub's rate limit (the queue knows,
      // the state row doesn't). Best-effort: the list never fails over it.
      const pending = repos.filter((r) => states.get(r.id)?.status === 'PENDING').map((r) => r.id);
      const deferred =
        pending.length > 0 && app.jobs?.deferredIndexStarts
          ? await app.jobs.deferredIndexStarts(pending).catch((err: unknown) => {
              request.log.warn({ err }, 'repos: could not read deferred indexes');
              return new Map<string, Date>();
            })
          : new Map<string, Date>();
      const withState = await Promise.all(
        repos.map(async (repo) => {
          const state = states.get(repo.id);
          return {
            id: repo.id,
            fullName: repo.fullName,
            defaultBranch: repo.defaultBranch,
            prMiningLimit: repo.prMiningLimit,
            reviewBranchMode: repo.reviewBranchMode,
            reviewBranchPatterns: repo.reviewBranchPatterns,
            reviewTriggerMode: repo.reviewTriggerMode,
            reviewCheckMode: repo.reviewCheckMode,
            reviewDependencyPrs: repo.reviewDependencyPrs,
            services: repo.services,
            enabled: repo.enabled,
            installationId: repo.installationId ?? null,
            indexState: state
              ? {
                  status: state.status,
                  lastIndexedSha: state.lastIndexedSha,
                  prMiningCursor: state.prMiningCursor,
                  progress: state.progress ?? null,
                  updatedAt: state.updatedAt,
                  error: indexErrorReason(state.status, state.error),
                  deferredUntil: deferred.get(repo.id) ?? null,
                }
              : null,
          };
        }),
      );
      // Canonical order: alphabetical by full name (owner/name), case-insensitive.
      // The picker (`/v1/github/repos`) sorts the same way, so the switcher and the
      // add dialog list repos in the same order.
      withState.sort((a, b) => byFullName(a, b));
      return reply.code(200).send({ repos: withState });
    },
  );

  // List the GitHub repos the Tently App is installed on for every account the
  // caller can reach — their personal login plus the orgs they belong to —
  // flagged with whether each is already registered, plus the installations
  // themselves with their settings page on GitHub (the add dialog links each
  // straight there to pick more repos, instead of GitHub's account chooser).
  // This is the add-repo picker: App-level installations are discovered from
  // the session's account logins, so org-owned installs surface too and no
  // user token is needed.
  typed.get(
    '/v1/github/repos',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'List the GitHub repos the Tently App can access for the org',
        response: { 200: githubReposResponseSchema, 401: errorSchema, 503: errorSchema },
      },
    },
    async (request, reply) => {
      // Reads require membership too (viewer floor) — re-derived per request, so a
      // removed member loses access immediately, not at session expiry.
      const auth = await authorize(app, request, 'viewer');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      const user = auth;
      if (!app.githubApp) return reply.code(503).send({ error: 'GitHub App is not configured.' });
      const { orgId } = user;

      // Accounts to search for App installations: the logins captured at login
      // (personal + orgs the user belonged to then) UNION the owners of repos
      // already connected to this workspace. The login snapshot goes stale when a
      // user installs the App on a new org *after* logging in — but any repo
      // they've connected from that org reveals its owner login, so the whole
      // installation (including not-yet-added repos) surfaces without a re-login.
      const existing = await app.repositories.repos.listByOrg(orgId);
      const logins = accountLoginsFor(request.session.user?.githubLogins ?? [], existing);
      if (logins.length === 0) return reply.code(200).send({ repos: [], installations: [] });

      // App-accessible repos, cross-checked against what's already registered,
      // and the installations granting them (where to pick more on GitHub).
      const { installations, repos: appRepos } =
        await app.githubApp.listInstallationsForAccounts(logins);
      const addedIds = new Set(existing.map((r) => r.githubRepoId));
      // A GitHub repo maps to one workspace: flag any not-ours repo that another
      // org already connected, so the picker can show it as unavailable rather
      // than offering an Add that 409s. Only the not-already-added ones need the
      // global check.
      const repoRepo = app.repositories.repos;
      const claimedElsewhere = new Set(
        (
          await Promise.all(
            appRepos
              .filter((r) => !addedIds.has(r.githubRepoId))
              .map(async (r) =>
                (await repoRepo.findByGithubRepoId(r.githubRepoId)) ? r.githubRepoId : null,
              ),
          )
        ).filter((id): id is number => id !== null),
      );
      const repos = appRepos
        .map((r) => ({
          githubRepoId: r.githubRepoId,
          fullName: r.fullName,
          defaultBranch: r.defaultBranch,
          installationId: r.installationId,
          alreadyAdded: addedIds.has(r.githubRepoId),
          claimedElsewhere: claimedElsewhere.has(r.githubRepoId),
        }))
        // Same canonical order as the connected-repos list (`GET /v1/repos`), so
        // the add dialog and the repo switcher agree.
        .sort(byFullName);
      return reply.code(200).send({
        repos,
        installations: [...installations].sort((a, b) =>
          a.login.localeCompare(b.login, undefined, { sensitivity: 'base' }),
        ),
      });
    },
  );

  // The public GitHub App install URL, so the dashboard can send a user straight
  // into GitHub's "Install App" flow (self-serve) rather than asking them to find
  // it manually. The App slug never changes, so it's fetched from GitHub once.
  let cachedInstallUrl: string | null | undefined;
  const resolveInstallUrl = async (): Promise<string | null> => {
    if (cachedInstallUrl !== undefined) return cachedInstallUrl;
    try {
      const { data } = await app.githubApp!.app.octokit.request('GET /app');
      cachedInstallUrl = data?.slug
        ? `https://github.com/apps/${data.slug}/installations/new`
        : null;
    } catch {
      cachedInstallUrl = null;
    }
    return cachedInstallUrl;
  };

  typed.get(
    '/v1/github/app',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'GitHub App install info for self-serve onboarding',
        response: {
          200: z.object({
            configured: z.boolean(),
            installUrl: z.string().nullable(),
            /**
             * The install link per review mode, its `state` signed for this
             * session: the setup callback gives the repos the install adds
             * that mode (see lib/install-state.ts).
             */
            installUrls: z
              .object({ manual: z.string(), on_open: z.string(), on_open_and_commit: z.string() })
              .nullable(),
          }),
          401: errorSchema,
          403: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      // Membership-gated like every other dashboard endpoint (viewer floor) —
      // the install flow belongs to a workspace the caller is a member of.
      const auth = await authorize(app, request, 'viewer');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.githubApp) {
        return reply.code(200).send({ configured: false, installUrl: null, installUrls: null });
      }
      const installUrl = await resolveInstallUrl();
      const userId = request.session.user?.userId;
      const installUrls =
        installUrl && userId
          ? installUrlsFor(installUrl, config.SESSION_SECRET, { orgId: auth.orgId, userId })
          : null;
      return reply.code(200).send({ configured: true, installUrl, installUrls });
    },
  );

  // GitHub's post-install "Setup URL" callback. After a user installs the App
  // (or changes its repos) on GitHub, GitHub redirects the browser here with the
  // installation id. Point the App's "Setup URL" at <api>/v1/github/setup. The
  // session cookie rides along on this top-level GET (SameSite=Lax).
  //
  // Nothing is registered here: the owner lands on the dashboard's onboarding
  // (`/onboarding`), which brings the installation's repos in off
  // (`POST /v1/onboarding/installations/:id/sync`) and turns on the ones they
  // pick, with the review mode they pick (`POST /v1/onboarding/start`). `state`
  // — the review mode picked before going to GitHub, signed for this session —
  // rides along to pre-fill it.
  const webOrigin = process.env.WEB_ORIGIN ?? 'http://localhost:3000';
  typed.get(
    '/v1/github/setup',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'GitHub App post-install callback — sends the owner to onboarding',
        querystring: z.object({
          installation_id: z.string().optional(),
          setup_action: z.string().optional(),
          state: z.string().optional(),
        }),
        response: { 302: z.null() },
      },
    },
    async (request, reply) => {
      const installationId = Number(request.query.installation_id);
      const valid = Number.isSafeInteger(installationId) && installationId > 0;
      const onboarding = valid
        ? `/onboarding?installation_id=${installationId}${
            request.query.state ? `&state=${encodeURIComponent(request.query.state)}` : ''
          }`
        : '/overview';
      // Bringing an installation's repos in is repo management → owner (same
      // gate as POST /v1/repos). A browser redirect, so an authz failure
      // redirects: signed out → login, then onboarding; a non-owner → overview.
      let auth = await authorize(app, request, 'owner');
      // Installed while a workspace they don't own was active: continue in one
      // they own (their personal workspace first) rather than refusing.
      const sessionUser = request.session.user;
      if (!auth.ok && auth.code === 403 && sessionUser && app.repositories) {
        const owned = (await app.repositories.memberships.listForUser(sessionUser.githubUserId))
          .filter((w) => w.role === 'owner')
          .sort(
            (a, b) =>
              Number(b.org.githubLogin === sessionUser.githubLogin) -
              Number(a.org.githubLogin === sessionUser.githubLogin),
          );
        const target = owned[0];
        if (target) {
          request.session.user = { ...sessionUser, orgId: target.org.id, role: 'owner' };
          rememberWorkspace(reply, target.org.id, config.NODE_ENV === 'production');
          auth = await authorize(app, request, 'owner');
        }
      }
      if (!auth.ok) {
        if (auth.code === 401) {
          return reply.redirect(`${webOrigin}/login?next=${encodeURIComponent(onboarding)}`);
        }
        return reply.redirect(`${webOrigin}/overview?error=owner_required`);
      }
      // Someone without rights on the account asked its owner to install the
      // App: nothing is installed yet.
      if (request.query.setup_action === 'request') {
        return reply.redirect(`${webOrigin}/repos?install=requested`);
      }
      return reply.redirect(`${webOrigin}${onboarding}`);
    },
  );

  // Onboarding, step 1: bring the installation's repos into the workspace, every
  // new one off (lib/installation-onboarding.ts), and say what to suggest — the
  // review mode (picked before installing, else by how many repos came in) and
  // which repos are new.
  typed.post(
    '/v1/onboarding/installations/:installationId/sync',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Bring an installation’s repos in (off) and suggest how to start',
        params: z.object({ installationId: z.coerce.number().int().positive() }),
        body: z.object({ state: z.string().max(500).optional() }),
        response: {
          200: onboardingSyncSchema,
          401: errorSchema,
          403: z.union([
            errorSchema.extend({ code: z.literal('installation_not_accessible') }),
            errorSchema,
          ]),
          502: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'owner');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories || !app.jobs || !app.githubApp) {
        return reply.code(503).send({ error: 'GitHub onboarding is not configured.' });
      }
      const { orgId } = auth;
      const { installationId } = request.params;
      const picked = request.session.user
        ? verifyInstallState(
            config.SESSION_SECRET,
            { orgId, userId: request.session.user.userId },
            request.body.state,
          )
        : null;
      let sync: Awaited<ReturnType<typeof syncInstallationRepos>>;
      try {
        sync = await syncInstallationRepos(
          { repositories: app.repositories, jobs: app.jobs, githubApp: app.githubApp },
          { orgId, installationId, githubLogin: request.session.user?.githubLogin },
        );
      } catch (err) {
        if (err instanceof InstallationNotAccessibleError) {
          request.log.warn({ installationId }, 'onboarding: no repo the user can write to');
          return reply
            .code(403)
            .send({ error: err.message, code: 'installation_not_accessible' as const });
        }
        // GitHub or the database failed mid-way. Repos brought in so far stay
        // (off); trying again picks up the rest.
        request.log.error({ err, installationId }, 'onboarding: sync failed');
        captureError(err, { tags: { route: 'onboarding-sync' } });
        return reply.code(502).send({
          error: 'Could not read the installation’s repositories from GitHub. Try again.',
        });
      }
      const [defaults, states] = await Promise.all([
        workspaceRepoDefaults(app.repositories, orgId),
        app.repositories.indexState.listByOrg(orgId),
      ]);
      const status = new Map(states.map((s) => [s.repoId, s.status]));
      return reply.code(200).send({
        installationId,
        repos: sync.repos.map((r) => ({
          id: r.id,
          fullName: r.fullName,
          enabled: r.enabled,
          isNew: sync.newIds.has(r.id),
          reviewTriggerMode: r.reviewTriggerMode,
          indexStatus: status.get(r.id) ?? null,
        })),
        inaccessible: sync.inaccessible,
        claimedElsewhere: sync.claimedElsewhere,
        newRepoEnabled: defaults.newRepoEnabled,
        suggestion: {
          reviewTriggerMode: suggestOnboardingMode({
            picked,
            newRepos: sync.newIds.size,
            defaultMode: defaults.reviewTriggerMode,
          }),
        },
      });
    },
  );

  // Onboarding, step 2: give the picked repos the picked review mode, turn them
  // on and index them (lib/repo-activation.ts: spaced background indexes).
  // Optionally keeps the choices as the workspace's defaults for repos added
  // later.
  typed.post(
    '/v1/onboarding/start',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Turn on the repos picked in onboarding, with the picked review mode',
        body: onboardingStartBodySchema,
        response: {
          200: z.object({ results: z.array(activationResultSchema) }),
          401: errorSchema,
          403: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'owner');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories || !app.jobs) {
        return reply.code(503).send({ error: 'Database is not configured.' });
      }
      const { orgId } = auth;
      const { installationId, repoIds, reviewTriggerMode, saveAsDefaults, newRepoEnabled } =
        request.body;
      // Only this installation's repos in this workspace; other ids are ignored.
      const wanted = new Set(repoIds);
      const installed = (await app.repositories.repos.listByOrg(orgId)).filter(
        (r) => r.installationId === installationId,
      );
      const picked = installed.filter((r) => wanted.has(r.id)).sort(byFullName);
      // Every repo onboarding showed is decided now — picked or left off — so
      // coming back (GitHub's "configure" redirect) never undoes it.
      await app.repositories.repos.markDecided(
        orgId,
        installed.map((r) => r.id),
      );
      if (picked.length > 0) {
        await app.repositories.repos.bulkUpdateSettings(
          orgId,
          picked.map((r) => r.id),
          { reviewTriggerMode },
        );
      }
      if (app.repositories.repoDefaults && (saveAsDefaults || newRepoEnabled !== undefined)) {
        const { defaults } = await app.repositories.repoDefaults.get(orgId);
        await app.repositories.repoDefaults.put(orgId, {
          ...defaults,
          ...(saveAsDefaults ? { reviewTriggerMode } : {}),
          ...(newRepoEnabled === undefined ? {} : { newRepoEnabled }),
        });
      }
      // Picked here means indexed now, whatever the review mode (which only says
      // when Tently reviews): background indexes spaced out.
      const results = await turnReposOn(
        { repositories: app.repositories, jobs: app.jobs },
        orgId,
        picked.filter((r) => !r.enabled).map((r) => ({ ...r, reviewTriggerMode })),
        { index: true },
      );
      request.log.info(
        { orgId, installationId, picked: picked.length, reviewTriggerMode },
        'onboarding: started',
      );
      return reply.code(200).send({ results });
    },
  );

  // Add a repo: register it with its installationId, off and not indexed —
  // indexing it is its own step (`POST /v1/repos/:id/reindex` with `enable`). Idempotent: a re-POST brings
  // the repo's name, branch and installation up to date and changes nothing else.
  typed.post(
    '/v1/repos',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Add a GitHub repo to the workspace (off, not indexed)',
        body: createRepoBodySchema,
        response: {
          201: registeredRepoSchema,
          401: errorSchema,
          403: errorSchema,
          409: errorSchema,
          502: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      // Connecting a repo is workspace management → owner.
      const auth = await authorize(app, request, 'owner');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      if (!app.jobs) return reply.code(503).send({ error: 'Job queue is not configured.' });
      const { orgId } = auth;
      const { githubRepoId, installationId, prMiningLimit } = request.body;
      let { fullName, defaultBranch } = request.body;

      // The body comes from the browser: check that the repo really is under
      // that installation and that the caller can write to it on GitHub, and take
      // its name and branch from GitHub. Otherwise a workspace owner could
      // register (and have us index) any repo the App can see. Skipped when no
      // App is configured (local dev), where nothing can be indexed anyway.
      if (app.githubApp) {
        const repo = await app.githubApp.getInstallationRepo(installationId, fullName);
        let writable: Set<number>;
        try {
          writable =
            repo && repo.githubRepoId === githubRepoId
              ? await writableRepoIds(
                  app.githubApp,
                  installationId,
                  [repo],
                  request.session.user?.githubLogin,
                )
              : new Set();
        } catch (err) {
          request.log.warn({ err, installationId }, 'add repo: GitHub permission check failed');
          return reply
            .code(502)
            .send({ error: 'Could not check your access on GitHub. Try again in a moment.' });
        }
        const reachable = repo && writable.has(githubRepoId) ? repo : undefined;
        if (!reachable) {
          return reply.code(403).send({
            error:
              "Tently can't connect this repository: the Tently app isn't installed on it, or you don't have write access to it on GitHub.",
          });
        }
        fullName = reachable.fullName;
        defaultBranch = reachable.defaultBranch;
      }

      // A GitHub repo belongs to exactly one workspace. Block a claim on a repo
      // another org already connected (the DB's global unique is the backstop).
      const owner = await app.repositories.repos.findByGithubRepoId(githubRepoId);
      if (owner && owner.orgId !== orgId) {
        return reply
          .code(409)
          .send({ error: 'This repository is already connected to another Tently workspace.' });
      }

      // A new repo takes the workspace's defaults, off (an existing one keeps its
      // own settings and on/off).
      const defaults = owner ? null : await workspaceRepoDefaults(app.repositories, orgId);
      const repo = await app.repositories.repos.upsertByGithubRepoId({
        orgId,
        githubRepoId,
        fullName,
        defaultBranch,
        installationId,
        ...(defaults ? newRepoSettings(defaults) : {}),
        ...(prMiningLimit === undefined ? {} : { prMiningLimit }),
        ...(owner ? {} : { enabled: false }),
      });
      await app.repositories.repos.markDecided(orgId, [repo.id]);
      await recordAudit(app, request, auth, {
        action: 'repo.added',
        subjectType: 'repo',
        subjectId: repo.id,
        subjectLabel: repo.fullName,
      });

      return reply.code(201).send({
        id: repo.id,
        githubRepoId: repo.githubRepoId,
        fullName: repo.fullName,
        defaultBranch: repo.defaultBranch,
        installationId: repo.installationId,
        prMiningLimit: repo.prMiningLimit,
      });
    },
  );

  // Re-run indexing for a repo (e.g. after a FAILED index). Resets the index
  // state to PENDING and re-enqueues the job.
  typed.post(
    '/v1/repos/:id/reindex',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Re-run indexing for a repo',
        params: idParamsSchema,
        body: reindexBodySchema,
        response: {
          202: z.object({ ok: z.boolean() }),
          401: errorSchema,
          403: errorSchema,
          404: errorSchema,
          409: z.union([repoOffErrorSchema, errorSchema]),
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'owner');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      if (!app.jobs) return reply.code(503).send({ error: 'Job queue is not configured.' });
      const { orgId } = auth;
      const repo = await app.repositories.repos.findById(orgId, request.params.id);
      if (!repo) return reply.code(404).send({ error: 'Repository not found.' });
      const enable = request.body.enable === true;
      if (!repo.enabled && !enable) {
        return reply.code(409).send({ error: REPO_OFF_MESSAGE, code: 'repo_off' as const });
      }
      // A repo never indexed (mention-only, not yet mentioned) has no state row
      // yet; both outcomes below update it.
      await app.repositories.indexState.ensure(orgId, repo.id);

      // Verify Tently still has GitHub access before enqueuing. A repo whose App
      // was uninstalled (or that never had an installation) can't be indexed, so
      // mark it DISCONNECTED — a lazy sync of GitHub-side removals — and tell the
      // user to reconnect instead of enqueuing a doomed job. When no GitHub App
      // is configured (local dev), skip the live check and keep the old guard.
      // (Inlined so TS narrows `installationId` to non-null for the enqueue below.)
      if (
        repo.installationId === null ||
        (app.githubApp != null && !(await app.githubApp.isInstallationAlive(repo.installationId)))
      ) {
        await app.repositories.indexState.update(orgId, repo.id, {
          status: 'DISCONNECTED',
          error: 'Tently no longer has access to this repository on GitHub.',
        });
        return reply.code(409).send({
          error:
            'Tently no longer has access to this repository on GitHub. Reconnect the Tently app to this repo, then retry.',
        });
      }
      // A first index of a repo that is off turns it on with it.
      if (enable && !repo.enabled) {
        await app.repositories.repos.setEnabled(orgId, [repo.id], true);
      }
      if (request.body.reviewTriggerMode !== undefined) {
        await app.repositories.repos.bulkUpdateSettings(orgId, [repo.id], {
          reviewTriggerMode: request.body.reviewTriggerMode,
        });
      }
      await app.repositories.repos.markDecided(orgId, [repo.id]);
      // Remember a new budget if the caller sent one; otherwise reuse the repo's.
      const prMiningLimit = request.body.prMiningLimit ?? repo.prMiningLimit;
      if (request.body.prMiningLimit !== undefined) {
        await app.repositories.repos.upsertByGithubRepoId({
          orgId,
          githubRepoId: repo.githubRepoId,
          fullName: repo.fullName,
          defaultBranch: repo.defaultBranch,
          installationId: repo.installationId,
          prMiningLimit,
        });
      }
      await app.repositories.indexState.update(orgId, repo.id, { status: 'PENDING', error: null });
      // Someone clicked for it: ahead of other workspaces' background indexes, and
      // it keeps that place across its own waits (a queued background index of
      // the repo is raised to it instead).
      const { data, options } = indexJobFor(repo, { onDemand: true, prMiningLimit });
      await app.jobs.enqueue(JOB_NAMES.indexRepo, data, options);
      await recordAudit(app, request, auth, {
        action: 'repo.indexed',
        subjectType: 'repo',
        subjectId: repo.id,
        subjectLabel: repo.fullName,
      });
      return reply.code(202).send({ ok: true });
    },
  );

  // Turn repos on or off — one, a selection, or all of them (owner). On: one
  // still waiting for its first index (`needsFirstIndex`) is reported
  // `not_indexed` — indexing is its own step. Off: its queued jobs are dropped
  // and its decisions stay.
  typed.patch(
    '/v1/repos/enabled',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Turn repositories on or off',
        body: setEnabledBodySchema,
        response: {
          200: z.object({ results: z.array(activationResultSchema) }),
          401: errorSchema,
          403: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'owner');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      if (!app.jobs) return reply.code(503).send({ error: 'Job queue is not configured.' });
      const { orgId } = auth;
      const { repoIds, enabled } = request.body;
      const all = await app.repositories.repos.listByOrg(orgId);
      const wanted = repoIds === 'all' ? null : new Set(repoIds);
      const targets = all
        .filter((r) => (wanted === null || wanted.has(r.id)) && r.enabled !== enabled)
        // A stable order: the dashboard's.
        .sort(byFullName);
      const deps = { repositories: app.repositories, jobs: app.jobs };
      // On is for repos past their first index. One still waiting for it is
      // indexed instead — its own step, which asks for its review mode — so the
      // switch never starts a first index.
      const states = enabled
        ? new Map((await app.repositories.indexState.listByOrg(orgId)).map((s) => [s.repoId, s]))
        : null;
      const unindexed = states ? targets.filter((r) => needsFirstIndex(r, states.get(r.id))) : [];
      const switchable = targets.filter((r) => !unindexed.includes(r));
      await app.repositories.repos.markDecided(
        orgId,
        switchable.map((r) => r.id),
      );
      const results = [
        ...(enabled
          ? await turnReposOn(deps, orgId, switchable)
          : await turnReposOff(deps, orgId, switchable)),
        ...unindexed.map((r) => ({
          id: r.id,
          enabled: r.enabled,
          indexing: false,
          skipped: 'not_indexed' as const,
        })),
      ];
      for (const r of switchable) {
        const result = results.find((x) => x.id === r.id);
        if (!result || result.skipped || result.enabled === r.enabled) continue;
        await recordAudit(app, request, auth, {
          action: result.enabled ? 'repo.enabled' : 'repo.disabled',
          subjectType: 'repo',
          subjectId: r.id,
          subjectLabel: r.fullName,
        });
      }
      return reply.code(200).send({ results });
    },
  );

  // Index many never-indexed repos at once — the Repositories page's bulk
  // "Index", one review mode and PR budget for all. Like onboarding's start
  // (`turnReposOn` with `index`): each is turned on with a background index
  // spaced `BACKGROUND_INDEX_SPACING_SECONDS` apart. Repos past their first
  // index (`needsFirstIndex`) are ignored: re-indexing and turning on are their
  // own actions.
  typed.post(
    '/v1/repos/index',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Index never-indexed repositories, with one review mode',
        body: indexReposBodySchema,
        response: {
          200: z.object({ results: z.array(activationResultSchema) }),
          401: errorSchema,
          403: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'owner');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      if (!app.jobs) return reply.code(503).send({ error: 'Job queue is not configured.' });
      const { orgId } = auth;
      const { repoIds, reviewTriggerMode, prMiningLimit } = request.body;
      const [all, states] = await Promise.all([
        app.repositories.repos.listByOrg(orgId),
        app.repositories.indexState.listByOrg(orgId),
      ]);
      const byId = new Map(all.map((r) => [r.id, r]));
      const stateOf = new Map(states.map((s) => [s.repoId, s]));
      // In the order given (the dashboard's), each once; other workspaces' ids
      // aren't in `byId`.
      const targets = [...new Set(repoIds)]
        .map((id) => byId.get(id))
        .filter((r): r is Repo => r !== undefined && needsFirstIndex(r, stateOf.get(r.id)));
      // The jobs carry the PR budget; the mode is read when a review comes.
      const results = await turnReposOn(
        { repositories: app.repositories, jobs: app.jobs },
        orgId,
        targets.map((r) => ({
          ...r,
          reviewTriggerMode,
          ...(prMiningLimit === undefined ? {} : { prMiningLimit }),
        })),
        { index: true },
      );
      // Only the repos that are now indexing take the chosen settings: one
      // skipped (not connected) keeps its own.
      const indexingIds = results.filter((r) => r.indexing).map((r) => r.id);
      if (indexingIds.length > 0) {
        await app.repositories.repos.bulkUpdateSettings(orgId, indexingIds, {
          reviewTriggerMode,
          ...(prMiningLimit === undefined ? {} : { prMiningLimit }),
        });
        await app.repositories.repos.markDecided(orgId, indexingIds);
      }
      request.log.info(
        { orgId, asked: repoIds.length, indexing: results.filter((r) => r.indexing).length },
        'repos: bulk index',
      );
      for (const r of targets) {
        if (!results.find((x) => x.id === r.id)?.indexing) continue;
        await recordAudit(app, request, auth, {
          action: 'repo.indexed',
          subjectType: 'repo',
          subjectId: r.id,
          subjectLabel: r.fullName,
        });
      }
      return reply.code(200).send({ results });
    },
  );

  // One review setting for many repos at once — "every repository mention-only"
  // in one click instead of a settings page per repo. Owner-gated like the
  // per-repo save, one org-scoped write, and like it no reindex: the settings
  // only affect future PR webhooks.
  typed.patch(
    '/v1/repos/settings',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Set review settings on every repo (or the given repos) at once',
        body: z.object({ repoIds: repoSelectionSchema, settings: repoBulkSettingsSchema }),
        response: {
          200: z.object({ updated: z.number().int().nonnegative() }),
          401: errorSchema,
          403: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'owner');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      const updated = await app.repositories.repos.bulkUpdateSettings(
        auth.orgId,
        request.body.repoIds,
        request.body.settings,
      );
      if (updated > 0) {
        await recordAudit(app, request, auth, {
          action: 'repo.settings_changed',
          subjectType: 'repo',
          subjectLabel: `${updated} ${updated === 1 ? 'repository' : 'repositories'}`,
          data: { settings: Object.keys(request.body.settings) },
        });
      }
      return reply.code(200).send({ updated });
    },
  );

  // Update a repo's PR review branch targeting (org-scoped). Owner-gated like the
  // other repo-management writes. Persists through the same idempotent upsert used
  // by onboarding/reindex — no reindex is triggered (branch targeting only affects
  // future PR webhooks, not the mined index). Patterns are cleared unless the mode
  // is `custom`, so a mode switch can't leave stale globs behind.
  typed.patch(
    '/v1/repos/:id/settings',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Update a repo’s PR review targeting (branches + trigger events)',
        params: idParamsSchema,
        // Branch targeting (mode + patterns) plus an optional trigger mode. The
        // trigger mode is optional so a branch-only save leaves it untouched, and
        // vice-versa; the UI may send either or both.
        body: repoReviewSettingsSchema,
        response: {
          200: z.object({
            id: z.string().uuid(),
            reviewBranchMode: reviewBranchModeSchema,
            reviewBranchPatterns: z.array(z.string()),
            reviewTriggerMode: reviewTriggerModeSchema,
            reviewCheckMode: reviewCheckModeSchema,
            reviewDependencyPrs: z.boolean(),
          }),
          401: errorSchema,
          403: errorSchema,
          404: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'owner');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      const { orgId } = auth;

      const repo = await app.repositories.repos.findById(orgId, request.params.id);
      if (!repo) return reply.code(404).send({ error: 'Repository not found.' });

      const { mode, patterns, reviewTriggerMode, reviewCheckMode, reviewDependencyPrs } =
        request.body;
      const updated = await app.repositories.repos.upsertByGithubRepoId({
        orgId,
        githubRepoId: repo.githubRepoId,
        fullName: repo.fullName,
        defaultBranch: repo.defaultBranch,
        installationId: repo.installationId,
        reviewBranchMode: mode,
        // Patterns are cleared unless the mode is `custom`, so a mode switch can't
        // leave stale globs behind.
        reviewBranchPatterns: mode === 'custom' ? patterns : [],
        // Only touch each mode when the caller sent it (a save touching one area
        // leaves the others as stored).
        ...(reviewTriggerMode === undefined ? {} : { reviewTriggerMode }),
        ...(reviewCheckMode === undefined ? {} : { reviewCheckMode }),
        ...(reviewDependencyPrs === undefined ? {} : { reviewDependencyPrs }),
      });
      await recordAudit(app, request, auth, {
        action: 'repo.settings_changed',
        subjectType: 'repo',
        subjectId: repo.id,
        subjectLabel: repo.fullName,
        data: {
          settings: Object.keys(request.body).filter(
            (k) => (request.body as Record<string, unknown>)[k] !== undefined,
          ),
        },
      });
      return reply.code(200).send({
        id: updated.id,
        reviewBranchMode: updated.reviewBranchMode,
        reviewBranchPatterns: updated.reviewBranchPatterns,
        reviewTriggerMode: updated.reviewTriggerMode,
        reviewCheckMode: updated.reviewCheckMode,
        reviewDependencyPrs: updated.reviewDependencyPrs,
      });
    },
  );

  // The repo's branch names on GitHub — powers the "Specific branches" picker in
  // the settings UI. Best-effort: no App configured, no installation, or a GitHub
  // error all degrade to an empty list (the UI falls back to free-text entry)
  // rather than failing the settings page. Viewer floor like the other repo reads.
  typed.get(
    '/v1/repos/:id/branches',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'List a repo’s branch names (for the review-branch picker)',
        params: idParamsSchema,
        response: {
          200: z.object({ branches: z.array(z.string()) }),
          401: errorSchema,
          404: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'viewer');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      const { orgId } = auth;

      const repo = await app.repositories.repos.findById(orgId, request.params.id);
      if (!repo) return reply.code(404).send({ error: 'Repository not found.' });
      if (!app.githubApp || repo.installationId === null) {
        return reply.code(200).send({ branches: [] });
      }
      try {
        const branches = await app.githubApp.listBranches(repo.installationId, repo.fullName);
        return reply.code(200).send({ branches });
      } catch (err) {
        request.log.warn({ err, repoId: repo.id }, 'could not list repo branches');
        return reply.code(200).send({ branches: [] });
      }
    },
  );

  // Resolve a commit (by sha) to its subject + GitHub URL — lets the dashboard
  // show the last indexed commit as a readable link instead of a bare sha.
  // Best-effort like the branches route: `{ commit: null }` when the App can't
  // reach it, so the UI falls back to linking the sha itself.
  typed.get(
    '/v1/repos/:id/commit/:sha',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Resolve a commit sha to its subject + GitHub URL',
        params: z.object({ id: z.string().uuid(), sha: z.string().min(1).max(64) }),
        response: {
          200: z.object({
            commit: z
              .object({ sha: z.string(), message: z.string(), htmlUrl: z.string() })
              .nullable(),
          }),
          401: errorSchema,
          404: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'viewer');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      const { orgId } = auth;

      const repo = await app.repositories.repos.findById(orgId, request.params.id);
      if (!repo) return reply.code(404).send({ error: 'Repository not found.' });
      if (!app.githubApp || repo.installationId === null) {
        return reply.code(200).send({ commit: null });
      }
      try {
        const commit = await app.githubApp.getCommit(
          repo.installationId,
          repo.fullName,
          request.params.sha,
        );
        return reply.code(200).send({ commit });
      } catch (err) {
        request.log.warn({ err, repoId: repo.id }, 'could not resolve commit');
        return reply.code(200).send({ commit: null });
      }
    },
  );

  // Disconnect a repo from the org (org-scoped). A repo in another org reads as
  // 404. Purges any pending index/review/extract jobs for the repo first, then
  // deletes the repo row — the FK cascade wipes its decisions, findings, and
  // index state. A job already mid-run (or enqueued in the race window) is
  // handled worker-side: handlers gate on repo existence and complete cleanly.
  typed.delete(
    '/v1/repos/:id',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Disconnect a repo from the org (purges pending jobs + cascades its data)',
        params: idParamsSchema,
        response: {
          204: z.null(),
          401: errorSchema,
          403: errorSchema,
          404: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'owner');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      const { orgId } = auth;

      const existing = await app.repositories.repos.findById(orgId, request.params.id);
      if (!existing) return reply.code(404).send({ error: 'Repo not found.' });

      // Cancel pending jobs before removing the row so nothing runs against a
      // deleted repo. Best-effort when no queue is wired (jobs === null).
      if (app.jobs) await app.jobs.purgeForRepo(existing.id);
      await app.repositories.repos.remove(orgId, existing.id);
      await recordAudit(app, request, auth, {
        action: 'repo.deleted',
        subjectType: 'repo',
        subjectId: existing.id,
        subjectLabel: existing.fullName,
      });
      return reply.code(204).send();
    },
  );

  // ----- Decisions --------------------------------------------------------

  typed.get(
    '/v1/decisions',
    {
      schema: {
        tags: ['dashboard'],
        summary:
          'List decisions for curation (org-wide, optionally repo/status/enforcement/text filtered)',
        querystring: decisionsListQuerySchema,
        response: { 200: decisionsListResponseSchema, 401: errorSchema, 503: errorSchema },
      },
    },
    async (request, reply) => {
      // Reads require membership too (viewer floor) — re-derived per request, so a
      // removed member loses access immediately, not at session expiry.
      const auth = await authorize(app, request, 'viewer');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      const user = auth;

      const { repoId, status, enforcement, q, limit, cursor } = request.query;
      const result = await app.repositories.decisions.list({
        orgId: user.orgId,
        repoId,
        statuses: status,
        enforcements: enforcement,
        query: q,
        limit,
        cursor,
      });
      return reply.code(200).send({ decisions: result.items, nextCursor: result.nextCursor });
    },
  );

  typed.get(
    '/v1/decisions/counts',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Count decisions per status under the given repo/enforcement/text filters',
        querystring: decisionsCountQuerySchema,
        response: { 200: decisionsCountResponseSchema, 401: errorSchema, 503: errorSchema },
      },
    },
    async (request, reply) => {
      // Reads require membership too (viewer floor) — re-derived per request, so a
      // removed member loses access immediately, not at session expiry.
      const auth = await authorize(app, request, 'viewer');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      const user = auth;

      const { repoId, enforcement, q } = request.query;
      const counts = await app.repositories.decisions.countByStatus({
        orgId: user.orgId,
        repoId,
        enforcements: enforcement,
        query: q,
      });
      return reply.code(200).send({ counts });
    },
  );

  typed.get(
    '/v1/decisions/:id',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Get one decision',
        params: idParamsSchema,
        response: { 200: decisionSchema, 401: errorSchema, 404: errorSchema, 503: errorSchema },
      },
    },
    async (request, reply) => {
      // Reads require membership too (viewer floor) — re-derived per request, so a
      // removed member loses access immediately, not at session expiry.
      const auth = await authorize(app, request, 'viewer');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      const user = auth;

      const decision = await app.repositories.decisions.findById(user.orgId, request.params.id);
      if (!decision) return reply.code(404).send({ error: 'Decision not found.' });
      return reply.code(200).send(decision);
    },
  );

  typed.get(
    '/v1/decisions/:id/impact',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Decision impact: how many findings cite it, and when last cited',
        params: idParamsSchema,
        response: { 200: decisionImpactResponseSchema, 401: errorSchema, 503: errorSchema },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'viewer');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });

      const impact = await app.repositories.findings.decisionImpact(auth.orgId, request.params.id);
      return reply.code(200).send({
        findings: impact.findings,
        lastCitedAt: impact.lastCitedAt ? impact.lastCitedAt.toISOString() : null,
      });
    },
  );

  // Curate many decisions in one call ("Approve all", a selection's bulk
  // actions): one request instead of one per row, so a big queue can't spend
  // the workspace's request budget. Each decision follows the single PATCH's
  // rules and records its own history; one that can't take the verb (gone, or
  // a restore from the wrong status) is reported, not fatal.
  typed.patch(
    '/v1/decisions',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Curate many decisions at once (approve, reject, archive, restore)',
        body: z.object({
          ids: z.array(z.string().uuid()).min(1).max(DECISIONS_BULK_MAX),
          status: decisionActionSchema,
        }),
        response: {
          200: z.object({
            results: z.array(
              z.object({ id: z.string(), ok: z.boolean(), error: z.string().optional() }),
            ),
          }),
          401: errorSchema,
          403: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      // Curating requires at least member (viewers are read-only).
      const auth = await authorize(app, request, 'member');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      const { orgId } = auth;
      const { status } = request.body;
      const results: Array<{ id: string; ok: boolean; error?: string }> = [];
      for (const id of new Set(request.body.ids)) {
        const existing = await app.repositories!.decisions.findById(orgId, id);
        if (!existing) {
          results.push({ id, ok: false, error: 'Decision not found.' });
          continue;
        }
        const change = curationStatusPatch(existing, status);
        if ('error' in change) {
          results.push({ id, ok: false, error: change.error });
          continue;
        }
        // As it was, before the write (a store may hand back the same object).
        const before = { status: existing.status, tier: existing.tier };
        const updated = await app.repositories!.decisions.update(orgId, id, change.patch);
        if (updated.status !== before.status) {
          await recordAudit(app, request, auth, {
            subjectType: 'decision',
            subjectId: id,
            action: AUDIT_BY_ACTION[status],
            subjectLabel: updated.title,
            data: {
              from: before.status,
              to: updated.status,
              ...(updated.tier !== before.tier
                ? { tier: { from: before.tier, to: updated.tier } }
                : {}),
            },
          });
        }
        results.push({ id, ok: true });
      }
      return reply.code(200).send({ results });
    },
  );

  typed.patch(
    '/v1/decisions/:id',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Curate a decision: change status and/or edit fields',
        params: idParamsSchema,
        body: decisionPatchBodySchema,
        response: {
          200: decisionSchema,
          401: errorSchema,
          403: errorSchema,
          404: errorSchema,
          409: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      // Curating a decision requires at least member (viewers are read-only).
      const auth = await authorize(app, request, 'member');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      const { orgId } = auth;
      const { id } = request.params;

      // Org-scoped existence check first, so another org's decision is a 404
      // (rather than update() throwing a 500).
      const existing = await app.repositories!.decisions.findById(orgId, id);
      if (!existing) return reply.code(404).send({ error: 'Decision not found.' });

      const body = request.body;
      const patch: UpdateDecisionInput = {};
      if (body.status) {
        const change = curationStatusPatch(existing, body.status);
        if ('error' in change) return reply.code(409).send({ error: change.error });
        Object.assign(patch, change.patch);
      }
      if (body.title !== undefined) patch.title = body.title;
      if (body.rationale !== undefined) patch.rationale = body.rationale;
      if (body.scope !== undefined) patch.scope = body.scope;
      if (body.enforcement !== undefined) patch.enforcement = body.enforcement;
      if (body.exemplars !== undefined) patch.exemplars = body.exemplars;

      // History is worked out against the row as it was, before the write: one
      // event per thing that happened — an edit and a status change can ride the
      // same PATCH. Unchanged values record nothing.
      const edit = decisionEditAuditData(existing, patch);
      const before = { status: existing.status, tier: existing.tier };

      const updated = await app.repositories!.decisions.update(orgId, id, patch);

      const subject = { subjectType: 'decision' as const, subjectId: id };
      if (edit) {
        await recordAudit(app, request, auth, {
          ...subject,
          action: 'decision.edited',
          subjectLabel: updated.title,
          data: edit,
        });
      }
      if (body.status && updated.status !== before.status) {
        await recordAudit(app, request, auth, {
          ...subject,
          action: AUDIT_BY_ACTION[body.status],
          subjectLabel: updated.title,
          data: {
            from: before.status,
            to: updated.status,
            ...(updated.tier !== before.tier
              ? { tier: { from: before.tier, to: updated.tier } }
              : {}),
          },
        });
      }
      return reply.code(200).send(updated);
    },
  );

  // Hard-delete a decision (org-scoped). Archiving is the normal retire path;
  // this is the escape hatch for rows that should never have existed. Citing
  // findings lose their citation (FK is ON DELETE SET NULL).
  typed.delete(
    '/v1/decisions/:id',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Permanently delete a decision (owner-only; prefer archiving)',
        params: idParamsSchema,
        response: {
          204: z.null(),
          401: errorSchema,
          403: errorSchema,
          404: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      // Unrecoverable, so it sits above curation: owners only.
      const auth = await authorize(app, request, 'owner');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      const { orgId } = auth;

      // Another org's decision is a 404, not a silent 204.
      const existing = await app.repositories.decisions.findById(orgId, request.params.id);
      if (!existing) return reply.code(404).send({ error: 'Decision not found.' });

      await app.repositories.decisions.remove(orgId, existing.id);
      // The row is gone, so the label keeps the event readable in the log.
      await recordAudit(app, request, auth, {
        action: 'decision.deleted',
        subjectType: 'decision',
        subjectId: existing.id,
        subjectLabel: existing.title,
        data: { status: existing.status, enforcement: existing.enforcement },
      });
      return reply.code(204).send();
    },
  );

  typed.post(
    '/v1/decisions',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Create a decision manually',
        body: createDecisionBodySchema,
        response: {
          201: decisionSchema,
          400: errorSchema,
          401: errorSchema,
          403: errorSchema,
          404: errorSchema,
          409: duplicateConflictSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      // Authoring a decision requires at least member (viewers are read-only).
      const auth = await authorize(app, request, 'member');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      const { orgId } = auth;

      const { repoId, ...input } = request.body;
      // Org-scoped ownership check: another org's repo (or a bad id) is a 404, so
      // orgId — always from the session — is the only tenant key that matters.
      const repo = await app.repositories.repos.findById(orgId, repoId);
      if (!repo) return reply.code(404).send({ error: 'Repository not found.' });

      const [embedding] = await embedDecisions(app, orgId, repoId, [input]);

      // The same guard `/batch` applies. The dashboard funnels its single creates
      // through `/batch`, but this route is public and documented — without the
      // check a direct API caller (or a double-submit) re-enters a rule the store
      // already states. A conflict names the existing row so the caller can edit
      // it instead of retrying.
      const scan = await findExistingDuplicates({
        decisions: app.repositories.decisions,
        embedder: app.embedder,
        orgId,
        repoId,
        candidates: [{ title: input.title, storeEmbedding: embedding ?? null }],
        operation: 'decision-dedupe',
      });
      const duplicateOf = scan.existing[0] ?? null;
      if (duplicateOf) {
        return reply.code(409).send({
          error: `This repo already has a decision that says the same thing: “${duplicateOf.title}”.`,
          duplicateOf,
        });
      }

      const decision = await app.repositories.decisions.create({
        orgId,
        repoId,
        input,
        embedding,
      });
      await recordAudit(app, request, auth, createdAuditEntry(decision, 'manual'));
      return reply.code(201).send(decision);
    },
  );

  typed.post(
    '/v1/decisions/batch',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Create several decisions at once (e.g. confirmed doc-import rows)',
        body: batchCreateDecisionsBodySchema,
        response: {
          // 201 when at least one row was created; 200 when every row was a
          // duplicate and the store is unchanged — "Created" would be a lie.
          200: batchCreateDecisionsResponseSchema,
          201: batchCreateDecisionsResponseSchema,
          400: errorSchema,
          401: errorSchema,
          403: errorSchema,
          404: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'member');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      const { orgId } = auth;
      const { repoId, decisions: inputs } = request.body;

      const repo = await app.repositories.repos.findById(orgId, repoId);
      if (!repo) return reply.code(404).send({ error: 'Repository not found.' });

      // One embed call for the whole batch, then one create per row (no bulk
      // insert — matches how the miner persists survivors one at a time).
      const embeddings = await embedDecisions(app, orgId, repoId, inputs);

      // Same dedupe the miner applies (`storeMinedDecisions`), so re-importing a
      // document — or saving a preview twice — can't duplicate the store. The UI
      // already flags duplicates before saving; this is the backstop that also
      // covers direct API callers and two saves racing.
      const scan = await findExistingDuplicates({
        decisions: app.repositories.decisions,
        embedder: app.embedder,
        orgId,
        repoId,
        candidates: inputs.map((input, i) => ({
          title: input.title,
          storeEmbedding: embeddings[i] ?? null,
        })),
        operation: 'decision-dedupe',
      });

      const created = [];
      const skipped: Array<{ index: number; title: string; duplicateOf: DuplicateRef | null }> = [];
      // Rows already created by this loop, compared by the same title-then-cosine
      // rule as the store — the lookup above ran before any of them existed, and a
      // paraphrase pair inside one request would otherwise both land.
      const kept: KeptCandidate[] = [];
      for (let i = 0; i < inputs.length; i++) {
        const input = inputs[i] as CreateDecisionInput;
        const titleEmbedding = scan.titleEmbeddings[i] ?? null;
        const twin = findTwinInRequest({ title: input.title, titleEmbedding }, kept);
        const duplicateOf = scan.existing[i] ?? twin?.ref ?? null;
        if (duplicateOf || twin) {
          skipped.push({ index: i, title: input.title, duplicateOf });
          continue;
        }
        const decision = await app.repositories.decisions.create({
          orgId,
          repoId,
          input,
          embedding: embeddings[i] ?? null,
        });
        created.push(decision);
        kept.push({
          title: input.title,
          titleEmbedding,
          ref: { id: decision.id, title: decision.title, similarity: 1 },
        });
      }
      // One history event per created row — each decision's history starts here.
      const source = request.body.source ?? 'manual';
      await Promise.all(
        created.map((d) => recordAudit(app, request, auth, createdAuditEntry(d, source))),
      );
      return reply.code(created.length > 0 ? 201 : 200).send({ decisions: created, skipped });
    },
  );

  typed.post(
    '/v1/decisions/import',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Extract candidate decisions from an uploaded document (preview, not saved)',
        consumes: ['multipart/form-data'],
        response: {
          200: importPreviewResponseSchema,
          400: errorSchema,
          401: errorSchema,
          403: errorSchema,
          404: errorSchema,
          413: errorSchema,
          415: errorSchema,
          422: errorSchema,
          502: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'member');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      const { orgId } = auth;

      if (!request.isMultipart()) {
        return reply.code(400).send({ error: 'Expected a multipart file upload.' });
      }

      const data = await request.file();
      if (!data) return reply.code(400).send({ error: 'No file uploaded.' });

      let buffer: Buffer;
      try {
        buffer = await data.toBuffer();
      } catch (err) {
        if ((err as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') {
          return reply.code(413).send({ error: 'File is too large.' });
        }
        throw err;
      }
      if (data.file.truncated) {
        return reply.code(413).send({ error: 'File is too large.' });
      }

      // `repoId` rides as a multipart field. Read it only after `toBuffer()` has
      // drained the file part, so every field is parsed regardless of whether the
      // client sent repoId before or after the file.
      const repoIdField = data.fields.repoId as { value?: unknown } | undefined;
      const parsedRepoId = z.string().uuid().safeParse(repoIdField?.value);
      if (!parsedRepoId.success) {
        return reply.code(400).send({ error: 'A valid repoId field is required.' });
      }
      const repoId = parsedRepoId.data;

      const repo = await app.repositories.repos.findById(orgId, repoId);
      if (!repo) return reply.code(404).send({ error: 'Repository not found.' });

      let text: string;
      try {
        text = await extractDocText(buffer, data.filename);
      } catch (err) {
        if (err instanceof UnsupportedDocTypeError) {
          return reply.code(415).send({ error: err.detail });
        }
        if (err instanceof DocParseError) {
          // Log the raw cause (pdfjs/mammoth internals) here; the client gets
          // only the generic `detail`.
          request.log.warn({ err }, 'doc-import parse failed');
          return reply.code(422).send({ error: err.detail });
        }
        throw err;
      }
      if (text.length === 0) return reply.code(200).send({ decisions: [] });

      // The upload is untrusted; `extractDecisions` size-caps and fences it as
      // data before the model sees it. Nothing here is persisted — the buffer and
      // text are GC'd when the handler returns (CLAUDE.md §6).
      // The base prompt is the one file the worker and bench also use; the import
      // addendum (sourceQuote + service assignment) is the only import-specific
      // part, and the manifest is appended as data the model chooses a key from.
      const [miningPrompt, importAddendum] = await Promise.all([
        loadMiningPrompt('mine-markdown.md'),
        loadMiningPrompt('import-doc-addendum.md'),
      ]);
      let extractionError: unknown = null;
      const mined = await extractDecisions({
        getModel: app.getModel,
        systemPrompt: `${miningPrompt}\n\n${importAddendum}${renderServiceManifest(repo.services)}`,
        // `extractDecisions` size-caps the source itself (MINE_MAX_SOURCE_CHARS),
        // so pass the raw text — no route-side truncation needed.
        source: text,
        // ref is the filename; no separate label (a duplicate of it in the UI).
        provenance: { kind: 'DOC', ref: data.filename },
        // A user-uploaded doc is a deliberate, human-supplied source.
        authority: 'CANONICAL',
        attribution: { orgId, repoId, operation: 'import-extract' },
        onError: (err) => {
          extractionError = err;
          request.log.warn({ err }, 'doc-import extraction failed');
        },
      });
      // One call: a failure means no candidates, which must not read as "this
      // document has no decisions". Say what went wrong instead.
      if (mined.length === 0 && extractionError !== null) {
        const { kind } = classifyFailure(extractionError);
        // A workspace's own key is theirs to fix; the rest is ours.
        if (kind !== 'llm_org_key')
          captureError(extractionError, { tags: { route: 'doc-import' } });
        const { status, message } = IMPORT_FAILURES[kind];
        return reply.code(status).send({ error: message });
      }

      // A doc rarely names paths, so without this every candidate would import as
      // repo-wide. The model instead picks a service key from the manifest and we
      // resolve it to that service's real globs — paths that provably exist. Paths
      // the document *did* name are narrower, so they win; an unknown key is
      // ignored rather than trusted.
      const globsByService = new Map(repo.services.map((s) => [s.key, s.globs]));
      const scopeFor = (d: { includePaths: string[]; serviceKey: string }): string[] =>
        d.includePaths.length > 0 ? d.includePaths : (globsByService.get(d.serviceKey) ?? []);

      // Collapse the model's own verbatim repeats first — free, and it shrinks the
      // work below. `IMPORT_MAX_CANDIDATES` then bounds everything downstream: one
      // save can carry at most `batchCreateDecisionsBodySchema`'s 50 rows anyway,
      // so previewing more would promise what the save endpoint can't take.
      const candidates = dedupeByTitle(mined).slice(0, IMPORT_MAX_CANDIDATES);

      // Flag anything the store already says, so the reviewer decides *before*
      // saving instead of discovering the duplicate afterwards. Uses the same
      // title+rationale text `embedDecisions` produces, so the vectors line up
      // with what is indexed.
      const candidateEmbeddings = await embedDecisions(
        app,
        orgId,
        repoId,
        candidates.map((d) => ({ title: d.title, rationale: d.rationale }) as CreateDecisionInput),
      );
      const scan = await findExistingDuplicates({
        decisions: app.repositories.decisions,
        embedder: app.embedder,
        orgId,
        repoId,
        candidates: candidates.map((d, i) => ({
          title: d.title,
          storeEmbedding: candidateEmbeddings[i] ?? null,
        })),
        operation: 'import-dedupe',
      });

      // A document routinely states one rule twice in different words, which the
      // exact-title pass above can't see. Collapse those too, now that the titles
      // are embedded — the reviewer should get one row per rule, not per sentence.
      const kept: KeptCandidate[] = [];
      const previews: Array<{
        mined: (typeof candidates)[number];
        duplicateOf: DuplicateRef | null;
      }> = [];
      candidates.forEach((d, i) => {
        const titleEmbedding = scan.titleEmbeddings[i] ?? null;
        if (findTwinInRequest({ title: d.title, titleEmbedding }, kept)) return;
        kept.push({ title: d.title, titleEmbedding });
        previews.push({ mined: d, duplicateOf: scan.existing[i] ?? null });
      });

      const decisions = previews.map(({ mined: d, duplicateOf }) => ({
        duplicateOf,
        decision: createDecisionSchema.parse({
          title: d.title,
          rationale: d.rationale,
          // Dashboard-added (imported from a doc the user chose), not repo-mined.
          tier: 'MANUAL',
          enforcement: d.enforcement,
          scope: { includePaths: scopeFor(d), excludePaths: [], modules: [] },
          exemplars: [],
          provenance: [d.provenance],
          signals: { confidence: d.confidence },
        }),
        sourceQuote: d.sourceQuote,
      }));
      return reply.code(200).send({ decisions });
    },
  );

  // ----- Findings ---------------------------------------------------------

  typed.get(
    '/v1/findings',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'List findings (org-wide, optionally repo/state/category/text filtered)',
        querystring: findingsListQuerySchema,
        response: { 200: findingsListResponseSchema, 401: errorSchema, 503: errorSchema },
      },
    },
    async (request, reply) => {
      // Reads require membership too (viewer floor) — re-derived per request, so a
      // removed member loses access immediately, not at session expiry.
      const auth = await authorize(app, request, 'viewer');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      const user = auth;

      const { repoId, state, category, severity, decision, q, limit, cursor } = request.query;
      const result = await app.repositories.findings.list({
        orgId: user.orgId,
        repoId,
        states: state,
        categories: category,
        severities: severity,
        decisionId: decision,
        query: q,
        limit,
        cursor,
      });
      return reply.code(200).send({ findings: result.items, nextCursor: result.nextCursor });
    },
  );

  typed.get(
    '/v1/findings/counts',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Count findings per state under the given repo/category/text filters',
        querystring: findingsCountQuerySchema,
        response: { 200: findingsCountResponseSchema, 401: errorSchema, 503: errorSchema },
      },
    },
    async (request, reply) => {
      // Reads require membership too (viewer floor) — re-derived per request, so a
      // removed member loses access immediately, not at session expiry.
      const auth = await authorize(app, request, 'viewer');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      const user = auth;

      const { repoId, category, severity, decision, q } = request.query;
      const counts = await app.repositories.findings.countByState({
        orgId: user.orgId,
        repoId,
        categories: category,
        severities: severity,
        decisionId: decision,
        query: q,
      });
      return reply.code(200).send({ counts });
    },
  );

  // What became of the findings raised — the Overview's accept rate and its
  // "last 7 days" strip. Over every matching finding, not a loaded page.
  typed.get(
    '/v1/findings/outcomes',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Findings raised, resolved and voted 👍/👎 (optionally per repo, last N days)',
        querystring: findingOutcomesQuerySchema,
        response: { 200: findingOutcomesSchema, 401: errorSchema, 503: errorSchema },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'viewer');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });

      const { repoId, days } = request.query;
      const outcomes = await app.repositories.findings.outcomes({
        orgId: auth.orgId,
        repoId,
        ...(days ? { since: new Date(Date.now() - days * 86_400_000) } : {}),
      });
      return reply.code(200).send(outcomes);
    },
  );

  typed.get(
    '/v1/findings/:id',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Get one finding',
        params: idParamsSchema,
        response: {
          200: storedFindingSchema,
          401: errorSchema,
          404: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      // Reads require membership too (viewer floor) — re-derived per request, so a
      // removed member loses access immediately, not at session expiry.
      const auth = await authorize(app, request, 'viewer');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      const user = auth;

      const finding = await app.repositories.findings.findById(user.orgId, request.params.id);
      if (!finding) return reply.code(404).send({ error: 'Finding not found.' });
      return reply.code(200).send(finding);
    },
  );

  typed.post(
    '/v1/findings/:id/feedback',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Record reviewer feedback on a finding',
        params: idParamsSchema,
        body: findingFeedbackBodySchema,
        response: {
          200: storedFindingSchema,
          401: errorSchema,
          403: errorSchema,
          404: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'member');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      const { orgId } = auth;
      const { id } = request.params;

      const existing = await app.repositories!.findings.findById(orgId, id);
      if (!existing) return reply.code(404).send({ error: 'Finding not found.' });

      // null / CLEAR take a 👍/👎 back: appended as CLEARED, like any reaction.
      const { signal } = request.body;
      const updated = await app.repositories!.findings.recordFeedback(
        orgId,
        id,
        signal === null || signal === 'CLEAR' ? 'CLEARED' : signal,
        auth.githubLogin,
      );
      return reply.code(200).send(updated);
    },
  );

  // Resolve, dismiss or reopen many findings at once (the Findings list's
  // selection). One org-scoped write; ids of another workspace change nothing.
  typed.patch(
    '/v1/findings',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Move many findings to one lifecycle state',
        body: findingsStateBodySchema,
        response: {
          200: z.object({ updated: z.number().int().nonnegative() }),
          401: errorSchema,
          403: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'member');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      const updated = await app.repositories.findings.setStateMany(
        auth.orgId,
        [...new Set(request.body.ids)],
        request.body.state,
      );
      return reply.code(200).send({ updated });
    },
  );

  typed.patch(
    '/v1/findings/:id',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Move a finding through its lifecycle (set state)',
        params: idParamsSchema,
        body: findingStateBodySchema,
        response: {
          200: storedFindingSchema,
          401: errorSchema,
          403: errorSchema,
          404: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'member');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      const { orgId } = auth;
      const { id } = request.params;

      const existing = await app.repositories!.findings.findById(orgId, id);
      if (!existing) return reply.code(404).send({ error: 'Finding not found.' });

      await app.repositories!.findings.setState(orgId, id, request.body.state);
      const updated = await app.repositories!.findings.findById(orgId, id);
      // Just fetched above under the same scope; guaranteed present.
      return reply.code(200).send(updated!);
    },
  );

  // ----- Pull requests ----------------------------------------------------

  typed.get(
    '/v1/prs',
    {
      schema: {
        tags: ['dashboard'],
        summary:
          'List reviewed pull requests (last review + findings, derived status), org-wide or repo-scoped',
        querystring: prsListQuerySchema,
        response: {
          200: prsListResponseSchema,
          401: errorSchema,
          403: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'viewer');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      const user = auth;

      const { repoId, attention, category, q, limit, cursor } = request.query;
      const result = await app.repositories.findings.listPrs({
        orgId: user.orgId,
        repoId,
        attention,
        categories: category,
        query: q,
        limit,
        cursor,
      });
      return reply.code(200).send({ prs: result.items, nextCursor: result.nextCursor });
    },
  );

  typed.get(
    '/v1/prs/counts',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Count pull requests by derived status under the given repo/category/text filters',
        querystring: prsCountQuerySchema,
        response: {
          200: prsCountResponseSchema,
          401: errorSchema,
          403: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'viewer');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      const user = auth;

      const { repoId, category, q } = request.query;
      const counts = await app.repositories.findings.countPrsByAttention({
        orgId: user.orgId,
        repoId,
        categories: category,
        query: q,
      });
      return reply.code(200).send({ counts });
    },
  );

  typed.get(
    '/v1/prs/:repoId/:prNumber',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Get one reviewed PR: its derived summary, last review and every finding on it',
        params: prParamsSchema,
        response: {
          200: prDetailResponseSchema,
          401: errorSchema,
          403: errorSchema,
          404: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'viewer');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      const user = auth;

      const { repoId, prNumber } = request.params;
      const detail = await app.repositories.findings.getPr(user.orgId, repoId, prNumber);
      if (!detail) return reply.code(404).send({ error: 'Pull request not found.' });
      return reply.code(200).send(detail);
    },
  );

  // The PR's changed files + hunks, fetched live from GitHub with the repo's
  // installation token. Ephemeral by design (CLAUDE.md §6): we proxy the
  // diff at view time and never persist source — no table, no server-side cache.
  typed.get(
    '/v1/prs/:repoId/:prNumber/diff',
    {
      schema: {
        tags: ['dashboard'],
        summary: 'Fetch a PR’s changed files + hunks live from GitHub (not persisted)',
        params: prParamsSchema,
        response: {
          200: prDiffResponseSchema,
          401: errorSchema,
          403: errorSchema,
          404: errorSchema,
          502: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const auth = await authorize(app, request, 'viewer');
      if (!auth.ok) return reply.code(auth.code).send({ error: auth.error });
      if (!app.repositories) return reply.code(503).send({ error: 'Database is not configured.' });
      const user = auth;
      if (!app.githubApp) return reply.code(503).send({ error: 'GitHub App is not configured.' });

      const { repoId, prNumber } = request.params;
      // Org-scoped repo lookup — another org's repo reads as 404, and this is
      // where the installation token + full name come from.
      const repo = await app.repositories.repos.findById(user.orgId, repoId);
      if (!repo) return reply.code(404).send({ error: 'Repository not found.' });
      if (repo.installationId === null) {
        return reply.code(503).send({ error: 'Repository has no GitHub installation.' });
      }

      try {
        const octokit = (await app.githubApp.getInstallationOctokit(
          repo.installationId,
        )) as unknown as OctokitLike;
        // Page through the PR's files up to a hard cap instead of guessing
        // truncation from a single 100-file page (which mislabels an exactly-100
        // PR as truncated and hides everything past 100 on a large one). Stop when
        // a short page proves the end, or when the cap is hit with a full page —
        // only then is `truncated` actually true.
        const PER_PAGE = 100;
        const MAX_FILES = PR_DIFF_MAX_FILES;
        const files: Array<{
          path: string;
          status: string;
          additions: number;
          deletions: number;
          patch: string | null;
          previousPath: string | null;
        }> = [];
        let truncated = false;
        for (let page = 1; files.length < MAX_FILES; page++) {
          const { data } = await octokit.request(
            'GET /repos/{owner}/{repo}/pulls/{pull_number}/files',
            { ...parseRepoTarget(repo.fullName), pull_number: prNumber, per_page: PER_PAGE, page },
          );
          const raw = data as GithubPrFile[];
          for (const f of raw) {
            files.push({
              path: f.filename,
              status: f.status,
              additions: f.additions,
              deletions: f.deletions,
              patch: f.patch ?? null,
              previousPath: f.previous_filename ?? null,
            });
          }
          if (raw.length < PER_PAGE) break; // last page reached
          if (files.length >= MAX_FILES) {
            truncated = true; // hit the cap with a still-full page — more remain
            break;
          }
        }
        return reply
          .code(200)
          .send({ files: files.slice(0, MAX_FILES), truncated, maxFiles: MAX_FILES });
      } catch (err) {
        request.log.error({ err, repoId, prNumber }, 'dashboard: failed to fetch PR diff');
        return reply.code(502).send({ error: 'Could not fetch the diff from GitHub.' });
      }
    },
  );
}

/** What a doc import that extracted nothing because a call failed tells the user. */
const IMPORT_FAILURES: Record<
  FailureKind,
  { status: 400 | 413 | 422 | 502 | 503; message: string }
> = {
  llm_org_key: { status: 400, message: ORG_KEY_FAILURE_MESSAGE },
  llm_refused: { status: 422, message: LLM_REFUSED_MESSAGE },
  llm_unavailable: {
    status: 503,
    message: "Tently's AI provider is unavailable right now. Try again in a few minutes.",
  },
  too_large: {
    status: 413,
    message: 'This document is too large to import. Split it into smaller files and import those.',
  },
  timeout: { status: 503, message: 'Reading this document took too long. Try again in a moment.' },
  github_access: { status: 502, message: "Couldn't read decisions from this document. Try again." },
  internal: { status: 502, message: "Couldn't read decisions from this document. Try again." },
};
