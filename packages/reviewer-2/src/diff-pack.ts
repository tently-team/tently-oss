/**
 * The diff the agent reads. A raw diff clipped at a character budget spends the
 * budget in file order: a lockfile or a generated bundle can push the changed
 * source out of view. Here the diff is split per file, lockfiles, generated and
 * binary files are left out, and the rest is packed whole in risk order (source
 * that changed existing lines first, then new source, config, tests, docs) until
 * the budget is spent. Every file that is not shown is named, with its line
 * counts, so the agent knows it changed and can read it.
 */

/** How a changed file is treated when the diff is packed. */
export type DiffFileKind = 'source' | 'config' | 'test' | 'docs' | 'noise';

/** One file's section of a unified diff. */
export interface DiffFile {
  /** Post-image path (the pre-image path for a deletion). */
  path: string;
  /** The section's text, from its `diff --git` header to the next one. */
  text: string;
  added: number;
  removed: number;
  kind: DiffFileKind;
}

/** The packed diff and the files it leaves out. */
export interface PackedDiff {
  /** The files shown, in risk order, followed by a note naming every file left out. */
  text: string;
  /** Every reviewable file (not noise), in risk order. */
  files: DiffFile[];
  /** Reviewable files left out for length. */
  omitted: DiffFile[];
  /** Lockfiles, generated and binary files, never shown. */
  noise: DiffFile[];
}

const LOCKFILE =
  /(^|\/)(pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?|Cargo\.lock|Gemfile\.lock|composer\.lock|poetry\.lock|Pipfile\.lock|uv\.lock|go\.sum|flake\.lock|packages\.lock\.json)$/;
const GENERATED =
  /(^|\/)(dist|\.next|coverage|vendor|__generated__|generated)\/|\.min\.(js|css)$|\.(map|snap)$|\.generated\.\w+$/;
const BINARY =
  /\.(png|jpe?g|gif|ico|webp|avif|bmp|pdf|woff2?|ttf|otf|eot|mp3|mp4|webm|mov|zip|gz|tgz|jar|wasm)$/i;
const TEST =
  /(\.test|\.spec|\.e2e)\.[cm]?[jt]sx?$|_test\.(go|py)$|(^|\/)(test_[^/]+\.py)$|(^|\/)(__tests__|__mocks__|__fixtures__|tests?|e2e|fixtures?|testdata)\//;
const DOCS = /\.(md|mdx|rst|txt|adoc)$|(^|\/)(docs?)\//i;
const CONFIG =
  /(^|\/)(package\.json|tsconfig[^/]*\.json|\.nvmrc|\.node-version|Dockerfile[^/]*|docker-compose[^/]*\.ya?ml|\.env[^/]*)$|(^|\/)\.github\/|\.(ya?ml|toml|ini|cfg)$/;

/** Classify a changed path. Order matters: a test's snapshot is noise, a doc in a test dir a test. */
export function classifyPath(path: string): DiffFileKind {
  if (LOCKFILE.test(path) || GENERATED.test(path) || BINARY.test(path)) return 'noise';
  if (TEST.test(path)) return 'test';
  if (DOCS.test(path)) return 'docs';
  if (CONFIG.test(path)) return 'config';
  return 'source';
}

/** Split a unified diff into its per-file sections. Text before the first header is dropped. */
export function splitDiff(diff: string): DiffFile[] {
  const out: DiffFile[] = [];
  const starts = [...diff.matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gm)];
  starts.forEach((m, i) => {
    const start = m.index ?? 0;
    const end = starts[i + 1]?.index ?? diff.length;
    const text = diff.slice(start, end).replace(/\n+$/, '');
    const deleted = /^\+\+\+ \/dev\/null$/m.test(text);
    const path = (deleted ? m[1] : m[2]) ?? '';
    let added = 0;
    let removed = 0;
    for (const line of text.split('\n')) {
      if (line.startsWith('+') && !line.startsWith('+++ ')) added++;
      else if (line.startsWith('-') && !line.startsWith('--- ')) removed++;
    }
    const binary = /^(Binary files .* differ|GIT binary patch)$/m.test(text);
    out.push({ path, text, added, removed, kind: binary ? 'noise' : classifyPath(path) });
  });
  return out;
}

const KIND_RANK: Record<DiffFileKind, number> = {
  source: 0,
  config: 2,
  test: 3,
  docs: 4,
  noise: 5,
};

/**
 * Risk order: source that changes existing lines (it can break what callers
 * relied on), then new source, config, tests, docs. Stable within a rank.
 */
function riskRank(f: DiffFile): number {
  return f.kind === 'source' && f.removed === 0 ? 1 : KIND_RANK[f.kind];
}

/** Files named in the "not shown" note before the rest are counted. */
const MAX_NAMED = 30;

function label(f: DiffFile): string {
  return `\`${f.path}\` (+${f.added} −${f.removed})`;
}

function named(files: DiffFile[]): string {
  const shown = files.slice(0, MAX_NAMED).map(label).join(', ');
  const more = files.length - MAX_NAMED;
  return more > 0 ? `${shown}, and ${more} more` : shown;
}

/**
 * Cut one oversized file section at a hunk boundary within `budget`, so the
 * agent never reads half a hunk. Falls back to a line boundary.
 */
function clipSection(f: DiffFile, budget: number): string {
  const head = f.text.slice(0, budget);
  const hunk = head.lastIndexOf('\n@@');
  const cut = hunk > 0 ? hunk : head.lastIndexOf('\n');
  const kept = f.text.slice(0, cut > 0 ? cut : budget);
  return `${kept}\n... [rest of ${f.path} not shown; read the file for the rest of the change]`;
}

/** Pack `diff` into `budget` characters: noise out, risk order, whole files where they fit. */
export function packDiff(diff: string, budget: number): PackedDiff {
  const all = splitDiff(diff);
  if (all.length === 0) {
    const t = diff.trim();
    const text = t.length > budget ? `${t.slice(0, budget).trimEnd()}\n... [truncated]` : t;
    return { text, files: [], omitted: [], noise: [] };
  }
  const noise = all.filter((f) => f.kind === 'noise');
  const files = all
    .map((f, i) => ({ f, i }))
    .filter(({ f }) => f.kind !== 'noise')
    .sort((a, b) => riskRank(a.f) - riskRank(b.f) || a.i - b.i)
    .map(({ f }) => f);

  const shown: string[] = [];
  const omitted: DiffFile[] = [];
  let left = budget;
  for (const f of files) {
    if (f.text.length + 2 <= left) {
      shown.push(f.text);
      left -= f.text.length + 2;
    } else if (shown.length === 0) {
      // The riskiest file alone is over budget: show as much of it as fits.
      shown.push(clipSection(f, budget));
      left = 0;
    } else {
      omitted.push(f);
    }
  }

  const notes: string[] = [];
  if (omitted.length > 0) {
    notes.push(
      `Changed but not shown, to keep the diff short (read them with read_file_context): ${named(omitted)}.`,
    );
  }
  if (noise.length > 0) {
    notes.push(`Lockfiles, generated and binary files, not shown: ${named(noise)}.`);
  }
  const text = [shown.join('\n\n'), ...notes].filter(Boolean).join('\n\n');
  return { text, files, omitted, noise };
}

/** The reviewable files' paths (no noise), riskiest first — what the graph is asked about. */
export function reviewPaths(diff: string): string[] {
  return splitDiff(diff)
    .map((f, i) => ({ f, i }))
    .filter(({ f }) => f.kind !== 'noise')
    .sort((a, b) => riskRank(a.f) - riskRank(b.f) || a.i - b.i)
    .map(({ f }) => f.path);
}
