/**
 * The ports the reviewer agent's tools are built on.
 *
 * The agent (in `@repo/reviewer`, a single AI SDK `generateText` tool loop over
 * an injected model) is pure. Its tools are thin wrappers over these interfaces,
 * whose concrete implementations are injected by the worker. Keeping the ports
 * here is what lets `bench` replay the exact reviewer against fixtures.
 *
 * Tool → port map:
 *   find_impact_zone   → `CodeGraph`            (codegraph/types.ts)
 *   read_file / grep   → `WorkspaceReader`      (this file)
 *   search_decisions   → `DecisionRepository`   (decision/repository.ts)
 *   report_finding     → the loop collects `Finding`s (finding/schema.ts)
 *
 * Source is ephemeral (CLAUDE.md §6): a `WorkspaceReader` is backed by a
 * short-lived clone in a sandbox and is never persisted.
 */

/** A single grep match. */
export interface GrepHit {
  /** Repo-relative path. */
  path: string;
  /** 1-based line number. */
  line: number;
  /** The matching line's text. */
  text: string;
}

export interface GrepQuery {
  /** Regex or literal pattern (implementation decides; document per adapter). */
  pattern: string;
  /** Restrict to these path globs (glob syntax per adapter), e.g. TypeScript sources only. */
  pathGlobs?: string[];
  /** Cap results so a hot symbol doesn't flood the agent. */
  maxResults?: number;
}

export interface ReadRange {
  /** 1-based, inclusive. */
  startLine: number;
  /** 1-based, inclusive. */
  endLine: number;
}

/**
 * Read-only access to the checked-out repository under review. `grep` exists
 * specifically so the agent can corroborate a low/zero `CodeGraph.impact`
 * result before concluding "no blast radius" — the
 * graph is evidence, grep is a cross-check.
 */
export interface WorkspaceReader {
  /** Read a file, or a line range of it. Throws if the path is outside the workspace. */
  readFile(path: string, range?: ReadRange): Promise<string>;
  /** Search the workspace for a pattern. */
  grep(query: GrepQuery): Promise<GrepHit[]>;
  /**
   * Read a file as it was at a commit (the review's merge-base), so the old version
   * of a changed file can be compared with the new one. Null when the file did not
   * exist there; throws when it could not be read, so a failed read is never
   * mistaken for a new file. Optional: a reader without history leaves it out.
   */
  readFileAt?(ref: string, path: string): Promise<string | null>;
}
