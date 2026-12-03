/**
 * `SdkCodeGraph` — the `CodeGraph` port (from `@repo/core`) backed by
 * [CodeGraph](https://github.com/colbymchenry/codegraph) (`@colbymchenry/codegraph`),
 * driven IN PROCESS through its Node SDK rather than a subprocess.
 *
 * ## Why this engine
 *
 * Measured head-to-head against GitNexus (the engine it replaced) on two real
 * repos, scoring depth-1
 * caller recall against an independent oracle (TypeScript LanguageService for
 * TS, Python `ast` for Python):
 *
 * | corpus                    | gitnexus 1.6.9 | codegraph 1.6.0 |
 * | ------------------------- | -------------- | --------------- |
 * | trpc/trpc (TS, 25 targets)| 51.6% recall   | **80.6%**       |
 * | fastapi (Python, 25)      | 45.9% recall   | **91.8%**       |
 * | index time (trpc)         | 18.3s          | **0.94s**       |
 *
 * It is also MIT licensed, where gitnexus is PolyForm-Noncommercial-1.0.0.
 *
 * ## Why the SDK and not the CLI
 *
 * A CLI engine needs a long-lived stdio server to get structured results. This
 * SDK runs in our own process: no subprocess, no MCP handshake, and `close()`
 * actually releases the database.
 *
 * The module is loaded LAZILY via `createRequire`, mirroring `ts-resolver.ts`'s
 * lazy compiler import. Two reasons: the platform bundle is ~292 MB and
 * carries the tree-sitter grammars, so a repo that never builds a graph should
 * never pay to load it; and the package is CommonJS while its shipped `.d.ts`
 * is written in ESM form, which NodeNext resolution refuses to reconcile — so
 * we require it at runtime and describe the surface we use with the local
 * structural interfaces below.
 *
 * ## Evidence, not truth
 *
 * Same caveat as every implementation of this port (see `@repo/core`'s
 * `CodeGraph` doc): results are heuristic. Edges come from tree-sitter plus a
 * name/import resolution pass, so `epistemic` is reported as `APPROXIMATE`
 * rather than claiming exactness, and consumers must corroborate before
 * concluding "no callers".
 */
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import type {
  ChangedSymbol,
  ChangedSymbolsResult,
  CodeGraph,
  Epistemic,
  GraphSymbol,
  ImpactQuery,
  ImpactResult,
  ImpactRisk,
  ImpactedSymbol,
  SymbolContextResult,
  SymbolSearchResult,
  TraceResult,
} from '@repo/core';
import {
  changedSymbolsResultSchema,
  symbolContextResultSchema,
  symbolSearchResultSchema,
  traceResultSchema,
} from '@repo/core';
import { CodeGraphError } from './errors.js';
import { SOURCE_FILE, type TsResolver, createTsResolver } from './ts-resolver.js';
import { unionTsCallers } from './union.js';

const execFileAsync = promisify(execFile);

/** Caps mirroring `parse-graph.ts` so both engines truncate alike. */
const DEFAULT_MAX_CONTEXT_ENTRIES = 30;
const DEFAULT_MAX_CHANGED_SYMBOLS = 100;
const DEFAULT_MAX_SEARCH_RESULTS = 20;
const DEFAULT_MAX_TRACE_HOPS = 50;
/** Cap on callers returned from one `impact` query. */
const DEFAULT_MAX_IMPACTED = 200;
/** Budget for the `git diff` that backs `detectChanges`. */
const GIT_TIMEOUT_MS = 30_000;

// ---------------------------------------------------------------------------
// The slice of the SDK surface we use, declared structurally (see module doc).
// ---------------------------------------------------------------------------

interface SdkNode {
  id: string;
  kind: string;
  name: string;
  qualifiedName: string;
  filePath: string;
  language: string;
  startLine: number;
  endLine: number;
  signature?: string;
  isExported?: boolean;
}

interface SdkEdge {
  source: string;
  target: string;
  kind: string;
  metadata?: Record<string, unknown>;
  line?: number;
}

interface SdkRef {
  node: SdkNode;
  edge: SdkEdge;
}

interface SdkInstance {
  close(): void;
  indexAll(options?: { signal?: AbortSignal }): Promise<unknown>;
  getNode(id: string): SdkNode | null;
  getNodesInFile(filePath: string): SdkNode[];
  getNodesByName(name: string): SdkNode[];
  searchNodes(query: string, options?: { limit?: number }): Array<{ node: SdkNode; score: number }>;
  getCallers(nodeId: string, maxDepth?: number): SdkRef[];
  getCallees(nodeId: string, maxDepth?: number): SdkRef[];
  findPath(
    fromId: string,
    toId: string,
    edgeKinds?: string[],
  ): Array<{ node: SdkNode; edge: SdkEdge | null }> | null;
  getDetectedFrameworks(): string[];
}

interface SdkStatic {
  init(projectRoot: string, options?: { index?: boolean }): Promise<SdkInstance>;
  open(projectRoot: string, options?: { sync?: boolean; readOnly?: boolean }): Promise<SdkInstance>;
  recreate(projectRoot: string): Promise<SdkInstance>;
  isInitialized(projectRoot: string): boolean;
}

/** Injectable for tests — the real loader `require`s the native bundle. */
export type SdkLoader = () => SdkStatic;

const defaultLoader: SdkLoader = () => {
  try {
    const require = createRequire(import.meta.url);
    const mod = require('@colbymchenry/codegraph') as {
      CodeGraph?: SdkStatic;
      default?: SdkStatic;
    };
    const sdk = mod.CodeGraph ?? mod.default;
    if (!sdk) throw new Error('module did not export a CodeGraph class');
    return sdk;
  } catch (err) {
    throw new CodeGraphError(
      `could not load @colbymchenry/codegraph (no native bundle for ${process.platform}-${process.arch}?): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
};

export interface SdkCodeGraphOptions {
  /** Working directory — the checked-out repo (ephemeral clone). */
  cwd: string;
  /** Override the SDK loader (tests inject a fake; no native bundle needed). */
  loader?: SdkLoader;
  /** Runs `git` for {@link SdkCodeGraph.detectChanges}. Injectable for tests. */
  runGit?: (args: string[], cwd: string) => Promise<string>;
  /**
   * The TypeScript secondary resolver unioned into `impact` and `detectChanges`
   * for `.ts`/`.tsx` targets. Defaults to one built lazily over `cwd`; `null`
   * turns it off (graph-only). Injectable for tests.
   */
  tsResolver?: TsResolver | null;
}

/** Files the TypeScript resolver covers — TypeScript and JavaScript. */
function isTsPath(filePath: string | undefined): filePath is string {
  return filePath !== undefined && SOURCE_FILE.test(filePath);
}

/** `Kind:filePath:name` — the uid shape the port's consumers already expect. */
function toGraphSymbol(node: SdkNode): GraphSymbol {
  return {
    uid: node.id,
    name: node.name,
    kind: node.kind,
    filePath: node.filePath,
    startLine: node.startLine,
    endLine: node.endLine,
  };
}

/** Only real code symbols are callers; `file` nodes ride along on `imports` edges. */
function isSymbolNode(node: SdkNode): boolean {
  return node.kind !== 'file' && node.kind !== 'import' && node.name.length > 0;
}

/** Coarse risk from the size of the blast radius — the engine reports none. */
function riskFor(count: number): ImpactRisk {
  if (count === 0) return 'LOW';
  if (count <= 5) return 'MEDIUM';
  return 'HIGH';
}

/** One changed file from a unified diff: its post-image path and changed lines. */
interface DiffFile {
  path: string;
  /** True for a file the diff creates (`new file mode`). */
  added: boolean;
  /** Inclusive `[start, end]` line ranges in the POST-image. */
  ranges: Array<[number, number]>;
}

/**
 * Parse `git diff --unified=0` into per-file changed line ranges. Pure, so the
 * bug-prone part is unit-tested without git.
 *
 * Only the post-image matters: a symbol counts as changed when lines git
 * rewrote in the NEW file fall inside it. A deleted file (`+++ /dev/null`) is
 * dropped, and a rename reports the new path because that is the one the graph
 * indexed. Body lines cannot be mistaken for headers — a source line starting
 * with `++` renders as `+++foo` with no space, while the header is `+++ b/…`.
 */
function parseUnifiedDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let current: DiffFile | null = null;
  let added = false;

  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      current = null;
      added = false;
      continue;
    }
    if (line.startsWith('new file mode')) {
      added = true;
      continue;
    }
    if (line.startsWith('+++ ')) {
      const target = line.slice(4).trim();
      if (target === '/dev/null') {
        current = null;
        continue;
      }
      current = {
        path: target.startsWith('b/') ? target.slice(2) : target,
        added,
        ranges: [],
      };
      files.push(current);
      continue;
    }
    if (current && line.startsWith('@@')) {
      const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!match) continue;
      const start = Number.parseInt(match[1] ?? '0', 10);
      const count = match[2] === undefined ? 1 : Number.parseInt(match[2], 10);
      // A pure deletion reports `+N,0`; it still touches the symbol at the seam.
      current.ranges.push([start, start + Math.max(count, 1) - 1]);
    }
  }
  return files;
}

/**
 * True when a symbol's line range overlaps any changed hunk — including a hunk
 * that edits one line deep inside a long function, which is the common shape of
 * a behavioural change.
 */
function intersectsAny(node: SdkNode, ranges: Array<[number, number]>): boolean {
  // No parsed hunks (a mode- or permission-only change): keep the file's
  // symbols rather than silently reporting that nothing changed.
  if (ranges.length === 0) return true;
  return ranges.some(([start, end]) => node.startLine <= end && node.endLine >= start);
}

const defaultRunGit = async (args: string[], cwd: string): Promise<string> => {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout;
};

export class SdkCodeGraph implements CodeGraph {
  private readonly cwd: string;
  private readonly loader: SdkLoader;
  private readonly runGit: (args: string[], cwd: string) => Promise<string>;
  /** Memoized open instance; the DB handle is the expensive part, not a query. */
  private instance: Promise<SdkInstance> | null = null;
  /**
   * The engine's measured true misses: generator
   * functions are never indexed, calls inside a top-level object literal's
   * methods are dropped, aliased imports and same-name symbols mis-resolve.
   * For TypeScript the compiler's own reference finder closes all of them
   * (11/11 on tently, trpc and vite), so it is unioned in — deduped by call
   * site, so it adds only what the graph did not already enclose.
   */
  private readonly tsResolver: TsResolver | null;

  constructor(options: SdkCodeGraphOptions) {
    this.cwd = options.cwd;
    this.loader = options.loader ?? defaultLoader;
    this.runGit = options.runGit ?? defaultRunGit;
    this.tsResolver =
      options.tsResolver === undefined
        ? createTsResolver({ cwd: options.cwd })
        : options.tsResolver;
  }

  /**
   * Build the index for this checkout.
   *
   * `recreate` is the REBUILD path: it discards an existing `.codegraph/`
   * before re-initializing, and throws `CodeGraph not initialized … Run init()
   * first` when there is nothing to discard. A production review always runs
   * against a freshly cloned temp directory, so that is the normal case, not
   * the exception — calling `recreate` unconditionally failed every real
   * review within seconds of checkout. (It passed every local test only
   * because those corpora had been initialized by an earlier CLI run.)
   *
   * So: `init` when cold, `recreate` when warm. The warm branch still matters —
   * it is what stops a reused temp directory from inheriting a stale graph.
   *
   * The index lives INSIDE the checkout and is deleted with it, so this stores
   * no source outside the sandbox (CLAUDE.md §6) — derived data with the same
   * lifetime as the clone.
   */
  async index(): Promise<void> {
    const sdk = this.loader();
    const graph = sdk.isInitialized(this.cwd)
      ? await sdk.recreate(this.cwd)
      : await sdk.init(this.cwd, { index: false });
    this.instance = Promise.resolve(graph);
    await graph.indexAll();
  }

  /** Open the existing index lazily; `index()` must have run for this checkout. */
  private open(): Promise<SdkInstance> {
    this.instance ??= this.loader().open(this.cwd, { readOnly: true });
    return this.instance;
  }

  /**
   * Blast radius of a symbol. Upstream (callers) is the regression-relevant
   * direction and is expanded breadth-first one level at a time, because the
   * SDK's `getCallers(id, maxDepth)` flattens its result and would leave every
   * entry's true `depth` unknowable — and the port promises a real depth.
   */
  async impact(query: ImpactQuery): Promise<ImpactResult> {
    const direction = query.direction ?? 'upstream';
    const ts = direction === 'upstream' ? this.tsResolver : null;
    let result: ImpactResult;
    try {
      result = await this.graphImpact(query);
    } catch (error) {
      // No graph node for the symbol — e.g. a generator function, which the
      // engine never indexes. The TypeScript resolver can still find callers.
      if (!ts || !query.name || !isTsPath(query.filePath)) throw error;
      result = {
        target: {
          uid: query.uid ?? `Function:${query.filePath}:${query.name}`,
          name: query.name,
          kind: query.kind ?? 'Function',
          filePath: query.filePath,
        },
        direction,
        impacted: [],
        risk: 'LOW',
        epistemic: 'APPROXIMATE',
        boundaries: [
          `The code graph has no node for ${query.name}; callers come from the TypeScript resolver.`,
        ],
      };
    }
    if (!ts || !isTsPath(result.target.filePath)) return result;
    const bare = result.target.name.split('.').at(-1) ?? result.target.name;
    return unionTsCallers(result, await ts.resolve(bare, result.target.filePath));
  }

  /** Depth-bounded caller/callee walk over the engine's graph alone. */
  private async graphImpact(query: ImpactQuery): Promise<ImpactResult> {
    const graph = await this.open();
    const target = await this.resolveNode(graph, query);
    const direction = query.direction ?? 'upstream';
    const maxDepth = Math.max(1, query.maxDepth ?? 1);

    const impacted: ImpactedSymbol[] = [];
    const seen = new Set<string>([target.id]);
    let frontier = [target.id];

    for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth++) {
      const next: string[] = [];
      for (const id of frontier) {
        const refs = direction === 'upstream' ? graph.getCallers(id, 1) : graph.getCallees(id, 1);
        for (const ref of refs) {
          // A direct call at MODULE scope is attributed to the file node — a
          // top-level statement, or a test file's body. Keep it (with the call
          // line as its span) instead of dropping it with the import edges.
          if (
            depth === 1 &&
            ref.node.kind === 'file' &&
            ref.edge.kind === 'calls' &&
            typeof ref.edge.line === 'number'
          ) {
            const key = `module:${ref.node.filePath}:${ref.edge.line}`;
            if (!seen.has(key)) {
              seen.add(key);
              impacted.push({
                symbol: {
                  uid: key,
                  name: '(module)',
                  kind: 'Module',
                  filePath: ref.node.filePath,
                  startLine: ref.edge.line,
                  endLine: ref.edge.line,
                },
                depth,
                relationType: 'CALLS',
              });
            }
            continue;
          }
          if (!isSymbolNode(ref.node) || seen.has(ref.node.id)) continue;
          seen.add(ref.node.id);
          next.push(ref.node.id);
          impacted.push({
            symbol: toGraphSymbol(ref.node),
            depth,
            relationType: ref.edge.kind.toUpperCase(),
            ...(typeof ref.edge.metadata?.confidence === 'number'
              ? { confidence: ref.edge.metadata.confidence }
              : {}),
          });
          if (impacted.length >= DEFAULT_MAX_IMPACTED) break;
        }
        if (impacted.length >= DEFAULT_MAX_IMPACTED) break;
      }
      if (impacted.length >= DEFAULT_MAX_IMPACTED) break;
      frontier = next;
    }

    const epistemic: Epistemic = 'APPROXIMATE';
    return {
      target: toGraphSymbol(target),
      direction,
      impacted,
      risk: riskFor(impacted.length),
      epistemic,
      boundaries: [
        'Edges come from tree-sitter extraction plus name/import resolution, not a type checker; dynamic dispatch and reflective calls are not traced.',
        ...(impacted.length >= DEFAULT_MAX_IMPACTED
          ? [`Result truncated at ${DEFAULT_MAX_IMPACTED} impacted symbols.`]
          : []),
      ],
    };
  }

  /**
   * Symbols the diff touched, from one `git diff --unified=0` joined against
   * the graph.
   *
   * SCOPED TO HUNKS, NOT TO FILES. The obvious implementation — every symbol in
   * every changed file — was measured wrong against a Next.js dashboard PR we test against:
   * it returned 20 symbols for 5 changed files, burying the one export whose
   * signature actually changed behind unchanged local helpers (`DashboardData`,
   * `copy`, …) that sort ahead of it in graph order. The consumer caps symbols
   * per path, so the export was truncated away and the caller it broke went
   * unreported. Keeping only symbols whose line range intersects a changed hunk
   * is what makes this answer usable as the input to an impact query.
   *
   * The change kind is git's own (`ADDED`/`MODIFIED`), and `exported` is the
   * indexed flag.
   *
   * Deleted files contribute nothing: they are gone from the working tree, so
   * the graph cannot enumerate them.
   */
  async detectChanges(baseRef: string): Promise<ChangedSymbolsResult> {
    const graph = await this.open();

    let stdout: string;
    try {
      stdout = await this.runGit(['diff', '--unified=0', '--no-color', baseRef, '--'], this.cwd);
    } catch (err) {
      throw new CodeGraphError(
        `git diff against ${baseRef} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const changedSymbols: Array<ChangedSymbol & { exported: boolean }> = [];
    const files = parseUnifiedDiff(stdout);
    for (const file of files) {
      for (const node of graph.getNodesInFile(file.path)) {
        if (!isSymbolNode(node)) continue;
        if (!intersectsAny(node, file.ranges)) continue;
        changedSymbols.push({
          symbol: toGraphSymbol(node),
          changeKind: file.added ? 'ADDED' : 'MODIFIED',
          exported: node.isExported ?? false,
        });
        if (changedSymbols.length >= DEFAULT_MAX_CHANGED_SYMBOLS) break;
      }
      if (changedSymbols.length >= DEFAULT_MAX_CHANGED_SYMBOLS) break;
    }

    // Declarations the engine did not index at all (generator functions) never
    // appear above — and a changed symbol missing here never gets its callers
    // checked. For TypeScript files, add what the compiler finds in the hunks.
    if (this.tsResolver && changedSymbols.length < DEFAULT_MAX_CHANGED_SYMBOLS) {
      const bare = (n: string) => n.split('.').at(-1) ?? n;
      const known = new Set(
        changedSymbols.map((c) => `${c.symbol.filePath}::${bare(c.symbol.name)}`),
      );
      for (const file of files) {
        if (!isTsPath(file.path) || file.ranges.length === 0) continue;
        for (const decl of await this.tsResolver.declarationsIn(file.path, file.ranges)) {
          const key = `${file.path}::${bare(decl.name)}`;
          if (known.has(key)) continue;
          known.add(key);
          changedSymbols.push({
            symbol: {
              uid: `${decl.kind}:${file.path}:${decl.name}`,
              name: decl.name,
              kind: decl.kind,
              filePath: file.path,
              startLine: decl.startLine,
              endLine: decl.endLine,
            },
            changeKind: file.added ? 'ADDED' : 'MODIFIED',
            exported: decl.exported,
          });
          if (changedSymbols.length >= DEFAULT_MAX_CHANGED_SYMBOLS) break;
        }
      }
    }

    const exportedCount = changedSymbols.filter((c) => c.exported).length;
    return changedSymbolsResultSchema.parse({
      changedSymbols,
      // The engine has no notion of an execution "process"/flow.
      affectedProcesses: [],
      risk: riskFor(exportedCount),
      truncated: changedSymbols.length >= DEFAULT_MAX_CHANGED_SYMBOLS,
    });
  }

  /** Direct callers/callees of one symbol. */
  async symbolContext(query: ImpactQuery): Promise<SymbolContextResult> {
    const graph = await this.open();
    const target = await this.resolveNode(graph, query);

    const toImpacted = (refs: SdkRef[]): ImpactedSymbol[] =>
      refs
        .filter((r) => isSymbolNode(r.node))
        .map((r) => ({
          symbol: toGraphSymbol(r.node),
          depth: 1,
          relationType: r.edge.kind.toUpperCase(),
        }));

    const callers = toImpacted(graph.getCallers(target.id, 1));
    const callees = toImpacted(graph.getCallees(target.id, 1));

    return symbolContextResultSchema.parse({
      target: toGraphSymbol(target),
      callers: callers.slice(0, DEFAULT_MAX_CONTEXT_ENTRIES),
      callees: callees.slice(0, DEFAULT_MAX_CONTEXT_ENTRIES),
      processes: [],
      truncated:
        callers.length > DEFAULT_MAX_CONTEXT_ENTRIES ||
        callees.length > DEFAULT_MAX_CONTEXT_ENTRIES,
    });
  }

  /** Shortest directed path between two symbols, if the graph has one. */
  async trace(from: ImpactQuery, to: ImpactQuery): Promise<TraceResult> {
    const graph = await this.open();
    const fromNode = await this.resolveNode(graph, from);
    const toNode = await this.resolveNode(graph, to);

    const path = graph.findPath(fromNode.id, toNode.id);
    if (!path || path.length === 0) {
      return traceResultSchema.parse({ found: false, hops: [], truncated: false });
    }

    const hops = path.slice(0, DEFAULT_MAX_TRACE_HOPS).map((hop, i) => ({
      symbol: toGraphSymbol(hop.node),
      ...(i > 0 && hop.edge ? { relationType: hop.edge.kind.toUpperCase() } : {}),
    }));

    return traceResultSchema.parse({
      found: true,
      hops,
      truncated: path.length > DEFAULT_MAX_TRACE_HOPS,
    });
  }

  /**
   * Free-text search over indexed symbols.
   *
   * A PATH-SHAPED query is answered from the file index first. The text index
   * ranks a path onto the file's OWN node (and its route node), not the symbols
   * declared inside it: measured on a Next.js dashboard repo we test against, searching
   * `src/app/campaigns/page.tsx` returned only `route:/campaigns` and
   * `file:page.tsx`. That is exactly the query `CodeGraphAdapter` issues for a
   * path outside the diff, so answering it with a file node handed the reviewer
   * an empty impact zone every time it explored a caller it had found.
   * `getNodesInFile` is the direct lookup for that question — the SDK behind
   * `codegraph node <file>` — and returns `[]` for anything that is not an
   * indexed path, so an ordinary text query pays one indexed miss for it.
   *
   * `file` and `import` nodes are dropped throughout. They are not symbols, and
   * an impact query run against one yields nothing.
   */
  async search(query: string): Promise<SymbolSearchResult> {
    const graph = await this.open();

    // `getNodesInFile` matches the indexed path verbatim — it has no `./`
    // tolerance, so normalize before asking.
    const asPath = query.trim().replace(/^\.\//, '').replace(/^\/+/, '');
    // A declaration another file can break outranks a local helper or a route,
    // so that a consumer's per-result cap keeps the consequential ones.
    const callable = new Set(['function', 'method', 'class', 'component']);
    const rank = (node: SdkNode): number =>
      (callable.has(node.kind) ? 0 : 2) + (node.isExported ? 0 : 1);
    const inFile = graph
      .getNodesInFile(asPath)
      .filter(isSymbolNode)
      .sort((a, b) => rank(a) - rank(b));

    const results: Array<{ symbol: GraphSymbol; score?: number }> = inFile.map((node) => ({
      symbol: toGraphSymbol(node),
    }));
    const seen = new Set(inFile.map((node) => node.id));

    for (const hit of graph.searchNodes(query, { limit: DEFAULT_MAX_SEARCH_RESULTS + 1 })) {
      if (!isSymbolNode(hit.node) || seen.has(hit.node.id)) continue;
      seen.add(hit.node.id);
      results.push({ symbol: toGraphSymbol(hit.node), score: hit.score });
    }

    return symbolSearchResultSchema.parse({
      results: results.slice(0, DEFAULT_MAX_SEARCH_RESULTS),
      truncated: results.length > DEFAULT_MAX_SEARCH_RESULTS,
    });
  }

  /**
   * Release the database handle and stop the TypeScript resolver's compiler
   * process. Safe to call when nothing was ever opened.
   */
  async close(): Promise<void> {
    await this.tsResolver?.close();
    const pending = this.instance;
    this.instance = null;
    if (!pending) return;
    try {
      (await pending).close();
    } catch {
      // Closing must never fail a review.
    }
  }

  /**
   * Resolve an `ImpactQuery` onto one graph node. `uid` is this engine's own
   * node id and wins; otherwise the name is looked up exactly (not through the
   * ranked search, which can drop the wanted definition below a cut) and
   * narrowed by `filePath`/`kind` when given.
   */
  private async resolveNode(graph: SdkInstance, query: ImpactQuery): Promise<SdkNode> {
    if (query.uid) {
      const byId = graph.getNode(query.uid);
      if (byId) return byId;
    }
    if (!query.name) {
      throw new CodeGraphError('impact query needs a uid or a name');
    }

    let candidates = graph.getNodesByName(query.name).filter(isSymbolNode);
    if (query.filePath) {
      const inFile = candidates.filter((n) => n.filePath === query.filePath);
      if (inFile.length > 0) candidates = inFile;
    }
    if (query.kind) {
      const ofKind = candidates.filter((n) => n.kind === query.kind);
      if (ofKind.length > 0) candidates = ofKind;
    }

    const node = candidates[0];
    if (!node) {
      throw new CodeGraphError(
        `symbol ${query.name}${query.filePath ? ` in ${query.filePath}` : ''} not found in the graph`,
      );
    }
    return node;
  }
}
