import type { ImpactResult, ImpactedSymbol } from '@repo/core';
import type { TsResolveOutcome } from './ts-resolver.js';

/**
 * Union a graph impact result with the TypeScript secondary resolver's
 * direct callers (§12 mitigation 3). Pure, so the merge semantics — the part
 * where a subtle bug would silently re-introduce the recall gap — unit-test
 * without either engine.
 *
 * Guarantees:
 * - Never removes or reorders anything the graph found; TS-only callers are
 *   appended as depth-1 edges — `CALLS`, or `REFERENCES` for a value use. The
 *   union is monotonically ≥ the graph.
 * - Dedupe is by (final `.`-segment of the name, file path) against every
 *   depth of the graph result, so a caller the graph already knows —
 *   qualified differently or found at another depth — is not double-reported.
 * - And by CALL SITE: a hit whose call line already lies inside a caller the
 *   graph reported (same file) adds nothing — the graph merely named that
 *   caller at a coarser grain (`cssPlugin` for the `transform` hook inside it).
 *   Only call sites no reported caller encloses are added, with their spans,
 *   so a consumer excerpting callers gets the missing code and no duplicates.
 * - `boundaries` always records whether the secondary resolver ran, added,
 *   corroborated, or was unavailable — the agent reads these to calibrate how
 *   hard to corroborate (per §4.1a it must still never treat this as proof).
 * - When the graph reported an empty LOW-risk result and TS found real callers,
 *   risk is raised to MEDIUM: "no callers" was the basis for LOW and it just
 *   got falsified.
 */
export function unionTsCallers(result: ImpactResult, ts: TsResolveOutcome): ImpactResult {
  if (!ts.ran) {
    const why = ts.note ? ` (${ts.note})` : '';
    return withBoundary(
      result,
      `TypeScript secondary resolver did not run${why}; callers are graph-only.`,
    );
  }

  const known = new Set(result.impacted.map((i) => dedupeKey(i.symbol.name, i.symbol.filePath)));
  const spans = result.impacted.flatMap((i) =>
    i.symbol.startLine !== undefined && i.symbol.endLine !== undefined
      ? [{ file: i.symbol.filePath, start: i.symbol.startLine, end: i.symbol.endLine }]
      : [],
  );
  const enclosed = (file: string, line: number | undefined) =>
    line !== undefined && spans.some((s) => s.file === file && s.start <= line && line <= s.end);
  const additions: ImpactedSymbol[] = [];
  for (const hit of ts.hits) {
    // With a span, a hit is identified by where its caller sits (same-named
    // callers in one file are distinct); without one, by name + file.
    const key =
      hit.startLine !== undefined
        ? `${hit.filePath}@${hit.startLine}`
        : dedupeKey(hit.name, hit.filePath);
    if (known.has(key) || enclosed(hit.filePath, hit.line)) continue;
    if (hit.startLine === undefined && known.has(dedupeKey(hit.name, hit.filePath))) continue;
    known.add(key);
    // The added caller encloses its own call site from now on.
    if (hit.startLine !== undefined && hit.endLine !== undefined) {
      spans.push({ file: hit.filePath, start: hit.startLine, end: hit.endLine });
    }
    additions.push({
      symbol: {
        uid: `${hit.kind}:${hit.filePath}:${hit.name}${hit.kind === 'Module' ? `:${hit.line}` : ''}`,
        name: hit.name,
        kind: hit.kind,
        filePath: hit.filePath,
        ...(hit.startLine !== undefined ? { startLine: hit.startLine } : {}),
        ...(hit.endLine !== undefined ? { endLine: hit.endLine } : {}),
      },
      depth: 1,
      relationType: hit.relation ?? 'CALLS',
      confidence: 1,
    });
  }

  if (additions.length === 0) {
    return withBoundary(
      result,
      'TypeScript reference resolver ran and corroborated the direct-caller set.',
    );
  }

  const emptyBecameNonEmpty = result.impacted.length === 0;
  return {
    ...result,
    impacted: [...result.impacted, ...additions],
    risk: emptyBecameNonEmpty && result.risk === 'LOW' ? 'MEDIUM' : result.risk,
    boundaries: [
      ...result.boundaries,
      `TypeScript reference resolver added ${additions.length} direct caller(s) the graph missed.`,
    ],
  };
}

function withBoundary(result: ImpactResult, note: string): ImpactResult {
  return { ...result, boundaries: [...result.boundaries, note] };
}

/** `Class.method` and `method` refer to the same edge — key on the last segment. */
function dedupeKey(name: string, filePath: string): string {
  const bare = name.split('.').at(-1) ?? name;
  return `${bare}::${filePath}`;
}
