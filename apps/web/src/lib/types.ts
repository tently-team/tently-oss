/**
 * Domain types for the dashboard.
 *
 * These mirror the canonical zod schemas in `@repo/core`
 * (`packages/core/src/decision/schema.ts`, `.../finding/schema.ts`). The core
 * package is the source of truth; the dashboard talks to a mock data layer today
 * and will swap to the P2/P7 API later. Keeping these shapes aligned with core is
 * a review invariant — when core changes, this changes.
 */

// ── Decision ────────────────────────────────────────────────────────────────

export type DecisionTier = 'EXPLICIT' | 'MANUAL' | 'MINED' | 'PROPOSED';
export type DecisionStatus = 'ACTIVE' | 'PROPOSED' | 'SUPERSEDED' | 'REJECTED' | 'ARCHIVED';

/**
 * What a violation costs — the only classification a decision carries, and the
 * axis the review gate acts on. `BLOCKING` means something breaks; `ADVISORY`
 * means the code is merely worse, and findings citing it are severity-capped.
 * (A `kind` taxonomy used to sit beside this and was removed — nothing read it.)
 */
export type DecisionEnforcement = 'BLOCKING' | 'ADVISORY';

export type ProvenanceKind =
  | 'ADR'
  | 'PR'
  | 'COMMIT'
  | 'ISSUE'
  | 'RULES_FILE'
  | 'DOC'
  | 'SESSION'
  | 'INFERENCE'
  | 'OTHER';

export interface ProvenanceLink {
  kind: ProvenanceKind;
  ref?: string;
  label?: string;
  statistic?: { conforming: number; total: number; note?: string };
}

export interface Exemplar {
  path: string;
  symbol?: string;
  note?: string;
}

export interface DecisionScope {
  includePaths: string[];
  excludePaths: string[];
  modules: string[];
}

export interface DecisionSignals {
  confidence: number;
  reinforcement: number;
  halfLifeDays: number;
  /** Null until the decision's first piece of reviewer feedback. */
  acceptRate: number | null;
}

export interface Decision {
  id: string;
  repoId: string;
  repo: string;
  title: string;
  rationale: string;
  tier: DecisionTier;
  status: DecisionStatus;
  enforcement: DecisionEnforcement;
  scope: DecisionScope;
  exemplars: Exemplar[];
  provenance: ProvenanceLink[];
  signals: DecisionSignals;
  version: number;
  /** Lineage back-pointer: the decision this one superseded, if any. */
  supersedesId?: string | null;
  /** Lineage forward-pointer: the decision that superseded this one, if any. */
  supersededById?: string | null;
  createdAt: string; // ISO
  updatedAt: string; // ISO
}

// ── Finding ─────────────────────────────────────────────────────────────────

export type FindingCategory = 'REGRESSION' | 'DRIFT';
export type FindingSeverity = 'INFO' | 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
export type FindingState = 'POSTED' | 'RESOLVED' | 'DISMISSED';
export type FeedbackSignal = 'THUMBS_UP' | 'THUMBS_DOWN' | null;

export interface FindingLocation {
  path: string;
  line?: number;
  endLine?: number;
}

export interface Finding {
  id: string;
  repoId: string;
  repo: string;
  prNumber: number;
  prTitle: string;
  author: string;
  commitSha: string;
  category: FindingCategory;
  severity: FindingSeverity;
  confidence: number;
  title: string;
  body: string;
  location: FindingLocation;
  decisionId?: string;
  impactedSymbolUids: string[];
  state: FindingState;
  feedback: FeedbackSignal;
  /** The GitHub review comment it was posted as, once posted (links to it). */
  githubCommentId?: string | null;
  createdAt: string; // ISO
}

// ── Pull request (a PR-centric view over findings) ───────────────────────────
// Mirrors `@repo/core`'s `PrSummary`. A PR isn't a stored entity — it's an
// aggregate over the review runs and findings sharing a `(repoId, prNumber)`.
// Its status is *derived*: `needsAttention` is true while it has open findings
// or its last review failed.

/** The PR's last review attempt (mirrors core's `PrLastReview`). */
export interface PrLastReview {
  status: 'completed' | 'failed' | 'interrupted';
  headSha: string;
  finishedAt: string; // ISO
  /** Findings that review posted; null when it didn't complete. */
  findingsCount: number | null;
}

/** Derived PR status filter. */
export type PrAttention = 'open' | 'clear' | 'all';

export interface FindingStateCounts {
  POSTED: number;
  RESOLVED: number;
  DISMISSED: number;
}

export interface PrSummary {
  repoId: string;
  repo: string; // display short-name, joined in the adapter
  prNumber: number;
  prTitle: string | null;
  author: string | null;
  headSha: string;
  counts: FindingStateCounts;
  total: number;
  maxOpenSeverity: FindingSeverity | null;
  needsAttention: boolean;
  latestActivityAt: string; // ISO
  /** Null/absent for a PR with findings from before the review ledger. */
  lastReview?: PrLastReview | null;
}

/** One changed file in a PR diff — fetched live from GitHub, never persisted. */
export interface PrDiffFile {
  path: string;
  status: string; // added | modified | removed | renamed | copied | changed
  additions: number;
  deletions: number;
  patch: string | null; // null when GitHub omits it (binary / too large)
  previousPath: string | null;
}

export interface PrDiff {
  files: PrDiffFile[];
  truncated: boolean;
  /** The most files the API returns for a diff (absent from an older API: 300). */
  maxFiles?: number;
}

// ── Org / repo scope ─────────────────────────────────────────────────────────

/** Ordered indexing phases the worker moves through (mirrors @repo/core's
 * `INDEX_PHASES`). Surfaced so the dashboard shows the current phase instead of a
 * static "Indexing…".
 *
 * `cloning` is retired (mirrors `LEGACY_INDEX_PHASES`): the indexer reads repos
 * over the GitHub API and no longer clones, but a row written by a worker mid-
 * deploy can still carry it, so it stays renderable. */
export type IndexPhase =
  | 'resolving'
  | 'scanning_docs'
  | 'mining_docs'
  | 'mining_prs'
  | 'deduping'
  | 'finalizing'
  | 'cloning';

/** Live phase snapshot while `indexState === 'INDEXING'`. `current`/`total` are
 * set only for countable phases (mining), driving a determinate bar. */
export interface IndexProgress {
  phase: IndexPhase;
  current: number | null;
  total: number | null;
}

export interface Repo {
  id: string;
  name: string; // e.g. "tently-v2"
  fullName: string; // e.g. "acme-inc/web-platform"
  defaultBranch: string; // e.g. "main"
  /**
   * DISCONNECTED: the GitHub App is gone — reconnect before re-indexing.
   * NOT_INDEXED: never indexed (no index state yet) — a mention-only repo waits
   * for its first `@tently` mention, an automatic one for its first PR.
   */
  indexState: 'NOT_INDEXED' | 'PENDING' | 'INDEXING' | 'READY' | 'FAILED' | 'DISCONNECTED';
  /** On: Tently reviews, mines and indexes it. Off: connected, nothing runs. */
  enabled: boolean;
  lastIndexedSha?: string;
  /** When `indexState` last changed (ISO) — for READY, when the last index finished. */
  indexUpdatedAt?: string;
  /** Why a FAILED / DISCONNECTED index stopped, in customer copy. */
  indexError?: string | null;
  /** A PENDING index waiting out GitHub's rate limit: when it's due (ISO). */
  indexDeferredUntil?: string | null;
  /** The GitHub App installation it's connected through (its settings page). */
  installationId?: number | null;
  /** Current phase while INDEXING; null/absent otherwise. */
  progress?: IndexProgress | null;
  /** Recent merged PRs mined per index (1–1000). Remembered for reindex. */
  prMiningLimit: number;
  /**
   * Which base branches trigger a PR review. `default_only` reviews only PRs into
   * `defaultBranch`; `all` reviews every branch; `custom` reviews the default
   * branch plus `reviewBranchPatterns`.
   */
  reviewBranchMode: ReviewBranchMode;
  /** Glob patterns for `custom` mode (e.g. `release/*`); empty otherwise. */
  reviewBranchPatterns: string[];
  /**
   * On which PR events an automatic review fires. `on_open_and_commit` reviews on
   * open/reopen and every pushed commit; `on_open` reviews only on open/reopen;
   * `manual` never auto-reviews (a `@tently review` PR comment triggers it).
   */
  reviewTriggerMode: ReviewTriggerMode;
  /**
   * How the review's GitHub check concludes. `advisory` never blocks (findings
   * are informational); `blocking` marks a high/critical finding as
   * action-required, gating a required check.
   */
  reviewCheckMode: ReviewCheckMode;
  /**
   * Whether dependency-update PRs (Dependabot, Renovate, …) auto-review. Off by
   * default; a `@tently review` comment still reviews one.
   */
  reviewDependencyPrs: boolean;
  /**
   * The repo's detected services — the semantic slices (frontend, backend, agent,
   * shared package) the decisions tree groups under in Service view. Extracted at
   * index time; empty until the repo has been indexed.
   */
  services: RepoService[];
}

/**
 * One detected service: a named slice of the repo owning a set of path globs.
 * Mirrors core's `repoServiceSchema`. Decisions group under the service whose
 * globs contain their scope paths.
 */
export interface RepoService {
  key: string;
  label: string;
  description: string;
  globs: string[];
}

/** How a repo selects the base branches Tently reviews. */
export type ReviewBranchMode = 'default_only' | 'all' | 'custom';

/** On which PR events a repo auto-triggers a review. */
export type ReviewTriggerMode = 'on_open' | 'on_open_and_commit' | 'manual';

/** How a repo's review check concludes — advisory (never blocks) or blocking. */
export type ReviewCheckMode = 'advisory' | 'blocking';

export interface Org {
  id: string;
  name: string;
  login: string;
}

// ── Workspaces / membership ──────────────────────────────────────────────────

export type Role = 'owner' | 'member' | 'viewer';

/** A workspace the current user belongs to, with their role in it. */
export interface Workspace {
  id: string;
  name: string;
  githubLogin: string | null;
  createdAt: string;
  role: Role;
}

export interface WorkspaceMember {
  githubUserId: number;
  githubLogin: string;
  email: string | null;
  role: Role;
  joinedAt: string;
}

export type InviteKind = 'email' | 'link';

export interface Invite {
  id: string;
  role: Role;
  kind: InviteKind;
  invitedEmail: string | null;
  token: string;
  status: string;
  maxUses: number | null;
  usedCount: number;
  expiresAt: string | null;
  createdAt: string;
}

/** A pending invite addressed to the current user — an incoming invitation. */
export interface ReceivedInvite {
  token: string;
  role: Role;
  orgId: string;
  orgName: string;
  expiresAt: string | null;
  createdAt: string;
}

/** What the accept page shows before you accept. */
export interface InvitePreview {
  orgId: string;
  orgName: string;
  role: Role;
  kind: InviteKind;
  /** Who sent it (absent from an older API, null when they've left). */
  invitedBy?: string | null;
  /** Already a member of that workspace. */
  alreadyMember?: boolean;
  /** An email invite for an address this GitHub account hasn't verified. */
  emailMismatch?: boolean;
}
