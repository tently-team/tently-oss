/**
 * The ports the reviewer's tools run over — this package's OWN interfaces,
 * mirroring what the Python tools call (`DecisionStore.search_similar`,
 * `GraphClient.impact_zone`, a filesystem read). They are intentionally NOT
 * this monorepo's `@repo/core` ports: reviewer-2 is standalone. Thin adapter classes
 * (outside this package) implement these over the host's concrete services.
 *
 * Keeping the interfaces here is also what lets tests drive the tools with plain
 * in-memory fakes and no I/O.
 */

/** One decision returned by a semantic search — mirrors the Python tool's result rows. */
export interface DecisionSearchResult {
  id: string;
  title: string;
  /** Where the decision is documented (path/URL); may be empty. */
  source: string;
  /** Trust/kind label surfaced to the agent (adapter-defined vocabulary). */
  tier: string;
  /** Decision text (rationale/body), truncated by the tool before display. */
  body: string;
  /** Distance score — smaller is more similar (mirrors the Python contract). */
  distance: number;
}

/** Semantic search over the decision store — mirrors `DecisionStore.search_similar`. */
export interface DecisionStorePort {
  searchSimilar(
    query: string,
    opts?: { k?: number; tier?: string },
  ): Promise<DecisionSearchResult[]>;
  /**
   * Every active decision for the repo, when the store can list them. Lets a
   * {@link DecisionRankerPort} score the whole store instead of an embedding
   * shortlist, which misses abstractly worded decisions.
   */
  listAll?(opts?: { limit?: number }): Promise<DecisionSearchResult[]>;
}

/** How one decision scores against a pull request, each in [0,1]. */
export interface DecisionScore {
  /** The decision governs something this PR changes. */
  relevance: number;
  /** The PR does what the decision forbids, or stops doing what it requires. */
  contradicts: number;
}

/**
 * Scores candidate decisions against a pull request so the reviewer checks the
 * right ones. It only chooses what the agent is shown; it never files or drops a
 * finding (the agent judges every decision it is shown).
 */
export interface DecisionRankerPort {
  score(input: {
    prTitle?: string;
    prDescription?: string;
    diff: string;
    decisions: DecisionSearchResult[];
  }): Promise<Map<string, DecisionScore>>;
}

/** A node in the code graph's impact zone — mirrors the Python graph node dump. */
export interface ImpactNode {
  /** Stable graph id when available. */
  uid?: string;
  name: string;
  /** Function | Method | Class | … (resolver-defined). */
  kind?: string;
  /** Repo-relative path. */
  filePath?: string;
  /** 1 = direct, 2 = one hop out, … (neighbors only). */
  depth?: number;
  /** Edge kind (CALLS, IMPORTS, …) when reported. */
  relationType?: string;
}

/** The structural blast radius of a set of changed paths — mirrors `ImpactZone`. */
export interface ImpactZone {
  /** Nodes located in the changed paths themselves. */
  changed: ImpactNode[];
  /** Their call-graph neighbors out to the requested hop count. */
  neighbors: ImpactNode[];
  /** Distinct files spanned by `changed` + `neighbors`. */
  fileCount: number;
}

/** Call-graph impact queries — mirrors `GraphClient.impact_zone(paths, hops)`. */
/** Where a symbol is defined in the code after the PR. */
export interface SymbolLocation {
  name: string;
  kind?: string;
  /** Repo-relative path. */
  filePath: string;
  /** 1-based, inclusive. */
  startLine: number;
  endLine: number;
}

export interface CodeGraphPort {
  impactZone(paths: string[], hops: number): Promise<ImpactZone>;
  /**
   * Definitions of `name` (exact match), optionally only in `filePath`. Optional:
   * without it `read_symbol` finds the declaration in the file text.
   */
  locate?(name: string, filePath?: string): Promise<SymbolLocation[]>;
}

/** Raw file content from the checked-out repo — the slicing/caps live in the tool. */
export interface WorkspaceFile {
  exists: boolean;
  /** Full file text when `exists` and readable. */
  text?: string;
  /** True when the file exists but isn't valid UTF-8 text. */
  binary?: boolean;
}

/**
 * Read-only access to the checked-out repository — mirrors what the Python
 * `ReadFileContextTool` needs (it read from disk directly; here the read is
 * injected so the package stays pure). The implementation is responsible for
 * sandboxing (refusing paths that escape the repo root).
 */
/** One matching line from {@link WorkspacePort.grep}. */
export interface WorkspaceHit {
  /** Repo-relative path. */
  path: string;
  /** 1-based line number. */
  line: number;
  text: string;
}

export interface WorkspacePort {
  /**
   * Read a file in the checkout. `old: true` reads it as it was before the PR (at
   * the merge-base): `{ exists: false }` only when the file was not there, and a
   * throw when the old version could not be read (no history, a failed fetch), so
   * a tool never calls a file new because a read failed.
   */
  readFile(path: string, opts?: { old?: boolean }): Promise<WorkspaceFile>;
  /**
   * Search the checkout's files line by line for a regex. Optional; the reviewer
   * uses it for harness-side checks (removed names still in use), never as a tool.
   */
  grep?(query: { pattern: string; maxResults?: number }): Promise<WorkspaceHit[]>;
}
