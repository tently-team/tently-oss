import { z } from 'zod';

/**
 * CodeGraph — the port over a code knowledge graph (call graph + symbol index).
 *
 * Declared in `core`, implemented in `@repo/codegraph` (the CodeGraph SDK; a
 * secondary resolver such as tsserver/SCIP is possible behind the same port).
 * The reviewer agent uses it to answer "who is affected if this changes?".
 *
 * IMPORTANT — treat every result as *evidence, not ground truth*. Static call
 * graphs silently miss real callers: an empty
 * `impacted` list is NOT proof that a symbol has no callers. `epistemic` carries
 * the resolver's own self-assessment, and the reviewer is expected to
 * corroborate a low/zero result (grep + read) before concluding "no blast
 * radius". This is why nothing here is deterministic — it can't be.
 *
 * Pure types only: no I/O, no provider specifics. Return shapes below are
 * zod-first (CLAUDE.md §2): a schema is defined once and the TS type is
 * inferred from it, so a shape drift between adapter and consumer fails a
 * `.parse()` loudly instead of silently type-checking.
 */

/** A symbol (function, method, class, type) located in the graph. */
export const graphSymbolSchema = z.object({
  /** Stable graph id, e.g. `Function:packages/db/src/client.ts:withOrgScope`. */
  uid: z.string(),
  name: z.string(),
  /** Function | Method | Class | Interface | Type | … (resolver-defined). */
  kind: z.string(),
  /** Repo-relative path. */
  filePath: z.string(),
  startLine: z.number().optional(),
  endLine: z.number().optional(),
});
export type GraphSymbol = z.infer<typeof graphSymbolSchema>;

/** One symbol impacted by changing the target, with distance and edge confidence. */
export const impactedSymbolSchema = z.object({
  symbol: graphSymbolSchema,
  /** 1 = direct caller/dependency, 2 = one hop further out, … */
  depth: z.number(),
  /** Resolver confidence in this edge, [0,1], when reported. */
  confidence: z.number().optional(),
  /**
   * The kind of edge, e.g. `CALLS` (a call site — regression-relevant) or
   * `IMPORTS` (a module-level dependency). Lets the agent weight a call site
   * above a bare import.
   */
  relationType: z.string().optional(),
});
export type ImpactedSymbol = z.infer<typeof impactedSymbolSchema>;

/** Coarse blast-radius risk, as classified by the resolver. */
export type ImpactRisk = 'LOW' | 'MEDIUM' | 'HIGH';

/**
 * The resolver's self-assessment of a result's completeness:
 * - `EXACT`      — the resolver believes it found everything.
 * - `APPROXIMATE`— known to be partial (e.g. dynamic dispatch it can't follow).
 * - `UNKNOWN`    — no assessment available.
 * Even `EXACT` is not a guarantee (§4.1a); it lowers, not removes, the need to
 * corroborate.
 */
export type Epistemic = 'EXACT' | 'APPROXIMATE' | 'UNKNOWN';

/** Blast radius of changing a symbol. */
export interface ImpactResult {
  target: GraphSymbol;
  /** `upstream` = callers/dependants (the regression-relevant direction). */
  direction: 'upstream' | 'downstream';
  /** Impacted symbols, typically grouped by ascending `depth`. May be empty. */
  impacted: ImpactedSymbol[];
  risk: ImpactRisk;
  epistemic: Epistemic;
  /**
   * Human-readable reasons the result may be *incomplete* — e.g. "callers that
   * bind via an interface / dynamic dispatch are not traced". Surfaced straight
   * to the agent so it knows when to corroborate harder. Empty when the resolver
   * reports none (which is still not a guarantee — §4.1a).
   */
  boundaries: string[];
}

/**
 * How a diff touched a symbol. (Domain vocabulary for the planned diff→symbol
 * mapping; see the `changedSymbols` note on `CodeGraph`.)
 */
export type ChangeKind = 'ADDED' | 'MODIFIED' | 'REMOVED';

/** A symbol touched by a diff, from mapping hunks onto the graph. */
export interface ChangedSymbol {
  symbol: GraphSymbol;
  changeKind: ChangeKind;
}

/**
 * Locate the target symbol. Prefer `uid` (zero-ambiguity); otherwise `name`
 * disambiguated by `filePath`/`kind` — bare names collide in a real repo.
 */
export interface ImpactQuery {
  uid?: string;
  name?: string;
  filePath?: string;
  kind?: string;
  /** Callers (`upstream`, default) or dependencies (`downstream`). */
  direction?: 'upstream' | 'downstream';
  /** Max relationship depth to traverse. */
  maxDepth?: number;
}

/**
 * Symbols touched between `baseRef` and the working tree, plus the execution
 * flows ("processes") they participate in. The backing for a diff-aware
 * pre-review pass — cheaper than calling `impact` per changed symbol when the
 * resolver can report the diff→symbol mapping itself.
 *
 * `exported` flags a symbol whose change can affect consumers outside this
 * repo (a public package export) — treat it as a coarse signal, not a
 * guarantee either way (§4.1a evidence-not-truth caveat applies here too).
 */
export const changedSymbolsResultSchema = z.object({
  changedSymbols: z.array(
    z.object({
      symbol: graphSymbolSchema,
      changeKind: z.enum(['ADDED', 'MODIFIED', 'REMOVED']),
      exported: z.boolean(),
    }),
  ),
  affectedProcesses: z.array(
    z.object({
      name: z.string(),
      risk: z.enum(['LOW', 'MEDIUM', 'HIGH']).optional(),
    }),
  ),
  risk: z.enum(['LOW', 'MEDIUM', 'HIGH']),
  /** Set when the payload was cut to a cap — see the adapter's truncation constants. */
  truncated: z.boolean().default(false),
});
export type ChangedSymbolsResult = z.infer<typeof changedSymbolsResultSchema>;

/**
 * The 360° view of one symbol: direct callers, direct callees, and the
 * execution flows it participates in. Cheaper than `impact` when the agent
 * wants "what touches this" without a multi-depth BFS.
 */
export const symbolContextResultSchema = z.object({
  target: graphSymbolSchema,
  callers: z.array(impactedSymbolSchema),
  callees: z.array(impactedSymbolSchema),
  processes: z.array(z.object({ name: z.string() })),
  truncated: z.boolean().default(false),
});
export type SymbolContextResult = z.infer<typeof symbolContextResultSchema>;

/**
 * The shortest directed path between two symbols over call (and containment)
 * edges — "how does A reach B?" in one query instead of several manual
 * `impact`/`symbolContext` hops. `found: false` means no path was located
 * within the resolver's traversal bound, not that no relationship exists
 * (§4.1a — a `false` here is still evidence, not proof of independence).
 */
export const traceResultSchema = z.object({
  found: z.boolean(),
  /** Ordered path from the source symbol to the target symbol, inclusive. */
  hops: z.array(
    z.object({
      symbol: graphSymbolSchema,
      /** The edge type into this hop from the previous one; absent on the first hop. */
      relationType: z.string().optional(),
    }),
  ),
  truncated: z.boolean().default(false),
});
export type TraceResult = z.infer<typeof traceResultSchema>;

/**
 * Free-text search over the graph's symbols and execution flows — the
 * fallback when the agent doesn't have a precise `ImpactQuery` yet (no known
 * `uid`/`name`). Results are heterogeneous by design: a hit may be a whole
 * process (`process`/`summary`/`score`) or a standalone symbol (`symbol`).
 */
export const symbolSearchResultSchema = z.object({
  results: z.array(
    z.object({
      symbol: graphSymbolSchema.partial().optional(),
      process: z.string().optional(),
      score: z.number().optional(),
      summary: z.string().optional(),
    }),
  ),
  truncated: z.boolean().default(false),
});
export type SymbolSearchResult = z.infer<typeof symbolSearchResultSchema>;

export interface CodeGraph {
  /** Blast radius of a symbol — the backing for the `find_impact_zone` tool. */
  impact(query: ImpactQuery): Promise<ImpactResult>;

  /** Symbols changed since `baseRef`, and the processes they affect. */
  detectChanges(baseRef: string): Promise<ChangedSymbolsResult>;

  /** Direct callers/callees and process participation for one symbol. */
  symbolContext(query: ImpactQuery): Promise<SymbolContextResult>;

  /** Shortest directed path from one symbol to another, if any. */
  trace(from: ImpactQuery, to: ImpactQuery): Promise<TraceResult>;

  /** Free-text search over symbols and execution flows. */
  search(query: string): Promise<SymbolSearchResult>;
}
