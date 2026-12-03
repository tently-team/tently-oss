import type {
  Finding,
  FindingCategory,
  FindingFeedbackSignal,
  FindingOutcomes,
  FindingSeverity,
  FindingState,
  PrSummary,
  StoredFinding,
} from './schema.js';

/**
 * FindingRepository — persistence for the findings the reviewer posts and the
 * feedback reviewers give back (which calibrates per-org confidence, §2.6).
 *
 * Declared in `core`, implemented in `db`. Org-scoped: `orgId` first, RLS is the
 * backstop. `Finding` (from schema.ts) is the model's output; a `StoredFinding`
 * adds the server-assigned identity + lifecycle the DB row owns. The lifecycle
 * (`FindingState`), reaction (`FindingFeedbackSignal`), and stored shape are all
 * defined zod-first in `schema.ts` and re-used here.
 */

export interface CreateFindingArgs {
  orgId: string;
  repoId: string;
  prNumber: number;
  commitSha: string;
  finding: Finding;
  /** GitHub login of the PR author, when known at review time. Persisted for the dashboard. */
  author?: string | null;
  /** Title of the PR under review, when known. Persisted for the dashboard. */
  prTitle?: string | null;
}

/**
 * Org-wide (optionally repo-/state-filtered) finding listing for the dashboard's
 * history view. Keyset-paginated by `(updatedAt, id)` so the cursor is stable
 * under concurrent writes.
 */
export interface FindingListQuery {
  orgId: string;
  /** Restrict to one repo; omit for an org-wide list. */
  repoId?: string;
  /** Restrict to these lifecycle states. */
  states?: FindingState[];
  /** Restrict to these categories (REGRESSION/DRIFT). */
  categories?: FindingCategory[];
  /** Restrict to these severities. */
  severities?: FindingSeverity[];
  /** Restrict to findings citing this decision. */
  decisionId?: string;
  /** Case-insensitive substring match against the finding title or body. */
  query?: string;
  /** Page size (impl clamps to a sane max). */
  limit?: number;
  /** Opaque cursor from a previous page's `nextCursor`. */
  cursor?: string;
}

export interface FindingListResult {
  items: StoredFinding[];
  /** Present when another page follows; pass back as `cursor`. */
  nextCursor?: string;
}

/**
 * Filters for a state-count aggregate — the same repo/category/text filters as
 * the list, minus the state filter and pagination (counts every state bucket).
 * Powers the dashboard tab badges over the whole filtered set.
 */
export interface FindingCountQuery {
  orgId: string;
  repoId?: string;
  categories?: FindingCategory[];
  severities?: FindingSeverity[];
  /** Restrict to findings citing this decision. */
  decisionId?: string;
  query?: string;
}

/** Row count per lifecycle state, matching the count query's filters. */
export type FindingStateCounts = Record<FindingState, number>;

/** How much a decision is being enforced: findings that cite it, and the latest. */
export interface DecisionImpact {
  /** Total findings citing this decision (any state). */
  findings: number;
  /** When the most recent citing finding was created, or null if never cited. */
  lastCitedAt: Date | null;
}

/**
 * Which PRs to include by their derived status: `open` = needs attention (open
 * findings, or a failed last review), `clear` = doesn't, `all`.
 */
export type PrAttention = 'open' | 'clear' | 'all';

/**
 * PR-centric listing for the dashboard: one row per `(repoId, prNumber)` that
 * Tently reviewed (any run in the review ledger, clean or failed) or posted a
 * finding on, with its last review left-joined to its findings. Shares the list's
 * repo/category/text filters (a category filter keeps only PRs with a finding in
 * it); `attention` narrows to PRs that need attention (`open`) or don't
 * (`clear`). Keyset-paginated by `(latestActivityAt, prNumber, repoId)` — the
 * same descending order the query sorts on. Runs of a repo deleted from the
 * workspace don't surface (the ledger outlives repos; their findings don't).
 *
 * The text `query` matches the PR title / author (PR altitude), not the finding
 * body — the flat findings list is where body search lives.
 */
export interface PrListQuery {
  orgId: string;
  /** Restrict to one repo; omit for an org-wide list. */
  repoId?: string;
  /** Restrict by derived status; defaults to `all`. */
  attention?: PrAttention;
  /** Restrict to PRs that have at least one finding in these categories. */
  categories?: FindingCategory[];
  /** Case-insensitive substring match against the PR title or author. */
  query?: string;
  /** Page size (impl clamps to a sane max). */
  limit?: number;
  /** Opaque cursor from a previous page's `nextCursor`. */
  cursor?: string;
}

export interface PrListResult {
  items: PrSummary[];
  /** Present when another page follows; pass back as `cursor`. */
  nextCursor?: string;
}

/** Filters for the PR attention-count aggregate — the list's filters minus `attention`/pagination. */
export interface PrCountQuery {
  orgId: string;
  repoId?: string;
  categories?: FindingCategory[];
  query?: string;
}

/** PR tallies by derived status; `all` is the total matching the filters. */
export interface PrAttentionCounts {
  open: number;
  clear: number;
  all: number;
}

/** A single PR's summary plus every finding on it, in creation order. */
export interface PrDetail {
  summary: PrSummary;
  findings: StoredFinding[];
}

export interface FindingRepository {
  create(args: CreateFindingArgs): Promise<StoredFinding>;
  findById(orgId: string, id: string): Promise<StoredFinding | null>;
  /**
   * Find a posted finding by the GitHub review-comment id it was posted as, so a
   * reviewer's reply command (`/tently accept|…`) can correlate back to the
   * finding it targets. Org-scoped; returns null when no finding carries that id.
   */
  findByGithubCommentId(orgId: string, githubCommentId: string): Promise<StoredFinding | null>;
  listByPr(orgId: string, repoId: string, prNumber: number): Promise<StoredFinding[]>;
  /** Org-wide dashboard listing, optionally filtered by repo/state/category/text, keyset-paginated. */
  list(query: FindingListQuery): Promise<FindingListResult>;
  /** Count findings per state under the given repo/category/text filters (all states). */
  countByState(query: FindingCountQuery): Promise<FindingStateCounts>;
  /** How many findings cite a decision, and when it was most recently cited. */
  decisionImpact(orgId: string, decisionId: string): Promise<DecisionImpact>;
  /**
   * PR-centric listing: one row per reviewed `(repoId, prNumber)` — its last
   * review run plus its findings' per-state counts, worst open severity, and
   * derived attention status. Keyset-paginated by `(latestActivityAt, prNumber)`.
   */
  listPrs(query: PrListQuery): Promise<PrListResult>;
  /** Count PRs by derived status under the given repo/category/text filters. */
  countPrsByAttention(query: PrCountQuery): Promise<PrAttentionCounts>;
  /**
   * One PR's summary (with its last review) plus all its findings; null when the
   * org has neither a review run nor a finding for it.
   */
  getPr(orgId: string, repoId: string, prNumber: number): Promise<PrDetail | null>;
  /** Attach the GitHub comment id after posting. */
  setGithubCommentId(orgId: string, id: string, githubCommentId: string): Promise<void>;
  /** Move a finding through its lifecycle (resolve/dismiss). */
  setState(orgId: string, id: string, state: FindingState): Promise<void>;
  /**
   * Move many findings to one state at once (the dashboard's bulk resolve /
   * dismiss). Ids outside the org are ignored; returns how many changed.
   */
  setStateMany(orgId: string, ids: string[], state: FindingState): Promise<number>;
  /**
   * Record reviewer feedback on a finding. Returns the updated finding. The
   * implementation also folds the signal into the linked decision's accept-rate
   * when the finding cites one (drift).
   */
  recordFeedback(
    orgId: string,
    id: string,
    signal: FindingFeedbackSignal,
    actor: string,
  ): Promise<StoredFinding>;
  /**
   * What became of the findings raised (optionally in one repo, optionally since
   * a time): how many there were, how many were resolved, and the reviewers'
   * 👍/👎 verdicts — the workspace accept rate, over every finding rather than a
   * loaded page.
   */
  outcomes(query: FindingOutcomesQuery): Promise<FindingOutcomes>;
}

/** Filters for {@link FindingRepository.outcomes}. */
export interface FindingOutcomesQuery {
  orgId: string;
  repoId?: string;
  /** Only findings created at or after this time; omitted = all time. */
  since?: Date;
}
