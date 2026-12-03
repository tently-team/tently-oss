/**
 * Query-key factory for the dashboard's React Query cache.
 *
 * Every key starts with the data mode (`live` | `demo`) so switching sessions
 * can never bleed one mode's cache into the other, and so "invalidate all live
 * data" is a one-liner. List keys nest under a stable prefix
 * (`[mode, 'decisions']`) so mutations can patch/invalidate every scoped
 * variant of a list with a single prefix match.
 */

export type DataMode = 'live' | 'demo';

/** The repo scope a list is loaded for: a repo id, or org-wide. */
export type RepoScope = string | 'all';

/**
 * A normalized filter signature that keys a list/count cache entry. Arrays are
 * pre-sorted by the caller so equal filters always hash to the same key
 * (React Query hashes by value). An empty object = no filters.
 */
export type FilterKey = Record<string, unknown>;

export const qk = {
  /** Everything cached for a mode — used when signing out. */
  mode: (mode: DataMode) => [mode] as const,

  /** The repos list is cached per active workspace, so its key carries `orgId`
   * (defaulting to '' pre-session). Every reader/writer MUST pass the same orgId
   * or it lands on a phantom entry `useRepos` never reads. */
  repos: (mode: DataMode, orgId?: string) => [mode, 'repos', orgId ?? ''] as const,

  /** Prefix matching every scoped decisions list (any filter). */
  decisionLists: (mode: DataMode) => [mode, 'decisions'] as const,
  decisions: (mode: DataMode, scope: RepoScope, filters: FilterKey = {}) =>
    [mode, 'decisions', scope, filters] as const,
  /** Prefix matching every decisions count query. */
  decisionCountLists: (mode: DataMode) => [mode, 'decision-counts'] as const,
  decisionCounts: (mode: DataMode, scope: RepoScope, filters: FilterKey = {}) =>
    [mode, 'decision-counts', scope, filters] as const,
  /** A single decision fetched by id (deep links, cited decisions). */
  decision: (mode: DataMode, id: string) => [mode, 'decision', id] as const,
  /** A decision's enforcement impact (findings that cite it). */
  decisionImpact: (mode: DataMode, id: string) => [mode, 'decision-impact', id] as const,
  /** All ACTIVE decisions for a repo (scope matching + PR provenance). */
  repoActiveDecisions: (mode: DataMode, repoId: string) =>
    [mode, 'repo-active-decisions', repoId] as const,
  /** Prefix matching every repo's active-decisions entry — curation refreshes them. */
  repoActiveDecisionLists: (mode: DataMode) => [mode, 'repo-active-decisions'] as const,
  /** One decision's history (its audit events), newest first. */
  decisionHistory: (mode: DataMode, id: string) => [mode, 'decision-history', id] as const,

  /** Prefix matching every scoped findings list (any filter). */
  findingLists: (mode: DataMode) => [mode, 'findings'] as const,
  findings: (mode: DataMode, scope: RepoScope, filters: FilterKey = {}) =>
    [mode, 'findings', scope, filters] as const,
  /** Prefix matching every findings count query. */
  findingCountLists: (mode: DataMode) => [mode, 'finding-counts'] as const,
  findingCounts: (mode: DataMode, scope: RepoScope, filters: FilterKey = {}) =>
    [mode, 'finding-counts', scope, filters] as const,
  /** A single finding fetched by id (deep links). */
  finding: (mode: DataMode, id: string) => [mode, 'finding', id] as const,
  /** Findings raised / resolved / voted, workspace-wide, all time or the last N days. */
  findingOutcomes: (mode: DataMode, orgId: string | undefined, days: number | 'all') =>
    [mode, 'finding-outcomes', orgId ?? '', days] as const,

  /** Prefix matching every scoped PR list (any filter). */
  prLists: (mode: DataMode) => [mode, 'prs'] as const,
  prs: (mode: DataMode, scope: RepoScope, filters: FilterKey = {}) =>
    [mode, 'prs', scope, filters] as const,
  /** Prefix matching every PR count query. */
  prCountLists: (mode: DataMode) => [mode, 'pr-counts'] as const,
  prCounts: (mode: DataMode, scope: RepoScope, filters: FilterKey = {}) =>
    [mode, 'pr-counts', scope, filters] as const,
  /** A single PR fetched by (repoId, prNumber) — the detail view. */
  pr: (mode: DataMode, repoId: string, prNumber: number) => [mode, 'pr', repoId, prNumber] as const,
  /** Prefix matching every PR detail entry (finding verbs patch them all). */
  prDetails: (mode: DataMode) => [mode, 'pr'] as const,
  /** A PR's changed-file diff, fetched live from GitHub (not persisted). */
  prDiff: (mode: DataMode, repoId: string, prNumber: number) =>
    [mode, 'pr-diff', repoId, prNumber] as const,

  apiKeys: (mode: DataMode) => [mode, 'api-keys'] as const,
  /** The active workspace's bring-your-own model key status (keyed per workspace). */
  llmKey: (mode: DataMode, orgId?: string) => [mode, 'llm-key', orgId ?? ''] as const,
  repoDefaults: (mode: DataMode, orgId?: string) => [mode, 'repo-defaults', orgId ?? ''] as const,

  /** The Usage page summary for one window, per workspace and repo scope. */
  usage: (mode: DataMode, orgId: string | undefined, days: number, scope: RepoScope = 'all') =>
    [mode, 'usage', orgId ?? '', scope, days] as const,
  /** Prefixes matching every Usage summary / PR table entry (any workspace, scope, window). */
  usageLists: (mode: DataMode) => [mode, 'usage'] as const,
  usagePrLists: (mode: DataMode) => [mode, 'usage-prs'] as const,
  /** The Usage page's PR table (an infinite list), per workspace, repo scope and window. */
  usagePrs: (mode: DataMode, orgId: string | undefined, days: number, scope: RepoScope = 'all') =>
    [mode, 'usage-prs', orgId ?? '', scope, days] as const,

  /** GitHub App onboarding data — live-only by nature. */
  githubRepos: () => ['live', 'github-repos'] as const,
  githubApp: () => ['live', 'github-app'] as const,
  /** A repo's branch names (the review-branch picker). */
  repoBranches: (mode: DataMode, repoId: string) => [mode, 'repo-branches', repoId] as const,
  /** A single commit resolved to its subject (last-indexed-commit link). */
  repoCommit: (mode: DataMode, repoId: string, sha: string) =>
    [mode, 'repo-commit', repoId, sha] as const,
};
