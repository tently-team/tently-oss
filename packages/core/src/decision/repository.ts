import type {
  CreateDecisionInput,
  Decision,
  DecisionEnforcement,
  DecisionStatus,
  UpdateDecisionInput,
} from './schema.js';

/**
 * DecisionRepository — the data-access seam for decisions.
 *
 * Declared in `core`, implemented in `db`. Every method is org-scoped (and
 * usually repo-scoped): the `orgId` is the first argument and RLS is the
 * fail-closed backstop. Embeddings are supplied by the caller (the embedding
 * model lives outside `core`), so the repository takes/returns raw vectors and
 * never computes them.
 */

/** A decision plus its optional embedding vector. Embeddings are opaque here. */
export interface DecisionWithEmbedding {
  decision: Decision;
  embedding: number[] | null;
}

export interface CreateDecisionArgs {
  orgId: string;
  repoId: string;
  input: CreateDecisionInput;
  /** Embedding of the decision text, if computed by the caller. */
  embedding?: number[] | null;
}

/**
 * Hybrid search query: vector similarity ∩ scope-path match ∩ status filter,
 * answered in one SQL query. All filters are optional; omitting `queryEmbedding`
 * falls back to metadata-only filtering.
 */
export interface DecisionSearchQuery {
  orgId: string;
  /**
   * Restrict the search to one repo. Omit for an org-wide search across every
   * repo in the org — the shape the MCP write-time gate uses (`search_decisions`
   * sends no repo). The reviewer's `search_decisions` still passes a repoId to
   * scope to the PR's repo; both are supported.
   */
  repoId?: string;
  /** Query embedding for vector similarity; when absent, no vector ranking. */
  queryEmbedding?: number[];
  /**
   * Changed/relevant file paths. A decision matches when one of these paths is
   * inside its scope: an includePath matches that path and no excludePath does.
   * A decision with no includePaths is unscoped (repo-wide) and matches any paths.
   */
  paths?: string[];
  /** Restrict to these statuses. Defaults to ACTIVE only. */
  statuses?: DecisionStatus[];
  limit?: number;
}

export interface DecisionSearchHit {
  decision: Decision;
  /** Cosine similarity in [0,1] when a query embedding was given, else null. */
  similarity: number | null;
}

/** How a reviewer responded to a finding, feeding the decision's accept-rate signal. */
export type DecisionFeedback = 'accept' | 'dismiss' | 'override' | 'flag';

/**
 * Org-wide (optionally repo-/status-filtered) decision listing for the
 * dashboard's curation view. Keyset-paginated by `(updatedAt, id)` so the cursor
 * is stable under concurrent writes.
 */
export interface DecisionListQuery {
  orgId: string;
  /** Restrict to one repo; omit for an org-wide list. */
  repoId?: string;
  /** Restrict to these statuses. */
  statuses?: DecisionStatus[];
  /** Restrict to these enforcement levels (BLOCKING/ADVISORY). */
  enforcements?: DecisionEnforcement[];
  /** Case-insensitive substring match against title or rationale. */
  query?: string;
  /** Page size (impl clamps to a sane max). */
  limit?: number;
  /** Opaque cursor from a previous page's `nextCursor`. */
  cursor?: string;
}

export interface DecisionListResult {
  items: Decision[];
  /** Present when another page follows; pass back as `cursor`. */
  nextCursor?: string;
}

/**
 * Filters for a status-count aggregate — the same repo/enforcement/text filters
 * as the list, minus the status filter and pagination (counts every status
 * bucket). Powers the dashboard tab badges, which must reflect the whole filtered
 * set, not just the loaded page.
 */
export interface DecisionCountQuery {
  orgId: string;
  repoId?: string;
  enforcements?: DecisionEnforcement[];
  query?: string;
}

/** Row count per lifecycle status, matching the count query's filters. */
export type DecisionStatusCounts = Record<DecisionStatus, number>;

/** Exact-title dedupe lookup — see `DecisionRepository.findByNormalizedTitles`. */
export interface DecisionTitleLookup {
  orgId: string;
  repoId: string;
  /** Already normalized by the caller (`normalizeTitle`); empty strings are ignored. */
  normalizedTitles: string[];
  /** Restrict to these statuses. Defaults to ACTIVE + PROPOSED (what dedupe guards). */
  statuses?: DecisionStatus[];
}

/** The identity of a decision an exact-title lookup matched. */
export interface DecisionTitleMatch {
  id: string;
  title: string;
}

export interface DecisionRepository {
  create(args: CreateDecisionArgs): Promise<Decision>;
  findById(orgId: string, id: string): Promise<Decision | null>;
  listByRepo(orgId: string, repoId: string, statuses?: DecisionStatus[]): Promise<Decision[]>;
  /** Org-wide dashboard listing, optionally filtered by repo/status/enforcement/text, keyset-paginated. */
  list(query: DecisionListQuery): Promise<DecisionListResult>;
  /** Count decisions per status under the given repo/enforcement/text filters (all statuses). */
  countByStatus(query: DecisionCountQuery): Promise<DecisionStatusCounts>;
  update(orgId: string, id: string, patch: UpdateDecisionInput): Promise<Decision>;

  /**
   * Hard-delete a decision, detaching the lineage pointers on either side.
   * Irreversible — `ARCHIVED` is the normal retire path.
   */
  remove(orgId: string, id: string): Promise<void>;

  /**
   * The decisions in `repoId` whose **normalized** title is one of
   * `normalizedTitles` — the embedder-free half of dedupe, so an exact repeat is
   * caught deterministically even when the embedder is a no-op and vector recall
   * ranks arbitrarily. Normalization must mirror `normalizeTitle` in
   * `decision/dedupe.ts`: lowercased, runs of non-alphanumerics collapsed to a
   * single space, trimmed. Only the fields dedupe reports are returned.
   */
  findByNormalizedTitles(args: DecisionTitleLookup): Promise<DecisionTitleMatch[]>;

  /** Hybrid search in one query. */
  search(query: DecisionSearchQuery): Promise<DecisionSearchHit[]>;

  /**
   * Supersede `id` with a new decision, preserving lineage: the old row goes
   * SUPERSEDED with `supersededById` set, the new row carries `supersedesId` and
   * `version = old.version + 1`. Returns the new decision.
   */
  supersede(args: CreateDecisionArgs & { supersedesId: string }): Promise<Decision>;

  /** Record reviewer feedback, updating accept-rate / reinforcement signals. */
  recordFeedback(orgId: string, id: string, feedback: DecisionFeedback): Promise<Decision>;

  /**
   * Decisions changed at or after `since` (exclusive of the cursor row), for MCP
   * mirror sync. Ordered by (updatedAt, id) so the cursor is stable.
   */
  changesSince(
    orgId: string,
    repoId: string,
    since: Date | null,
    limit?: number,
  ): Promise<Decision[]>;
}
