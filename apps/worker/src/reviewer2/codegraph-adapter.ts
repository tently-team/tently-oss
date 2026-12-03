/**
 * CodeGraphAdapter — bridges `@repo/reviewer-2`'s `CodeGraphPort` onto the host's
 * `@repo/core` `CodeGraph`. The port asks a single question — "the structural
 * blast radius of these changed paths" — which we answer by resolving each path
 * to its symbols and expanding each symbol into its upstream callers (`impact`).
 *
 * ## How a path is resolved to symbols (the part that used to be wrong)
 *
 * The original implementation asked `CodeGraph.search(path)` — a *fuzzy, ranked
 * text search* — and kept the first three hits. On a real PR that returns ranked
 * noise. Measured against a Next.js dashboard PR we test against, searching
 * `src/components/shared-dashboard-metrics.tsx` yielded
 * `shared-dashboard-metrics.tsx, page.tsx, dynamic` (and further down
 * `README.md`, `tsconfig.json`, `schema.prisma`) — the changed component was not
 * in the result set at all. `impact` was therefore never queried for the symbol
 * the PR actually changed, so the caller it broke never reached the agent.
 *
 * The engine was not at fault: asked directly, `impact(SharedDashboardMetrics)`
 * returns all four callers at `risk=HIGH`. The bug was using a search primitive
 * to answer a structural question.
 *
 * So we stop guessing. `CodeGraph.detectChanges(mergeBase)` maps the diff onto
 * graph symbols directly — the primitive this call always wanted — and we build a
 * `path -> changed symbols` index from it once per review, serving every path
 * from that index. `search` survives only as a fallback for paths that are *not*
 * part of the diff (the agent may ask about a caller it is exploring), and even
 * then its hits are filtered to the requested file rather than taken on rank: a
 * symbol we cannot positively attribute to the file is dropped, because trusting
 * unattributed hits is exactly what produced the original failure.
 *
 * Defensive throughout: a failing `detectChanges`/`search`/`impact` for one
 * path or symbol is swallowed so it can't abort the whole zone. The graph is
 * evidence, not truth (see `@repo/core`'s `CodeGraph` doc), so a partial result
 * is expected and fine.
 */
import type { CodeGraph } from '@repo/core';
import type { CodeGraphPort, ImpactNode, ImpactZone, SymbolLocation } from '@repo/reviewer-2';

/** Cap paths examined per call — a huge diff shouldn't fan out unboundedly. */
const MAX_PATHS = 40;
/**
 * Changed symbols whose callers are looked up, across the whole diff. One
 * budget, not a per-file cap: measured on 77 real commits (coverage benchmark),
 * the old 8-path × 3-symbol caps dropped 27% of every dependent the compiler
 * finds — the changed method sat behind its file's interfaces and constants and
 * was never queried. Queries run in parallel and cost milliseconds, so the
 * budget is sized for real PRs, not for speed.
 */
const MAX_SYMBOLS = 40;
/** Symbols taken from a file outside the diff (the `search` fallback). */
const MAX_FALLBACK_SYMBOLS = 3;
/**
 * Type-only declarations: their breakage is a compile error the PR's own build
 * catches, so they are looked up only after every value symbol.
 */
const TYPE_KINDS = /^(interface|type_?alias|type)$/i;

/** The subset of a graph symbol this adapter needs to run an impact query. */
interface ResolvedSymbol {
  uid?: string;
  name?: string;
  kind?: string;
  filePath?: string;
  /** Orders a file's symbols (see `byPriority`) before the budget bites. */
  exported?: boolean;
}

export interface CodeGraphAdapterOptions {
  /**
   * Merge base of the PR head and its base branch — the diff baseline. When set,
   * changed symbols come from `detectChanges` instead of being guessed via
   * `search`. Omitted (a caller with no checkout baseline) degrades to the
   * filtered `search` fallback rather than failing.
   */
  mergeBase?: string;
}

/** Repo-relative form for comparison: no leading `./` or `/`. */
function normalizePath(path: string): string {
  return path.replace(/^\.\//, '').replace(/^\/+/, '');
}

/**
 * True when two paths refer to the same file, tolerating one being a longer
 * prefix-qualified form of the other (e.g. `apps/web/src/a.ts` vs `src/a.ts`).
 */
export function samePath(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const x = normalizePath(a);
  const y = normalizePath(b);
  return x === y || x.endsWith(`/${y}`) || y.endsWith(`/${x}`);
}

export class CodeGraphAdapter implements CodeGraphPort {
  private readonly mergeBase: string | undefined;
  /** Memoized `path -> changed symbols`, built once per adapter from the diff. */
  private changedIndex: Promise<Map<string, ResolvedSymbol[]>> | null = null;

  constructor(
    private readonly codeGraph: CodeGraph,
    options: CodeGraphAdapterOptions = {},
  ) {
    this.mergeBase = options.mergeBase;
  }

  /**
   * Where `name` is defined (exact name), from the graph's symbol search, which
   * carries each symbol's line range. `filePath` keeps only that file's
   * definitions. Symbols without a line range are left out.
   */
  async locate(name: string, filePath?: string): Promise<SymbolLocation[]> {
    const { results } = await this.codeGraph.search(name);
    const out: SymbolLocation[] = [];
    for (const { symbol: s } of results) {
      if (!s || s.name !== name || !s.filePath) continue;
      if (s.startLine === undefined || s.endLine === undefined) continue;
      if (filePath !== undefined && !samePath(s.filePath, filePath)) continue;
      out.push({
        name: s.name,
        ...(s.kind ? { kind: s.kind } : {}),
        filePath: s.filePath,
        startLine: s.startLine,
        endLine: s.endLine,
      });
    }
    return out;
  }

  async impactZone(paths: string[], hops: number): Promise<ImpactZone> {
    // Resolve every path, then every symbol's callers, concurrently: on the E2B
    // backend each query is a network round trip, and doing them one by one was
    // most of the build time. Results are assembled in path/symbol order
    // afterwards, so the output is identical to a serial run.
    const perPath = await Promise.all(
      paths.slice(0, MAX_PATHS).map((path) => this.symbolsForPath(path)),
    );
    const symbols = budgeted(perPath.map((list) => list.filter((s) => s.name !== undefined)));
    const impacts = await Promise.all(
      symbols.map((sym) =>
        this.codeGraph
          .impact({
            uid: sym.uid,
            name: sym.name,
            filePath: sym.filePath,
            kind: sym.kind,
            direction: 'upstream',
            maxDepth: hops,
          })
          // A single symbol's impact query failing must not abort the whole zone.
          .catch(() => null),
      ),
    );

    const changed: ImpactNode[] = [];
    const neighbors: ImpactNode[] = [];
    const seenNeighbor = new Set<string>();
    symbols.forEach((sym, i) => {
      changed.push({
        uid: sym.uid,
        name: sym.name as string,
        kind: sym.kind,
        filePath: sym.filePath,
      });
      for (const imp of impacts[i]?.impacted ?? []) {
        const key = imp.symbol.uid || imp.symbol.name;
        if (seenNeighbor.has(key)) continue;
        seenNeighbor.add(key);
        neighbors.push({
          uid: imp.symbol.uid,
          name: imp.symbol.name,
          kind: imp.symbol.kind,
          filePath: imp.symbol.filePath,
          depth: imp.depth,
          relationType: imp.relationType,
        });
      }
    });

    const files = new Set<string>();
    for (const node of [...changed, ...neighbors]) {
      if (node.filePath) files.add(node.filePath);
    }
    return { changed, neighbors, fileCount: files.size };
  }

  /**
   * Symbols belonging to one path: the diff-derived set when the path is part of
   * the PR (all of them — {@link budgeted} caps the total), otherwise the
   * filtered `search` fallback.
   */
  private async symbolsForPath(path: string): Promise<ResolvedSymbol[]> {
    const index = await this.changedSymbolsByPath();
    const fromDiff = index.get(normalizePath(path));
    if (fromDiff && fromDiff.length > 0) return fromDiff;
    return this.searchFallback(path);
  }

  /** The memoized diff index; empty when no merge base was supplied. */
  private changedSymbolsByPath(): Promise<Map<string, ResolvedSymbol[]>> {
    const mergeBase = this.mergeBase;
    if (!mergeBase) return Promise.resolve(new Map());
    this.changedIndex ??= this.buildChangedIndex(mergeBase);
    return this.changedIndex;
  }

  /**
   * One `detectChanges` call per review, indexed by file. A failure yields an
   * empty index, which simply routes every path to the `search` fallback.
   */
  private async buildChangedIndex(mergeBase: string): Promise<Map<string, ResolvedSymbol[]>> {
    const index = new Map<string, ResolvedSymbol[]>();
    try {
      const { changedSymbols } = await this.codeGraph.detectChanges(mergeBase);
      for (const changed of changedSymbols) {
        const { uid, name, kind, filePath } = changed.symbol;
        if (!name || !filePath) continue;
        const key = normalizePath(filePath);
        const list = index.get(key) ?? [];
        list.push({ uid, name, kind, filePath, exported: changed.exported });
        index.set(key, list);
      }
      // Within a file: value symbols before types, then exported first — the
      // order `budgeted` spends its budget in. Stable sort: engine order is
      // preserved within each group.
      for (const list of index.values()) list.sort(byPriority);
    } catch {
      // detectChanges unavailable (older engine, MCP failure) — fall back.
    }
    return index;
  }

  /**
   * Fallback for paths outside the diff. Unlike the original implementation this
   * never returns a hit it cannot attribute to the requested file — an
   * unattributable result is noise, and acting on it is the bug this replaced.
   */
  private async searchFallback(path: string): Promise<ResolvedSymbol[]> {
    try {
      const { results } = await this.codeGraph.search(path);
      return results
        .map((r) => r.symbol)
        .filter((s): s is NonNullable<typeof s> => s != null && typeof s.name === 'string')
        .filter((s) => samePath(s.filePath, path))
        .slice(0, MAX_FALLBACK_SYMBOLS);
    } catch {
      return [];
    }
  }
}

const isType = (s: ResolvedSymbol) => TYPE_KINDS.test(s.kind ?? '');

/** Value symbols before types; exported before local. */
function byPriority(a: ResolvedSymbol, b: ResolvedSymbol): number {
  return (
    Number(isType(a)) - Number(isType(b)) ||
    Number(b.exported ?? false) - Number(a.exported ?? false)
  );
}

/**
 * Spend the {@link MAX_SYMBOLS} budget: every file's value symbols first, taken
 * round-robin so one large file cannot starve the rest, then types the same way.
 * Output keeps path order within each round, so it is deterministic.
 */
export function budgeted(perPath: ResolvedSymbol[][], max = MAX_SYMBOLS): ResolvedSymbol[] {
  const out: ResolvedSymbol[] = [];
  for (const pass of [false, true]) {
    const queues = perPath.map((list) => list.filter((s) => isType(s) === pass));
    for (let round = 0; out.length < max; round++) {
      let took = false;
      for (const q of queues) {
        const s = q[round];
        if (!s) continue;
        took = true;
        out.push(s);
        if (out.length >= max) break;
      }
      if (!took) break;
    }
  }
  return out;
}
