import { NETWORK_ERROR_MESSAGE, apiErrorMessage } from './errors';
import type {
  Decision,
  DecisionEnforcement,
  DecisionScope,
  DecisionStatus,
  DecisionTier,
  Exemplar,
  FeedbackSignal,
  Finding,
  FindingCategory,
  FindingSeverity,
  FindingState,
  IndexProgress,
  Invite,
  InviteKind,
  InvitePreview,
  PrAttention,
  PrDiff,
  PrLastReview,
  PrSummary,
  ProvenanceLink,
  ReceivedInvite,
  Repo,
  RepoService,
  ReviewBranchMode,
  ReviewCheckMode,
  ReviewTriggerMode,
  Role,
  Workspace,
  WorkspaceMember,
} from './types';
import type { UsagePrPage, UsageSummary, UsageWindowDays } from './usage';

/**
 * Client for the dashboard REST API (`apps/api/src/routes/dashboard.ts` +
 * `auth.ts`). Session-cookie auth (`credentials: 'include'`), org scoping is
 * server-side. Wire shapes come from `@repo/core`'s zod schemas; the adapters
 * below map them onto the web view models (which carry display fields like the
 * repo short name).
 *
 * The app works without the API: `fetchMe()` decides live vs demo mode (see
 * `auth.tsx`), and the store falls back to seeded mock data when the API is
 * unreachable.
 */

export const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    /** The error body's machine-readable `code`, when it has one. */
    public code?: string,
  ) {
    super(message);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  // Only declare a JSON content-type when we actually send a JSON body — Fastify's
  // JSON parser rejects an empty body sent with `content-type: application/json`
  // (e.g. bodyless POSTs like reindex or logout). A `FormData` body must go out
  // *without* a content-type so the browser sets the multipart boundary itself.
  const headers = new Headers(init?.headers);
  const isFormData = typeof FormData !== 'undefined' && init?.body instanceof FormData;
  if (init?.body != null && !isFormData && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      ...init,
      credentials: 'include',
      headers,
    });
  } catch (err) {
    // A cancelled request stays a cancellation (React Query aborts on unmount).
    if (init?.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
    // No response at all: status 0, so React Query still retries it.
    throw new ApiError(0, NETWORK_ERROR_MESSAGE);
  }
  if (!res.ok) {
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      /* non-JSON error body */
    }
    const code =
      body !== null &&
      typeof body === 'object' &&
      typeof (body as { code?: unknown }).code === 'string'
        ? (body as { code: string }).code
        : undefined;
    throw new ApiError(res.status, apiErrorMessage(res.status, body), code);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

// ── Auth ─────────────────────────────────────────────────────────────────────

export interface ApiUser {
  userId: string;
  orgId: string;
  githubUserId: number;
  githubLogin: string;
  /** Display name of the org (not the signed-in user's login). */
  orgName: string;
  /** The org's GitHub login/slug, when known. */
  orgLogin: string | null;
  /** The caller's role in the active workspace. */
  role: Role;
}

/**
 * The session as the API sees it. Only a 401/403 means signed out; a network
 * error, a timeout or a 5xx means the API couldn't answer — a signed-in user
 * mid-deploy must not be sent to /login for that.
 */
export type SessionProbe =
  | { kind: 'user'; user: ApiUser }
  | { kind: 'signed-out'; reason: string | null }
  | { kind: 'unreachable' };

export async function probeSession(timeoutMs = 8000): Promise<SessionProbe> {
  try {
    const res = await fetch(`${API_BASE}/v1/auth/me`, {
      credentials: 'include',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) return { kind: 'user', user: (await res.json()) as ApiUser };
    if (res.status === 401 || res.status === 403) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      return { kind: 'signed-out', reason: res.status === 403 ? (body?.error ?? null) : null };
    }
    return { kind: 'unreachable' };
  } catch {
    return { kind: 'unreachable' };
  }
}

/** Current session identity, or null when not authenticated / API down. */
export async function fetchMe(timeoutMs = 2000): Promise<ApiUser | null> {
  const probe = await probeSession(timeoutMs);
  return probe.kind === 'user' ? probe.user : null;
}

/**
 * Where the GitHub OAuth flow starts — navigate the browser here. An optional
 * `next` in-app path is carried through OAuth so login resumes there (e.g. an
 * invite accept page a signed-out user landed on).
 */
export function githubLoginUrl(next?: string): string {
  const params = new URLSearchParams();
  if (next) params.set('next', next);
  const q = params.toString();
  return `${API_BASE}/v1/auth/github${q ? `?${q}` : ''}`;
}

export async function logout(): Promise<void> {
  await request<void>('/v1/auth/logout', { method: 'POST' });
}

// ── Wire shapes (subset of @repo/core the dashboard consumes) ───────────────

interface ApiRepo {
  id: string;
  fullName: string;
  defaultBranch: string;
  prMiningLimit: number;
  reviewBranchMode: ReviewBranchMode;
  reviewBranchPatterns: string[];
  reviewTriggerMode: ReviewTriggerMode;
  reviewCheckMode: ReviewCheckMode;
  reviewDependencyPrs: boolean;
  services: RepoService[];
  /** Absent from an older API: on. */
  enabled?: boolean;
  installationId?: number | null;
  indexState: {
    status: 'PENDING' | 'INDEXING' | 'READY' | 'FAILED' | 'DISCONNECTED';
    lastIndexedSha: string | null;
    prMiningCursor: number | null;
    progress: IndexProgress | null;
    updatedAt: string;
    /** Customer copy for a FAILED / DISCONNECTED index (absent from an older API). */
    error?: string | null;
    deferredUntil?: string | null;
  } | null;
}

type ApiDecision = Omit<Decision, 'repo' | 'createdAt' | 'updatedAt'> & {
  createdAt: string;
  updatedAt: string;
};

interface ApiFinding {
  id: string;
  orgId: string;
  repoId: string;
  prNumber: number;
  commitSha: string;
  githubCommentId: string | null;
  state: FindingState;
  category: Finding['category'];
  severity: Finding['severity'];
  confidence: number;
  title: string;
  body: string;
  location: Finding['location'];
  decisionId?: string;
  impactedSymbolUids: string[];
  // The web `FeedbackSignal` type is the same wire union, so this maps 1:1.
  feedback: FeedbackSignal;
  author: string | null;
  prTitle: string | null;
  createdAt: string;
  updatedAt: string;
}

interface ApiPrSummary {
  repoId: string;
  prNumber: number;
  prTitle: string | null;
  author: string | null;
  headSha: string;
  counts: { POSTED: number; RESOLVED: number; DISMISSED: number };
  total: number;
  maxOpenSeverity: FindingSeverity | null;
  needsAttention: boolean;
  latestActivityAt: string;
  /** Absent from an older API (PRs were derived from findings only). */
  lastReview?: PrLastReview | null;
}

// ── Adapters ─────────────────────────────────────────────────────────────────

function repoShortName(fullName: string): string {
  return fullName.split('/')[1] ?? fullName;
}

export function toRepo(r: ApiRepo): Repo {
  return {
    id: r.id,
    name: repoShortName(r.fullName),
    fullName: r.fullName,
    defaultBranch: r.defaultBranch,
    // No state row: never indexed (indexes when first needed), not queued.
    indexState: r.indexState?.status ?? 'NOT_INDEXED',
    lastIndexedSha: r.indexState?.lastIndexedSha ?? undefined,
    indexUpdatedAt: r.indexState?.updatedAt ?? undefined,
    indexError: r.indexState?.error ?? null,
    indexDeferredUntil: r.indexState?.deferredUntil ?? null,
    installationId: r.installationId ?? null,
    progress: r.indexState?.progress ?? null,
    prMiningLimit: r.prMiningLimit,
    reviewBranchMode: r.reviewBranchMode,
    reviewBranchPatterns: r.reviewBranchPatterns,
    reviewTriggerMode: r.reviewTriggerMode,
    reviewCheckMode: r.reviewCheckMode,
    reviewDependencyPrs: r.reviewDependencyPrs ?? false,
    services: r.services ?? [],
    enabled: r.enabled ?? true,
  };
}

export function toDecision(d: ApiDecision, repoNameById: Map<string, string>): Decision {
  return { ...d, repo: repoNameById.get(d.repoId) ?? 'unknown' };
}

export function toFinding(f: ApiFinding, repoNameById: Map<string, string>): Finding {
  return {
    id: f.id,
    repoId: f.repoId,
    repo: repoNameById.get(f.repoId) ?? 'unknown',
    prNumber: f.prNumber,
    // The PR title now rides on the finding row; when it's null fall back to the
    // PR number as the reference label (the detail view still shows #prNumber).
    prTitle: f.prTitle ?? `#${f.prNumber}`,
    author: f.author ?? '',
    commitSha: f.commitSha,
    category: f.category,
    severity: f.severity,
    confidence: f.confidence,
    title: f.title,
    body: f.body,
    location: f.location,
    decisionId: f.decisionId,
    impactedSymbolUids: f.impactedSymbolUids,
    state: f.state,
    feedback: f.feedback,
    // Kept so the finding links to its review comment on GitHub.
    githubCommentId: f.githubCommentId,
    createdAt: f.createdAt,
  };
}

export function toPr(p: ApiPrSummary, repoNameById: Map<string, string>): PrSummary {
  return {
    repoId: p.repoId,
    repo: repoNameById.get(p.repoId) ?? 'unknown',
    prNumber: p.prNumber,
    prTitle: p.prTitle,
    author: p.author,
    headSha: p.headSha,
    counts: p.counts,
    total: p.total,
    maxOpenSeverity: p.maxOpenSeverity,
    needsAttention: p.needsAttention,
    latestActivityAt: p.latestActivityAt,
    lastReview: p.lastReview ?? null,
  };
}

// ── Dashboard resources ──────────────────────────────────────────────────────

export async function listRepos(): Promise<Repo[]> {
  const { repos } = await request<{ repos: ApiRepo[] }>('/v1/repos');
  return repos.map(toRepo);
}

/** A page of decisions plus the cursor for the next page (absent = last page). */
export interface DecisionPage {
  decisions: Decision[];
  nextCursor?: string;
}

export interface DecisionFilters {
  /** Server-side repo scope. Omit for org-wide. */
  repoId?: string;
  /** Server-side status filter (a tab's status set). Omit for all statuses. */
  statuses?: DecisionStatus[];
  /** Server-side enforcement filter. Omit for both blocking and advisory. */
  enforcements?: DecisionEnforcement[];
  /** Case-insensitive substring match on title/rationale. */
  query?: string;
}

export interface ListDecisionsOptions extends DecisionFilters {
  limit?: number;
  cursor?: string;
}

/** Fold the shared decision filters onto a query string. */
function applyDecisionFilters(params: URLSearchParams, f: DecisionFilters): void {
  if (f.repoId) params.set('repoId', f.repoId);
  if (f.statuses?.length) params.set('status', f.statuses.join(','));
  if (f.enforcements?.length) params.set('enforcement', f.enforcements.join(','));
  if (f.query) params.set('q', f.query);
}

export async function listDecisions(
  repoNameById: Map<string, string>,
  opts: ListDecisionsOptions = {},
): Promise<DecisionPage> {
  const params = new URLSearchParams();
  params.set('limit', String(opts.limit ?? 50));
  if (opts.cursor) params.set('cursor', opts.cursor);
  applyDecisionFilters(params, opts);
  const { decisions, nextCursor } = await request<{
    decisions: ApiDecision[];
    nextCursor?: string;
  }>(`/v1/decisions?${params.toString()}`);
  return { decisions: decisions.map((d) => toDecision(d, repoNameById)), nextCursor };
}

/** Counts per status under the given filters — for the tab badges. */
export async function getDecisionCounts(
  f: DecisionFilters,
): Promise<Record<DecisionStatus, number>> {
  const params = new URLSearchParams();
  applyDecisionFilters(params, f);
  const { counts } = await request<{ counts: Record<DecisionStatus, number> }>(
    `/v1/decisions/counts?${params.toString()}`,
  );
  return counts;
}

/** A page of findings plus the cursor for the next page (absent = last page). */
export interface FindingPage {
  findings: Finding[];
  nextCursor?: string;
}

export interface FindingFilters {
  /** Server-side repo scope. Omit for org-wide. */
  repoId?: string;
  /** Server-side lifecycle-state filter (a tab's state set). Omit for all states. */
  states?: FindingState[];
  /** Server-side category filter. Omit for all categories. */
  categories?: FindingCategory[];
  /** Server-side severity filter. Omit for every severity. */
  severities?: FindingSeverity[];
  /** Restrict to findings citing this decision. */
  decisionId?: string;
  /** Case-insensitive substring match on title/body. */
  query?: string;
}

export interface ListFindingsOptions extends FindingFilters {
  limit?: number;
  cursor?: string;
}

/** Fold the shared finding filters onto a query string. */
function applyFindingFilters(params: URLSearchParams, f: FindingFilters): void {
  if (f.repoId) params.set('repoId', f.repoId);
  if (f.states?.length) params.set('state', f.states.join(','));
  if (f.categories?.length) params.set('category', f.categories.join(','));
  if (f.severities?.length) params.set('severity', f.severities.join(','));
  if (f.decisionId) params.set('decision', f.decisionId);
  if (f.query) params.set('q', f.query);
}

export async function listFindings(
  repoNameById: Map<string, string>,
  opts: ListFindingsOptions = {},
): Promise<FindingPage> {
  const params = new URLSearchParams();
  params.set('limit', String(opts.limit ?? 50));
  if (opts.cursor) params.set('cursor', opts.cursor);
  applyFindingFilters(params, opts);
  const { findings, nextCursor } = await request<{
    findings: ApiFinding[];
    nextCursor?: string;
  }>(`/v1/findings?${params.toString()}`);
  return { findings: findings.map((f) => toFinding(f, repoNameById)), nextCursor };
}

/** Counts per state under the given filters — for the tab badges. */
export async function getFindingCounts(f: FindingFilters): Promise<Record<FindingState, number>> {
  const params = new URLSearchParams();
  applyFindingFilters(params, f);
  const { counts } = await request<{ counts: Record<FindingState, number> }>(
    `/v1/findings/counts?${params.toString()}`,
  );
  return counts;
}

/**
 * What became of the findings raised (`GET /v1/findings/outcomes`, core's
 * `findingOutcomesSchema`): raised, resolved, and the latest 👍/👎 per finding.
 */
export interface FindingOutcomes {
  total: number;
  resolved: number;
  helpful: number;
  notHelpful: number;
}

/** Workspace-wide outcomes, all time or the findings raised in the last `days`. */
export async function getFindingOutcomes(days?: number): Promise<FindingOutcomes> {
  const params = new URLSearchParams();
  if (days) params.set('days', String(days));
  const qs = params.toString();
  return request<FindingOutcomes>(`/v1/findings/outcomes${qs ? `?${qs}` : ''}`);
}

/** One decision by id — used when a deep link cites a decision that isn't in
 * the loaded list pages. */
export async function getDecision(
  id: string,
  repoNameById: Map<string, string>,
): Promise<Decision> {
  const d = await request<ApiDecision>(`/v1/decisions/${id}`);
  return toDecision(d, repoNameById);
}

export interface DecisionImpact {
  /** Findings citing this decision. */
  findings: number;
  /** ISO timestamp of the most recent citing finding, or null. */
  lastCitedAt: string | null;
}

/** How much a decision is being enforced — findings that cite it. */
export async function getDecisionImpact(id: string): Promise<DecisionImpact> {
  return request<DecisionImpact>(`/v1/decisions/${id}/impact`);
}

/** One finding by id — used for `/findings?finding=<id>` deep links. */
export async function getFinding(id: string, repoNameById: Map<string, string>): Promise<Finding> {
  const f = await request<ApiFinding>(`/v1/findings/${id}`);
  return toFinding(f, repoNameById);
}

/** Curation actions map to the API's status verbs. */
/** `restore` undoes reject (→ awaiting review) and archive (→ active). */
export type DecisionAction = 'approve' | 'reject' | 'archive' | 'restore';

/** The most decisions `PATCH /v1/decisions` takes in one call. */
export const DECISIONS_BULK_MAX = 200;

/** One decision's outcome in a bulk curation. */
export interface BulkCurationResult {
  id: string;
  ok: boolean;
  error?: string;
}

/**
 * Curate many decisions with one call per `DECISIONS_BULK_MAX` (instead of one
 * per row, which a big queue would spend the workspace's request budget on).
 */
export async function curateDecisions(
  ids: string[],
  status: 'approve' | 'reject' | 'archive' | 'restore',
): Promise<BulkCurationResult[]> {
  const { results } = await request<{ results: BulkCurationResult[] }>('/v1/decisions', {
    method: 'PATCH',
    body: JSON.stringify({ ids, status }),
  });
  return results;
}

export async function patchDecision(
  id: string,
  patch: {
    status?: DecisionAction;
    title?: string;
    rationale?: string;
    enforcement?: DecisionEnforcement;
    scope?: DecisionScope;
    exemplars?: Exemplar[];
  },
): Promise<void> {
  await request(`/v1/decisions/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
}

/**
 * One entry in a decision's history — a workspace audit event about it
 * (`GET /v1/audit?subjectType=decision`). `actor` is null for Tently itself
 * (mining). `data` is display-only and shaped per action (from → to, the
 * fields an edit changed), so readers treat every key as optional.
 */
export interface DecisionHistoryEvent {
  id: string;
  actor: { githubUserId: number | null; login: string } | null;
  action: string;
  subjectLabel: string | null;
  data: Record<string, unknown>;
  createdAt: string;
}

export interface DecisionHistoryPage {
  events: DecisionHistoryEvent[];
  nextCursor: string | null;
}

/** A decision's history, newest first (any member may read it). */
export async function listDecisionHistory(
  id: string,
  cursor?: string,
): Promise<DecisionHistoryPage> {
  const params = new URLSearchParams({ subjectType: 'decision', subjectId: id, limit: '50' });
  if (cursor) params.set('cursor', cursor);
  return request<DecisionHistoryPage>(`/v1/audit?${params.toString()}`);
}

/** Permanently delete a decision (owner-only server-side). */
export async function deleteDecision(id: string): Promise<void> {
  await request(`/v1/decisions/${id}`, { method: 'DELETE' });
}

/**
 * Fields a client sets when creating a decision — mirrors `createDecisionSchema`
 * in `@repo/core`. Server-assigned fields (id, org/repo, lineage, timestamps) are
 * omitted; `repoId` rides separately on the create calls.
 */
export interface CreateDecisionInput {
  title: string;
  rationale: string;
  tier: DecisionTier;
  status?: DecisionStatus;
  enforcement: DecisionEnforcement;
  scope: DecisionScope;
  exemplars: Exemplar[];
  provenance: ProvenanceLink[];
  signals?: { confidence?: number };
}

/** Create one decision manually. */
export async function createDecision(
  repoNameById: Map<string, string>,
  repoId: string,
  input: CreateDecisionInput,
): Promise<Decision> {
  const d = await request<ApiDecision>('/v1/decisions', {
    method: 'POST',
    body: JSON.stringify({ repoId, ...input }),
  });
  return toDecision(d, repoNameById);
}

/** An existing decision a candidate says the same thing as. */
export interface DuplicateRef {
  id: string;
  title: string;
  /** Title cosine, or 1 for an exact match. */
  similarity: number;
}

/** A row the server refused to create because that rule is already stored. */
export interface SkippedDecision {
  index: number;
  title: string;
  duplicateOf: DuplicateRef | null;
}

export interface BatchCreateResult {
  created: Decision[];
  /** Rows the server deduped away — reported so the UI can say so. */
  skipped: SkippedDecision[];
}

/** Create several decisions at once (the confirmed rows of a doc import). */
export async function createDecisionsBatch(
  repoNameById: Map<string, string>,
  repoId: string,
  inputs: CreateDecisionInput[],
  /** For the rows' history: typed in (default) or a doc import's rows. */
  source: 'manual' | 'import' = 'manual',
): Promise<BatchCreateResult> {
  const { decisions, skipped } = await request<{
    decisions: ApiDecision[];
    skipped: SkippedDecision[];
  }>('/v1/decisions/batch', {
    method: 'POST',
    body: JSON.stringify({ repoId, decisions: inputs, source }),
  });
  return { created: decisions.map((d) => toDecision(d, repoNameById)), skipped: skipped ?? [] };
}

/**
 * A candidate decision extracted from an uploaded doc, plus the verbatim excerpt
 * it came from (`sourceQuote`, preview-only — shown in review, not persisted) and
 * the stored decision it would duplicate, if any.
 */
export interface ImportedDecision {
  decision: CreateDecisionInput;
  sourceQuote: string;
  duplicateOf: DuplicateRef | null;
}

/**
 * Upload a document and get back candidate decisions the model extracted — a
 * preview only; nothing is persisted until the caller saves via
 * {@link createDecisionsBatch}. The file and its text are never stored server-side.
 */
export async function importDecisions(repoId: string, file: File): Promise<ImportedDecision[]> {
  const form = new FormData();
  form.append('repoId', repoId);
  form.append('file', file);
  const { decisions } = await request<{ decisions: ImportedDecision[] }>('/v1/decisions/import', {
    method: 'POST',
    body: form,
  });
  return decisions;
}

/** 👍/👎 a finding; `null` takes the vote back (the server records it as CLEARED). */
export async function sendFindingFeedback(id: string, signal: FeedbackSignal): Promise<void> {
  await request(`/v1/findings/${id}/feedback`, {
    method: 'POST',
    body: JSON.stringify({ signal }),
  });
}

export async function setFindingStateApi(id: string, state: FindingState): Promise<void> {
  await request(`/v1/findings/${id}`, { method: 'PATCH', body: JSON.stringify({ state }) });
}

/** The most ids `PATCH /v1/findings` takes in one call. */
export const FINDINGS_BULK_MAX = 200;

/**
 * Move many findings to one state (bulk resolve / dismiss / reopen), in calls of
 * at most `FINDINGS_BULK_MAX` (a selection can span many loaded pages). Returns
 * how many changed.
 */
export async function setFindingsStateApi(ids: string[], state: FindingState): Promise<number> {
  let total = 0;
  for (let i = 0; i < ids.length; i += FINDINGS_BULK_MAX) {
    const { updated } = await request<{ updated: number }>('/v1/findings', {
      method: 'PATCH',
      body: JSON.stringify({ ids: ids.slice(i, i + FINDINGS_BULK_MAX), state }),
    });
    total += updated;
  }
  return total;
}

// ── Pull requests ──────────────────────────────────────────────────────────

/** A page of PR summaries plus the cursor for the next page (absent = last page). */
export interface PrPage {
  prs: PrSummary[];
  nextCursor?: string;
}

export interface PrFilters {
  /** Server-side repo scope. Omit for org-wide. */
  repoId?: string;
  /** Server-side derived-status filter. Omit or 'all' for every PR. */
  attention?: PrAttention;
  /** PRs that have a finding in these categories. */
  categories?: FindingCategory[];
  /** Case-insensitive substring match on PR title/author. */
  query?: string;
}

export interface ListPrsOptions extends PrFilters {
  limit?: number;
  cursor?: string;
}

/** Fold the shared PR filters onto a query string. */
function applyPrFilters(params: URLSearchParams, f: PrFilters): void {
  if (f.repoId) params.set('repoId', f.repoId);
  if (f.attention && f.attention !== 'all') params.set('attention', f.attention);
  if (f.categories?.length) params.set('category', f.categories.join(','));
  if (f.query) params.set('q', f.query);
}

export async function listPrs(
  repoNameById: Map<string, string>,
  opts: ListPrsOptions = {},
): Promise<PrPage> {
  const params = new URLSearchParams();
  params.set('limit', String(opts.limit ?? 50));
  if (opts.cursor) params.set('cursor', opts.cursor);
  applyPrFilters(params, opts);
  const { prs, nextCursor } = await request<{ prs: ApiPrSummary[]; nextCursor?: string }>(
    `/v1/prs?${params.toString()}`,
  );
  return { prs: prs.map((p) => toPr(p, repoNameById)), nextCursor };
}

/** Counts per derived status under the given filters — for the tab badges. */
export async function getPrCounts(
  f: PrFilters,
): Promise<{ open: number; clear: number; all: number }> {
  const params = new URLSearchParams();
  applyPrFilters(params, f);
  const { counts } = await request<{ counts: { open: number; clear: number; all: number } }>(
    `/v1/prs/counts?${params.toString()}`,
  );
  return counts;
}

/** One PR's summary plus every finding on it — the PR detail view. */
export async function getPr(
  repoId: string,
  prNumber: number,
  repoNameById: Map<string, string>,
): Promise<{ summary: PrSummary; findings: Finding[] }> {
  const res = await request<{ summary: ApiPrSummary; findings: ApiFinding[] }>(
    `/v1/prs/${repoId}/${prNumber}`,
  );
  return {
    summary: toPr(res.summary, repoNameById),
    findings: res.findings.map((f) => toFinding(f, repoNameById)),
  };
}

/** A PR's changed files + hunks, fetched live from GitHub (not persisted). */
export async function getPrDiff(repoId: string, prNumber: number): Promise<PrDiff> {
  return request<PrDiff>(`/v1/prs/${repoId}/${prNumber}/diff`);
}

// ── Repo onboarding ──────────────────────────────────────────────────────────

/** A repo the Tently GitHub App can see for the org — the add-repo picker. */
export interface GithubRepo {
  githubRepoId: number;
  fullName: string;
  defaultBranch: string;
  installationId: number;
  alreadyAdded: boolean;
  /** Another workspace already connected this repo — it can't be added here. */
  claimedElsewhere: boolean;
}

/**
 * The Tently App installed on one of the caller's GitHub accounts. Its
 * `settingsUrl` is where that account's repositories are picked on GitHub —
 * linked straight to, since GitHub's install page only offers "Configure" from
 * an account chooser that never comes back unless repo access is saved.
 */
export interface GithubInstallation {
  id: number;
  login: string;
  accountType: 'User' | 'Organization';
  /** `all`: every repo of the account; `selected`: the ones picked on GitHub. */
  repositorySelection: 'all' | 'selected';
  settingsUrl: string;
}

/** What the Tently App can see for the caller: its installations and their repos. */
export interface GithubAccess {
  repos: GithubRepo[];
  installations: GithubInstallation[];
}

/** The Tently App's installations and repos for the caller (source for the add-repo picker). */
export async function getGithubAccess(): Promise<GithubAccess> {
  const res = await request<{ repos: GithubRepo[]; installations?: GithubInstallation[] }>(
    '/v1/github/repos',
  );
  // An API from before `installations` sends repos only.
  return { repos: res.repos, installations: res.installations ?? [] };
}

export interface GithubAppInfo {
  configured: boolean;
  /** Public GitHub "Install App" URL — send the user here to onboard repos. */
  installUrl: string | null;
  /**
   * The install URL per review mode, its `state` signed for this session — the
   * API's setup callback applies that mode to the repos the install adds (and
   * ignores an unsigned `state`). Absent from an older API.
   */
  installUrls?: Record<ReviewTriggerMode, string> | null;
}

/** Where to send the user to install/configure the Tently App on GitHub. */
export async function getGithubAppInfo(): Promise<GithubAppInfo> {
  return request<GithubAppInfo>('/v1/github/app');
}

/** Register a repo — the server enqueues indexing. Returns the new repo (view model). */
export async function addRepo(input: {
  githubRepoId: number;
  fullName: string;
  defaultBranch: string;
  installationId: number;
  prMiningLimit?: number;
}): Promise<Repo> {
  const r = await request<{
    id: string;
    fullName: string;
    defaultBranch: string;
    prMiningLimit: number;
  }>('/v1/repos', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  // Added off and not indexed: indexing it is its own step (`indexRepo`).
  return {
    id: r.id,
    name: repoShortName(r.fullName),
    fullName: r.fullName,
    defaultBranch: r.defaultBranch,
    indexState: 'NOT_INDEXED',
    enabled: false,
    prMiningLimit: r.prMiningLimit,
    // A freshly registered repo takes the server defaults for branch targeting.
    reviewBranchMode: 'default_only',
    reviewBranchPatterns: [],
    reviewTriggerMode: 'on_open_and_commit',
    reviewCheckMode: 'advisory',
    reviewDependencyPrs: false,
    // Detected on first index; a freshly added repo has none yet.
    services: [],
  };
}

export async function removeRepo(id: string): Promise<void> {
  await request(`/v1/repos/${id}`, { method: 'DELETE' });
}

/** List a repo's branch names on GitHub — for the "Specific branches" picker.
 * Best-effort server-side (empty list when the App can't reach the repo). */
export async function listRepoBranches(id: string): Promise<string[]> {
  const { branches } = await request<{ branches: string[] }>(`/v1/repos/${id}/branches`);
  return branches;
}

/** A commit resolved to its subject line + GitHub URL. */
export interface RepoCommitInfo {
  sha: string;
  message: string;
  htmlUrl: string;
}

/** Resolve a commit sha to its subject + URL. `null` when the App can't reach it. */
export async function getRepoCommit(id: string, sha: string): Promise<RepoCommitInfo | null> {
  const { commit } = await request<{ commit: RepoCommitInfo | null }>(
    `/v1/repos/${id}/commit/${sha}`,
  );
  return commit;
}

/** Update a repo's PR review settings (branch targeting + optional trigger mode,
 * check mode and dependency-PR switch). Returns the persisted config. Each optional
 * field is left untouched when omitted. */
export async function updateRepoSettings(
  id: string,
  config: {
    mode: ReviewBranchMode;
    patterns: string[];
    reviewTriggerMode?: ReviewTriggerMode;
    reviewCheckMode?: ReviewCheckMode;
    reviewDependencyPrs?: boolean;
  },
): Promise<{
  reviewBranchMode: ReviewBranchMode;
  reviewBranchPatterns: string[];
  reviewTriggerMode: ReviewTriggerMode;
  reviewCheckMode: ReviewCheckMode;
  reviewDependencyPrs: boolean;
}> {
  return request(`/v1/repos/${id}/settings`, {
    method: 'PATCH',
    body: JSON.stringify(config),
  });
}

/** Review settings set on many repos at once (no branch targeting: it's per repo). */
export interface BulkRepoSettings {
  reviewTriggerMode?: ReviewTriggerMode;
  reviewCheckMode?: ReviewCheckMode;
  reviewDependencyPrs?: boolean;
  /** Branch targeting: the mode and its patterns travel together. */
  reviewBranchMode?: ReviewBranchMode;
  reviewBranchPatterns?: string[];
  prMiningLimit?: number;
}

/**
 * The workspace's defaults for new repositories
 * (`/v1/workspaces/active/repo-defaults`): copied onto a repo when it's added.
 */
export interface RepoDefaults {
  /** Whether a repo granted on GitHub later (outside the dashboard) starts on. */
  newRepoEnabled: boolean;
  reviewTriggerMode: ReviewTriggerMode;
  reviewCheckMode: ReviewCheckMode;
  reviewBranchMode: ReviewBranchMode;
  reviewBranchPatterns: string[];
  reviewDependencyPrs: boolean;
  prMiningLimit: number;
}

export interface RepoDefaultsStatus {
  defaults: RepoDefaults;
  /** False until the workspace saves its own: these are the built-in defaults. */
  saved: boolean;
}

export async function getRepoDefaults(): Promise<RepoDefaultsStatus> {
  return request<RepoDefaultsStatus>('/v1/workspaces/active/repo-defaults');
}

export async function setRepoDefaults(defaults: RepoDefaults): Promise<RepoDefaultsStatus> {
  return request<RepoDefaultsStatus>('/v1/workspaces/active/repo-defaults', {
    method: 'PUT',
    body: JSON.stringify(defaults),
  });
}

/** Set review settings on every repo (`'all'`) or the given repo ids. Returns how many changed. */
export async function bulkUpdateRepoSettings(
  repoIds: 'all' | string[],
  settings: BulkRepoSettings,
): Promise<{ updated: number }> {
  return request('/v1/repos/settings', {
    method: 'PATCH',
    body: JSON.stringify({ repoIds, settings }),
  });
}

/** What turning one repo on or off did (`PATCH /v1/repos/enabled`). */
export interface RepoActivation {
  id: string;
  enabled: boolean;
  indexing: boolean;
  /** Why it wasn't turned on. */
  skipped?: 'not_connected' | 'not_indexed';
}

/** The most repo ids `PATCH /v1/repos/enabled` takes in one call. */
const MAX_REPO_IDS_PER_CALL = 1000;

/**
 * Turn repos on or off. On: a repo with an index (or one being indexed) is
 * switched on; one never indexed or no longer connected comes back `skipped`.
 * A selection larger than the API takes in one call goes in batches, in order.
 */
export async function setReposEnabled(
  repoIds: 'all' | string[],
  enabled: boolean,
): Promise<{ results: RepoActivation[] }> {
  const send = (ids: 'all' | string[]) =>
    request<{ results: RepoActivation[] }>('/v1/repos/enabled', {
      method: 'PATCH',
      body: JSON.stringify({ repoIds: ids, enabled }),
    });
  if (repoIds === 'all' || repoIds.length <= MAX_REPO_IDS_PER_CALL) return send(repoIds);
  const results: RepoActivation[] = [];
  for (let i = 0; i < repoIds.length; i += MAX_REPO_IDS_PER_CALL) {
    const batch = await send(repoIds.slice(i, i + MAX_REPO_IDS_PER_CALL));
    results.push(...batch.results);
  }
  return { results };
}

/**
 * Index never-indexed repos with one review mode and PR budget
 * (`POST /v1/repos/index`), in the order given. Repos that already have an
 * index are ignored. Batched like {@link setReposEnabled}.
 */
export async function indexRepos(
  repoIds: string[],
  input: {
    reviewTriggerMode: ReviewTriggerMode;
    prMiningLimit?: number;
  },
): Promise<{ results: RepoActivation[] }> {
  const results: RepoActivation[] = [];
  for (let i = 0; i < repoIds.length; i += MAX_REPO_IDS_PER_CALL) {
    const batch = await request<{ results: RepoActivation[] }>('/v1/repos/index', {
      method: 'POST',
      body: JSON.stringify({ repoIds: repoIds.slice(i, i + MAX_REPO_IDS_PER_CALL), ...input }),
    });
    results.push(...batch.results);
  }
  return { results };
}

// ── Onboarding (after installing the GitHub app) ────────────────────────────

/** One of the installation's repos, as onboarding shows it. */
export interface OnboardingRepo {
  id: string;
  fullName: string;
  enabled: boolean;
  /** Brought in by this install (off): the owner decides it now. */
  isNew: boolean;
  reviewTriggerMode: ReviewTriggerMode;
  /** null = never indexed. */
  indexStatus: 'PENDING' | 'INDEXING' | 'READY' | 'FAILED' | 'DISCONNECTED' | null;
}

export interface OnboardingSync {
  installationId: number;
  repos: OnboardingRepo[];
  /** New repos left out: the user can't write to them on GitHub. */
  inaccessible: number;
  /** Repos already connected to another workspace (absent from an older API). */
  claimedElsewhere?: number;
  /** Whether repos granted on GitHub later start on. */
  newRepoEnabled: boolean;
  suggestion: { reviewTriggerMode: ReviewTriggerMode };
}

/**
 * Bring an installation's repos into the workspace (new ones off) and get what
 * onboarding suggests. `state` is the signed review mode GitHub passed back.
 */
export async function syncInstallation(
  installationId: number,
  state: string | null,
): Promise<OnboardingSync> {
  return request(`/v1/onboarding/installations/${installationId}/sync`, {
    method: 'POST',
    body: JSON.stringify(state ? { state } : {}),
  });
}

/** The most repo ids `POST /v1/onboarding/start` takes in one call. */
const MAX_START_IDS_PER_CALL = 1000;

/**
 * Index the picked repos with the picked review mode. More than the API takes
 * at once go in batches, in the order given.
 */
export async function startOnboarding(input: {
  installationId: number;
  repoIds: string[];
  reviewTriggerMode: ReviewTriggerMode;
  newRepoEnabled: boolean;
}): Promise<{ results: RepoActivation[] }> {
  const send = (repoIds: string[]) =>
    request<{ results: RepoActivation[] }>('/v1/onboarding/start', {
      method: 'POST',
      body: JSON.stringify({ ...input, repoIds }),
    });
  if (input.repoIds.length <= MAX_START_IDS_PER_CALL) return send(input.repoIds);
  const results: RepoActivation[] = [];
  for (let i = 0; i < input.repoIds.length; i += MAX_START_IDS_PER_CALL) {
    const batch = await send(input.repoIds.slice(i, i + MAX_START_IDS_PER_CALL));
    results.push(...batch.results);
  }
  return { results };
}

/**
 * A repo's first index: turns it on, sets its review mode, and queues its index.
 */
export async function indexRepo(
  id: string,
  input: {
    reviewTriggerMode: ReviewTriggerMode;
    prMiningLimit?: number;
  },
): Promise<void> {
  await request(`/v1/repos/${id}/reindex`, {
    method: 'POST',
    body: JSON.stringify({ enable: true, ...input }),
  });
}

/** Re-run indexing for a repo. Pass `prMiningLimit` to change (and remember) the
 * PR budget; omit it to reuse the repo's stored value. */
export async function reindexRepo(id: string, prMiningLimit?: number): Promise<void> {
  await request(`/v1/repos/${id}/reindex`, {
    method: 'POST',
    body: JSON.stringify(prMiningLimit === undefined ? {} : { prMiningLimit }),
  });
}

// ── API keys (MCP auth) ──────────────────────────────────────────────────────

/**
 * An API key as returned by `GET /v1/keys` — metadata only, never the secret.
 * `lastFour` is the tail of the raw key (when the server records it) so a user
 * can tell their keys apart; `revokedAt` set means the key no longer works.
 */
export interface ApiKeySummary {
  id: string;
  name: string | null;
  createdAt: string;
  revokedAt: string | null;
  lastFour?: string;
  /** The last request the key authenticated; null = never used yet. */
  lastUsedAt: string | null;
  /** Who minted it; null on keys from before creators were recorded (owner-managed). */
  createdByLogin: string | null;
}

/**
 * The one-time create response (`POST /v1/keys`). `key` is the raw secret and
 * is returned **only here** — it is never retrievable again, so the UI must
 * surface it immediately for the user to copy.
 */
export interface CreatedApiKey {
  id: string;
  name: string | null;
  key: string;
  createdAt: string;
}

/** List the org's API keys (metadata only). */
export async function listApiKeys(): Promise<ApiKeySummary[]> {
  const { keys } = await request<{ keys: ApiKeySummary[] }>('/v1/keys');
  return keys;
}

/** Mint a new API key; the raw `key` comes back once and is never shown again. */
export async function createApiKey(name?: string): Promise<CreatedApiKey> {
  const trimmed = name?.trim();
  return request<CreatedApiKey>('/v1/keys', {
    method: 'POST',
    body: JSON.stringify(trimmed ? { name: trimmed } : {}),
  });
}

/** Revoke (permanently disable) an API key. */
export async function revokeApiKey(id: string): Promise<void> {
  await request(`/v1/keys/${id}`, { method: 'DELETE' });
}

// ── Model API key (bring your own key) ───────────────────────────────────────

/**
 * The workspace's own OpenRouter key, as `GET /v1/workspaces/active/llm-key`
 * reports it — status only, never the secret. `configured: false` means the
 * workspace runs on Tently's platform key.
 */
export interface LlmKeyStatus {
  configured: boolean;
  provider: 'openrouter' | null;
  lastFour: string | null;
  updatedAt: string | null;
}

/**
 * The workspace's key status, or `null` when this server has BYOK turned off
 * (the endpoint answers 503 without `LLM_KEY_ENCRYPTION_KEY`).
 */
export async function getLlmKey(): Promise<LlmKeyStatus | null> {
  try {
    return await request<LlmKeyStatus>('/v1/workspaces/active/llm-key');
  } catch (err) {
    if (err instanceof ApiError && err.status === 503) return null;
    throw err;
  }
}

/** Set or replace the workspace key. The server validates it with OpenRouter first. */
export async function setLlmKey(apiKey: string): Promise<LlmKeyStatus> {
  return request<LlmKeyStatus>('/v1/workspaces/active/llm-key', {
    method: 'PUT',
    body: JSON.stringify({ apiKey }),
  });
}

/** Remove the workspace key — reviews and indexing fall back to Tently's key. */
export async function removeLlmKey(): Promise<void> {
  await request('/v1/workspaces/active/llm-key', { method: 'DELETE' });
}

// ── Usage ────────────────────────────────────────────────────────────────────

/** The Usage page in one round trip: totals, daily series, per-repo. */
export async function getUsage(days: UsageWindowDays, repoId?: string): Promise<UsageSummary> {
  const params = new URLSearchParams({ days: String(days) });
  if (repoId) params.set('repoId', repoId);
  return request<UsageSummary>(`/v1/usage?${params.toString()}`);
}

/** One page of the PRs reviewed in the window, most recent first. */
export async function listUsagePrs(
  days: UsageWindowDays,
  cursor?: string,
  repoId?: string,
): Promise<UsagePrPage> {
  const params = new URLSearchParams({ days: String(days), limit: '25' });
  if (cursor) params.set('cursor', cursor);
  if (repoId) params.set('repoId', repoId);
  return request<UsagePrPage>(`/v1/usage/prs?${params.toString()}`);
}

// ── Real-time index status (SSE) ─────────────────────────────────────────────

/** One `index-status` frame from `GET /v1/repos/events`. */
export interface RepoIndexStatusEvent {
  repoId: string;
  status: 'PENDING' | 'INDEXING' | 'READY' | 'FAILED';
  lastIndexedSha: string | null;
  progress: IndexProgress | null;
}

/**
 * Subscribe to the org-scoped index-status stream (cookie-auth SSE). The server
 * emits `event: index-status` frames as repos move through PENDING → INDEXING →
 * READY/FAILED, plus a periodic heartbeat. `EventSource` auto-reconnects on
 * drop; `onError` lets the caller arm a low-frequency poll fallback after
 * repeated failures. Returns the `EventSource` to `close()` on unmount, or
 * `null` under SSR / when the runtime lacks `EventSource`.
 */
export function openRepoEvents(
  onStatus: (event: RepoIndexStatusEvent) => void,
  onError?: (err: Event) => void,
): EventSource | null {
  if (typeof window === 'undefined' || typeof EventSource === 'undefined') return null;
  const source = new EventSource(`${API_BASE}/v1/repos/events`, { withCredentials: true });
  source.addEventListener('index-status', (ev) => {
    try {
      onStatus(JSON.parse((ev as MessageEvent).data) as RepoIndexStatusEvent);
    } catch {
      /* ignore a malformed frame — the next one recovers */
    }
  });
  if (onError) source.addEventListener('error', onError);
  return source;
}

// ── Workspaces / members / invites ───────────────────────────────────────────

/** Workspaces the caller belongs to — the switcher's data. */
export async function listWorkspaces(): Promise<Workspace[]> {
  const { workspaces } = await request<{ workspaces: Workspace[] }>('/v1/workspaces');
  return workspaces;
}

export async function createWorkspace(name: string): Promise<Workspace> {
  return request<Workspace>('/v1/workspaces', { method: 'POST', body: JSON.stringify({ name }) });
}

export async function switchWorkspace(orgId: string): Promise<Workspace> {
  return request<Workspace>('/v1/workspaces/switch', {
    method: 'POST',
    body: JSON.stringify({ orgId }),
  });
}

export async function updateWorkspace(name: string): Promise<Workspace> {
  return request<Workspace>('/v1/workspaces/active', {
    method: 'PATCH',
    body: JSON.stringify({ name }),
  });
}

export async function deleteWorkspace(): Promise<void> {
  await request('/v1/workspaces/active', { method: 'DELETE' });
}

export async function listMembers(): Promise<WorkspaceMember[]> {
  const { members } = await request<{ members: WorkspaceMember[] }>(
    '/v1/workspaces/active/members',
  );
  return members;
}

export async function updateMemberRole(githubUserId: number, role: Role): Promise<WorkspaceMember> {
  return request<WorkspaceMember>(`/v1/workspaces/active/members/${githubUserId}`, {
    method: 'PATCH',
    body: JSON.stringify({ role }),
  });
}

export async function removeMember(githubUserId: number): Promise<void> {
  await request(`/v1/workspaces/active/members/${githubUserId}`, { method: 'DELETE' });
}

export async function listInvites(): Promise<Invite[]> {
  const { invites } = await request<{ invites: Invite[] }>('/v1/workspaces/active/invites');
  return invites;
}

export interface CreateInviteInput {
  role: Role;
  kind: InviteKind;
  email?: string;
  maxUses?: number;
  expiresInDays?: number;
}

export async function createInvite(input: CreateInviteInput): Promise<Invite> {
  return request<Invite>('/v1/workspaces/active/invites', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function revokeInvite(id: string): Promise<void> {
  await request(`/v1/workspaces/active/invites/${id}`, { method: 'DELETE' });
}

export async function previewInvite(token: string): Promise<InvitePreview> {
  return request<InvitePreview>(`/v1/invites/${encodeURIComponent(token)}`);
}

export async function getReceivedInvites(): Promise<ReceivedInvite[]> {
  const { invites } = await request<{ invites: ReceivedInvite[] }>('/v1/invites/received');
  return invites;
}

export async function acceptInvite(token: string): Promise<Workspace> {
  return request<Workspace>(`/v1/invites/${encodeURIComponent(token)}/accept`, { method: 'POST' });
}

/** Decline an invitation addressed to you (email invites). */
export async function declineInvite(token: string): Promise<void> {
  await request<void>(`/v1/invites/${encodeURIComponent(token)}/decline`, { method: 'POST' });
}

// ── Activity (the workspace audit log) ──────────────────────────────────────

/** One event in the workspace's activity log (owners). */
export interface ActivityEvent extends DecisionHistoryEvent {
  subjectType: string;
  subjectId: string | null;
}

export interface ActivityPage {
  events: ActivityEvent[];
  nextCursor: string | null;
}

/** The workspace's activity log, newest first (`GET /v1/audit`, owners). */
export async function listActivity(
  opts: { subjectType?: string; cursor?: string } = {},
): Promise<ActivityPage> {
  const params = new URLSearchParams({ limit: '50' });
  if (opts.subjectType) params.set('subjectType', opts.subjectType);
  if (opts.cursor) params.set('cursor', opts.cursor);
  return request<ActivityPage>(`/v1/audit?${params.toString()}`);
}
