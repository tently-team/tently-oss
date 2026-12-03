/**
 * `buildReviewPreamble` — Stage A of the reviewer orchestrator: everything
 * that can be decided about a diff *before* any model call is made.
 *
 * Pure and I/O-free itself (like the rest of `@repo/reviewer`): it drives the
 * injected `CodeGraph` and `WorkspaceReader` ports (and, opt-in,
 * `DecisionRepository`/`Embedder` via `DecisionSearchDeps`), parses the raw
 * unified diff by hand (no new dependency), and assembles a
 * `ReviewPreamble` (`@repo/core`). A later orchestrator stage reads this as
 * its seed context instead of re-deriving it from the raw diff at model-call
 * cost. This module does not call a model and does not decide findings — it
 * only prepares evidence.
 */

import type {
  CodeGraph,
  DecisionSearchQuery,
  GraphSymbol,
  PreSeededCandidate,
  PreambleFileChange,
  ReviewPreamble,
  WorkspaceReader,
} from '@repo/core';
import { reviewPreambleSchema } from '@repo/core';
import type { DecisionSearchDeps } from './reviewer.js';

// ---------------------------------------------------------------------------
// Diff stripping — files whose diff is noise for review purposes.
// ---------------------------------------------------------------------------

/**
 * Paths matching any of these are dropped from `strippedDiff`/`fileChanges`
 * (but always recorded in `strippedPaths` — never silently): package-manager
 * lockfiles, snapshot tests, vendored/generated/build output, and minified or
 * source-map assets. None of these carry reviewable source-level intent, and
 * a large lockfile diff would otherwise dominate the token budget for zero
 * signal.
 */
export const STRIPPED_PATH_PATTERNS: RegExp[] = [
  /(^|\/)pnpm-lock\.yaml$/,
  /(^|\/)package-lock\.json$/,
  /(^|\/)yarn\.lock$/,
  /(^|\/)bun\.lockb$/,
  /(^|\/)Cargo\.lock$/,
  /(^|\/)poetry\.lock$/,
  /(^|\/)composer\.lock$/,
  /(^|\/)go\.sum$/,
  /(^|\/)__snapshots__\//,
  /\.snap$/,
  /(^|\/)vendor\//,
  /(^|\/)node_modules\//,
  /(^|\/)dist\//,
  /(^|\/)build\//,
  /\.min\.js$/,
  /\.min\.css$/,
  /\.map$/,
  // Common linguist-generated markers.
  /(^|\/)generated\//,
  /\.generated\.[jt]sx?$/,
];

/** True when `path` matches a stripped pattern. */
export function isStrippedPath(path: string): boolean {
  return STRIPPED_PATH_PATTERNS.some((re) => re.test(path));
}

// ---------------------------------------------------------------------------
// Hand-rolled unified-diff parsing
// ---------------------------------------------------------------------------

/** `diff --git a/<old> b/<new>` — the section boundary for one file. */
const DIFF_GIT_RE = /^diff --git a\/(.+?) b\/(.+)$/;

interface ParsedFileSection {
  /** The original raw text of this file's diff section (header through hunks). */
  raw: string;
  /** The path to attribute this section to (see path selection below). */
  path: string;
  changeType: 'added' | 'removed' | 'modified' | 'renamed';
  additions: number;
  deletions: number;
  /** Removed (`-`) content lines, header markers stripped, in diff order. */
  removedLines: string[];
}

/** Split a unified diff into one raw chunk per `diff --git` section. */
function splitDiffSections(diff: string): string[] {
  const lines = diff.split('\n');
  const sections: string[] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (DIFF_GIT_RE.test(line)) {
      if (current.length > 0) sections.push(current.join('\n'));
      current = [line];
    } else if (current.length > 0) {
      current.push(line);
    }
    // Lines before the first `diff --git` header (unexpected) have no file to
    // attribute to and are dropped.
  }
  if (current.length > 0) sections.push(current.join('\n'));
  return sections;
}

/** Parse one `diff --git` section. Returns `undefined` for a malformed header. */
function parseFileSection(raw: string): ParsedFileSection | undefined {
  const lines = raw.split('\n');
  const match = DIFF_GIT_RE.exec(lines[0] ?? '');
  if (!match) return undefined;
  const aPath = match[1] ?? '';
  const bPath = match[2] ?? '';

  let changeType: ParsedFileSection['changeType'] = 'modified';
  for (const line of lines) {
    if (line.startsWith('new file mode')) changeType = 'added';
    else if (line.startsWith('deleted file mode')) changeType = 'removed';
    else if (
      changeType === 'modified' &&
      (line.startsWith('rename from ') || line.startsWith('rename to '))
    ) {
      changeType = 'renamed';
    }
  }

  // Prefer the b/ path; a pure deletion's b/ side is /dev/null in the hunk
  // headers but the git-header b/ path still names the file, EXCEPT we use
  // a/ explicitly for deletions per spec, since it is the unambiguous side.
  const path = changeType === 'removed' ? aPath : bPath;

  let additions = 0;
  let deletions = 0;
  const removedLines: string[] = [];
  for (const line of lines.slice(1)) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) {
      additions += 1;
    } else if (line.startsWith('-')) {
      deletions += 1;
      removedLines.push(line.slice(1));
    }
  }

  return { raw, path, changeType, additions, deletions, removedLines };
}

// ---------------------------------------------------------------------------
// Deleted-exported-symbol detection
// ---------------------------------------------------------------------------

/** `export [default] [async] (function|class|interface|type|enum) NAME`. */
const EXPORT_DECL_RE =
  /^export\s+(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/;
/** `export (const|let|var) NAME`. */
const EXPORT_VAR_RE = /^export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/;
/** `export { NAME [as ALIAS], ... }` — a re-export list. */
const EXPORT_BRACE_RE = /^export\s*\{([^}]*)\}/;
/** `NAME as ALIAS` inside a brace list — the alias is the exported name. */
const AS_ALIAS_RE = /\bas\s+([A-Za-z_$][\w$]*)\s*$/;

/**
 * The actual added/removed prose or code from one diff section, capped at
 * `maxChars` — real semantic signal for decision retrieval, unlike the
 * mechanical per-file `gist` (which names only touched section headers/symbol
 * names and discards the words that actually changed). A gist like "touches
 * Use PostgreSQL + pgvector for the decision store" reads as lexically close
 * to decisions ABOUT documentation/mining, not to a decision about database
 * choice; the underlying diff text ("we do not depend on ... Postgres ... or
 * any external service") is what a retrieval embedding actually needs.
 */
function extractChangedContent(raw: string, maxChars = 1500): string {
  const changed: string[] = [];
  let total = 0;
  for (const line of raw.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (!line.startsWith('+') && !line.startsWith('-')) continue;
    const text = line.slice(1).trim();
    if (!text) continue;
    changed.push(text);
    total += text.length;
    if (total >= maxChars) break;
  }
  return changed.join(' ');
}

/** Names exported by one removed source line, or `[]` if it exports nothing. */
export function detectRemovedExportedSymbolNames(line: string): string[] {
  const trimmed = line.trimStart();

  const decl = EXPORT_DECL_RE.exec(trimmed);
  if (decl?.[1]) return [decl[1]];

  const varDecl = EXPORT_VAR_RE.exec(trimmed);
  if (varDecl?.[1]) return [varDecl[1]];

  const brace = EXPORT_BRACE_RE.exec(trimmed);
  if (brace?.[1]) {
    return brace[1]
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
      .map((entry) => AS_ALIAS_RE.exec(entry)?.[1] ?? entry.split(/\s+/)[0])
      .filter((name): name is string => Boolean(name));
  }

  return [];
}

// ---------------------------------------------------------------------------
// buildReviewPreamble
// ---------------------------------------------------------------------------

/** What the deterministic preamble is built from. */
export interface BuildReviewPreambleInput {
  /** The raw unified PR diff, as received from GitHub. */
  rawDiff: string;
  /** The merge-base ref `CodeGraph.detectChanges` diffs against. */
  mergeBase: string;
}

/** The injected ports the preamble is assembled over. Decisions are opt-in. */
export interface BuildReviewPreambleDeps {
  codeGraph: CodeGraph;
  workspace: WorkspaceReader;
  /** Same shape as the reviewer's drift deps; omit to skip `candidateDecisions`. */
  decisions?: DecisionSearchDeps;
}

/**
 * Assemble the deterministic `ReviewPreamble` for one diff. Runs entirely over
 * injected ports — no model call, no I/O of its own. See the module doc
 * comment and `ReviewPreamble`'s field docs (`@repo/core`) for why each piece
 * is here.
 */
export async function buildReviewPreamble(
  input: BuildReviewPreambleInput,
  deps: BuildReviewPreambleDeps,
): Promise<ReviewPreamble> {
  // 1. Graph-reported changes since the merge base.
  const changes = await deps.codeGraph.detectChanges(input.mergeBase);
  const changedExportedSymbols: GraphSymbol[] = changes.changedSymbols
    .filter((c) => c.exported)
    .map((c) => c.symbol);

  // 2+3. Parse the raw diff and strip noise files.
  const sections: ParsedFileSection[] = [];
  for (const raw of splitDiffSections(input.rawDiff)) {
    const parsed = parseFileSection(raw);
    if (parsed) sections.push(parsed);
  }

  const strippedPaths: string[] = [];
  const keptSections: ParsedFileSection[] = [];
  for (const section of sections) {
    if (isStrippedPath(section.path)) {
      strippedPaths.push(section.path);
    } else {
      keptSections.push(section);
    }
  }
  const strippedDiff = keptSections.map((s) => s.raw).join('\n');

  // 4. Mechanical per-file gist.
  const fileChanges: PreambleFileChange[] = keptSections.map((section) => {
    const symbolsTouched = Array.from(
      new Set(
        changes.changedSymbols
          .filter((c) => c.symbol.filePath === section.path)
          .map((c) => c.symbol.name),
      ),
    );
    const changeKind =
      section.changeType === 'added'
        ? 'ADDED'
        : section.changeType === 'removed'
          ? 'REMOVED'
          : 'MODIFIED';
    const gist = `${changeKind} ${section.path}${
      symbolsTouched.length ? ` (touches ${symbolsTouched.join(', ')})` : ''
    }`;
    return {
      path: section.path,
      additions: section.additions,
      deletions: section.deletions,
      gist,
    };
  });

  // 5. Deleted-symbol guard, over the reviewed (non-stripped) files only.
  const removedExported = new Map<string, { symbol: string; filePath: string }>();
  for (const section of keptSections) {
    for (const line of section.removedLines) {
      for (const name of detectRemovedExportedSymbolNames(line)) {
        removedExported.set(`${section.path}::${name}`, { symbol: name, filePath: section.path });
      }
    }
  }
  const preSeededCandidates: PreSeededCandidate[] = [];
  for (const { symbol, filePath } of removedExported.values()) {
    const hits = await deps.workspace.grep({ pattern: symbol, maxResults: 30 });
    // Kept regardless of hit count: a removed exported symbol is always
    // promoted to a hypothesis later, but the surviving-reference count is
    // the strongest signal, so it's preserved rather than filtered here.
    preSeededCandidates.push({
      symbol,
      filePath,
      survivingReferences: hits.map((h) => ({ path: h.path, line: h.line, text: h.text })),
    });
  }

  // 6. Candidate decisions (opt-in).
  //
  // A multi-file diff mixes unrelated concerns (workflow YAML, an ADR,
  // internal store plumbing, ...). A single embedding over the WHOLE diff's
  // symbols/paths/gists averages all of that into one vector, so a decision
  // that's a strong match for just ONE file (e.g. an ADR reversal) gets
  // diluted below decisions that are only vaguely related to everything —
  // this is exactly how a real architectural reversal (SQLite -> Postgres,
  // ADR text rewritten in the diff) failed to surface at all in a live PR.
  // Query per file instead, plus one whole-diff query as a catch-all for
  // decisions that only make sense at the level of the change as a whole,
  // then merge and rerank by similarity. `MAX_FILE_QUERIES` bounds the DB
  // round trips for large diffs; the embed call itself batches every text in
  // one request regardless of count.
  const MAX_FILE_QUERIES = 12;
  let candidateDecisions: ReviewPreamble['candidateDecisions'] = [];
  if (deps.decisions && fileChanges.length > 0) {
    const { repo, embedder, orgId, repoId, attribution } = deps.decisions;

    const sectionsByPath = new Map(keptSections.map((s) => [s.path, s]));
    const rankedFiles = [...fileChanges]
      .sort((a, b) => b.additions + b.deletions - (a.additions + a.deletions))
      .slice(0, MAX_FILE_QUERIES);
    const perFileTexts = rankedFiles.map((f) => {
      const section = sectionsByPath.get(f.path);
      return [
        f.path,
        f.gist,
        ...changedExportedSymbols.filter((s) => s.filePath === f.path).map((s) => s.name),
        section ? extractChangedContent(section.raw) : '',
      ].join(' ');
    });
    const wholeDiffText = [
      ...changedExportedSymbols.map((s) => s.name),
      ...fileChanges.map((f) => f.path),
      ...fileChanges.map((f) => f.gist),
    ].join(' ');

    const embedded = await embedder.embed({
      texts: [...perFileTexts, wholeDiffText],
      kind: 'query',
      attribution: { ...attribution, orgId, repoId, operation: 'preamble-search-embed' },
    });
    const queryPaths: (string[] | undefined)[] = [
      ...rankedFiles.map((f) => [f.path]),
      fileChanges.map((f) => f.path),
    ];

    const best = new Map<string, ReviewPreamble['candidateDecisions'][number]>();
    for (const [i, queryEmbedding] of embedded.embeddings.entries()) {
      if (!queryEmbedding) continue;
      const query: DecisionSearchQuery = {
        orgId,
        repoId,
        queryEmbedding,
        paths: queryPaths[i],
        statuses: ['ACTIVE'],
        limit: 5,
      };
      const hits = await repo.search(query);
      for (const hit of hits) {
        const similarity = hit.similarity ?? 0;
        const existing = best.get(hit.decision.id);
        if (!existing || (existing.similarity ?? 0) < similarity) {
          best.set(hit.decision.id, {
            id: hit.decision.id,
            title: hit.decision.title,
            rationale: hit.decision.rationale,
            similarity: hit.similarity,
          });
        }
      }
    }
    candidateDecisions = Array.from(best.values())
      .sort((a, b) => (b.similarity ?? 0) - (a.similarity ?? 0))
      .slice(0, 5);
  }

  // 7. Assemble and validate.
  return reviewPreambleSchema.parse({
    changedExportedSymbols,
    affectedProcesses: changes.affectedProcesses,
    risk: changes.risk,
    preSeededCandidates,
    candidateDecisions,
    fileChanges,
    strippedDiff,
    strippedPaths,
  } satisfies ReviewPreamble);
}
