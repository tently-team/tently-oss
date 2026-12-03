/**
 * Service detection — the worker's I/O half of building a repo's service
 * manifest.
 *
 * `collectRepoStructure` finds the repo's units and renders a compact listing.
 * A unit is either a **package manifest** (`package.json`, `go.mod`,
 * `Cargo.toml`, `pyproject.toml`, `pom.xml`, `*.csproj`, …) or, for the parts of
 * a repo no manifest describes, a **bulk directory** — a top-level directory
 * holding enough files to be a slice of the system on its own. The second pass
 * is what makes this work outside the JS world: a Go monorepo's `pkg/` and a
 * server-rendered `public/` have no manifest anywhere, and a manifest-only sweep
 * reports them as if they did not exist, which files every decision scoped to
 * them under "Repo-wide".
 *
 * `detectServices` hands that listing to the LLM classifier (`@repo/llm`'s
 * `classifyServices`) and, when the model is unconfigured or returns nothing,
 * falls back to a structural manifest so the dashboard's Service view still
 * groups by unit — never worse than today's path grouping. Nothing here
 * persists source (CLAUDE.md §6): only the resulting manifest is stored.
 *
 * Files come from the indexer's `RepoFileSource` rather than a checkout, so this
 * needs no clone: discovery is a path filter over a tree listing the indexer has
 * already fetched, and only the matching manifests are read.
 */
import type { CallAttribution, ServiceManifest } from '@repo/core';
import { type GetModel, classifyServices } from '@repo/llm';
import { mapLimit } from './concurrency.js';
import type { RepoFileSource } from './indexer.js';

/**
 * Path segments never considered — build output, vendored deps and test data
 * hold no manifest signal, and a vendor tree would otherwise swamp the listing
 * with other people's packages. Dot-directories (`.git`, `.turbo`, `.github`,
 * `.citools`) are excluded by rule in {@link isNoise} rather than listed here.
 */
const IGNORED_DIRS = new Set([
  'node_modules',
  'vendor',
  'third_party',
  'dist',
  'build',
  'out',
  'target',
  'bin',
  'obj',
  'coverage',
  'testdata',
  'fixtures',
  '__fixtures__',
  '__pycache__',
  'venv',
  'env',
  'tmp',
]);

/** How deep to look for package manifests — monorepo units live shallow. */
const MAX_DEPTH = 4;

/** Manifest reads in flight at once (each is a request over the API source). */
const MANIFEST_READ_CONCURRENCY = 8;

/** Files a manifest-less top-level directory needs before it counts as a unit. */
const MIN_DIR_FILES = 25;

/** Ceiling on bulk-directory units, so a sprawling repo can't crowd out manifests. */
const MAX_DIR_UNITS = 24;

/**
 * Dependency-name patterns → the role signal they imply. Kept small and
 * high-signal; the LLM does the real classification, these are hints in the
 * listing (and drive nothing else). Covers the ecosystems whose manifests we
 * parse dependencies out of — npm and Go.
 */
const DEP_SIGNALS: ReadonlyArray<[RegExp, string]> = [
  // npm
  [/^(react|react-dom|next|vue|svelte|@remix|solid-js)$/, 'frontend framework'],
  [/^(fastify|express|@nestjs\/|koa|hono)/, 'http/api framework'],
  [/^(pg-boss|bullmq|bull|bee-queue)$/, 'background worker / queue'],
  [/^(ai|@ai-sdk\/|@openrouter\/|@anthropic-ai\/|openai|@modelcontextprotocol\/sdk)/, 'ai / agent'],
  [/^(prisma|@prisma\/|drizzle-orm|kysely|typeorm)/, 'database / orm'],
  [/^(react-email|@react-email\/|resend|nodemailer)/, 'email'],
  // Go
  [
    /^github\.com\/(gin-gonic\/gin|gorilla\/mux|go-chi\/chi|labstack\/echo|gofiber)/,
    'http/api framework',
  ],
  [
    /^(k8s\.io\/(apiserver|apimachinery|client-go)|sigs\.k8s\.io\/controller-runtime)/,
    'kubernetes api server',
  ],
  [/^github\.com\/grafana\/grafana-app-sdk/, 'app platform app'],
  [/^(gorm\.io\/|github\.com\/(jmoiron\/sqlx|ent\/ent|uptrace\/bun))/, 'database / orm'],
  [/^github\.com\/(hibiken\/asynq|riverqueue\/river|robfig\/cron)/, 'background worker / queue'],
  [/^github\.com\/prometheus\/client_golang/, 'metrics / instrumentation'],
  [/^github\.com\/spf13\/cobra/, 'cli'],
];

/** One unit discovered in the repo — a package manifest, or a bulk directory. */
export interface RepoUnit {
  /** Repo-relative directory, e.g. `apps/api` (`.` for the repo root). */
  path: string;
  /** The unit's own name, when its manifest declares one. */
  name?: string;
  /** Glob this unit owns, e.g. `apps/api/**` (`**` for the root package). */
  glob: string;
  /**
   * Where the unit came from: the ecosystem tags of the manifests that define it
   * (`go`, `node`, …), or `files` for a manifest-less bulk directory.
   */
  kind: string;
  /** Human-readable role hints derived from dependencies. */
  signals: string[];
  /** File count — set on bulk directories, where size is the only signal. */
  files?: number;
  /** Number of manifest units nested below this one (containers only). */
  contains?: number;
}

/** What one manifest tells us: a name (maybe) and its dependency names. */
interface ManifestFacts {
  name?: string;
  deps: string[];
}

interface Ecosystem {
  /** Short tag shown in the listing. */
  tag: string;
  /** True when this filename is one of the ecosystem's unit manifests. */
  matches(basename: string): boolean;
  /**
   * Extract the unit's name and dependency names, or `null` to reject the unit
   * outright (a `package.json` with no `name` is tooling config, not a package).
   */
  parse(raw: string, basename: string): ManifestFacts | null;
}

/** First `name = "value"` / `name: "value"` style assignment in a TOML-ish body. */
function tomlString(raw: string, key: string): string | undefined {
  return new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']+)["']`, 'm').exec(raw)?.[1];
}

/** Strip a filename's extension: `Api.csproj` → `Api`. */
function stem(basename: string): string {
  return basename.replace(/\.[^.]+$/, '');
}

/**
 * The manifests that mark a unit, in the order their tags are reported. Every
 * `parse` is best-effort and must not throw for malformed input — a repo can
 * hold anything, and one bad file must not cost us the rest of the listing.
 */
const ECOSYSTEMS: readonly Ecosystem[] = [
  {
    tag: 'node',
    matches: (b) => b === 'package.json',
    parse(raw) {
      let pkg: { name?: string; dependencies?: object; devDependencies?: object };
      try {
        pkg = JSON.parse(raw);
      } catch {
        return null; // malformed package.json — skip this unit
      }
      // A nameless package.json is a config holder (a webpack dir, a CI action),
      // not a workspace unit. Historic behavior, kept deliberately.
      if (!pkg.name) return null;
      return { name: pkg.name, deps: Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }) };
    },
  },
  {
    tag: 'go',
    matches: (b) => b === 'go.mod',
    parse(raw) {
      const name = /^\s*module\s+(\S+)/m.exec(raw)?.[1];
      // Both `require x v1` and the `require ( … )` block reduce to "first token
      // on a line that looks like a module path followed by a version".
      const deps = [
        ...raw.matchAll(/^\s*(?:require\s+)?([a-z0-9.\-/]+\.[a-z]{2,}\/\S+)\s+v\S+/gm),
      ].map((m) => m[1] as string);
      return { name, deps };
    },
  },
  {
    tag: 'rust',
    matches: (b) => b === 'Cargo.toml',
    parse: (raw) => ({ name: tomlString(raw, 'name'), deps: [] }),
  },
  {
    tag: 'python',
    matches: (b) => b === 'pyproject.toml' || b === 'setup.py',
    parse: (raw, b) => ({ name: b === 'setup.py' ? undefined : tomlString(raw, 'name'), deps: [] }),
  },
  {
    tag: 'java',
    matches: (b) => b === 'pom.xml' || b === 'build.gradle' || b === 'build.gradle.kts',
    parse: (raw, b) => ({
      name: b === 'pom.xml' ? /<artifactId>([^<]+)<\/artifactId>/.exec(raw)?.[1] : undefined,
      deps: [],
    }),
  },
  {
    tag: 'dotnet',
    matches: (b) => /\.(cs|fs|vb)proj$/.test(b),
    parse: (_raw, b) => ({ name: stem(b), deps: [] }),
  },
  {
    tag: 'php',
    matches: (b) => b === 'composer.json',
    parse(raw) {
      try {
        return { name: (JSON.parse(raw) as { name?: string }).name, deps: [] };
      } catch {
        return { deps: [] };
      }
    },
  },
  {
    tag: 'ruby',
    matches: (b) => b === 'Gemfile' || b.endsWith('.gemspec'),
    parse: (_raw, b) => ({ name: b === 'Gemfile' ? undefined : stem(b), deps: [] }),
  },
];

function signalsFor(deps: readonly string[]): string[] {
  const out = new Set<string>();
  for (const dep of deps) {
    for (const [re, label] of DEP_SIGNALS) if (re.test(dep)) out.add(label);
  }
  return [...out];
}

/** The ecosystem a filename belongs to, or null when it marks nothing. */
function ecosystemFor(basename: string): Ecosystem | null {
  return ECOSYSTEMS.find((e) => e.matches(basename)) ?? null;
}

/** True when any segment is build output, vendored, or a dot-directory. */
function isNoise(dirs: readonly string[]): boolean {
  return dirs.some((d) => IGNORED_DIRS.has(d) || d.startsWith('.'));
}

/** Repo-relative directory of a path, `.` for a root-level file. */
function dirOf(path: string): string {
  return path.split('/').slice(0, -1).join('/') || '.';
}

function globFor(dir: string): string {
  return dir === '.' ? '**' : `${dir}/**`;
}

/** True when `ancestor` is a proper parent directory of `dir` (root excluded). */
function isAncestor(ancestor: string, dir: string): boolean {
  if (ancestor === '.' || ancestor === dir) return false;
  return dir.startsWith(`${ancestor}/`);
}

/**
 * Manifest units: one per directory holding a recognized package manifest.
 * A directory with two manifests (a Go module that also ships a `package.json`)
 * is one unit reporting both tags.
 */
async function manifestUnits(
  source: RepoFileSource,
  paths: readonly string[],
): Promise<RepoUnit[]> {
  const candidates = paths
    .filter((p) => {
      const segments = p.split('/');
      const basename = segments[segments.length - 1] as string;
      if (ecosystemFor(basename) === null) return false;
      const dirs = segments.slice(0, -1);
      if (dirs.length > MAX_DEPTH) return false;
      return !isNoise(dirs);
    })
    .sort();

  const read = await mapLimit(candidates, MANIFEST_READ_CONCURRENCY, async (path) => ({
    path,
    raw: await source.read(path).catch(() => null),
  }));

  // Keyed by directory so two manifests in one place merge into one unit.
  const byDir = new Map<string, RepoUnit>();
  for (const { path, raw } of read) {
    if (raw === null) continue;
    const basename = path.split('/').pop() as string;
    const ecosystem = ecosystemFor(basename);
    if (ecosystem === null) continue;
    let facts: ManifestFacts | null;
    try {
      facts = ecosystem.parse(raw, basename);
    } catch {
      continue; // a parser must never cost us the listing
    }
    if (facts === null) continue;

    const dir = dirOf(path);
    const existing = byDir.get(dir);
    const signals = signalsFor(facts.deps);
    if (existing) {
      existing.kind = `${existing.kind}, ${ecosystem.tag}`;
      existing.name ??= facts.name;
      existing.signals = [...new Set([...existing.signals, ...signals])];
      continue;
    }
    byDir.set(dir, {
      path: dir,
      name: facts.name,
      glob: globFor(dir),
      kind: ecosystem.tag,
      signals,
    });
  }

  return [...byDir.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Bulk-directory units: the top-level directories that hold real code but no
 * manifest of their own. Without these a Go/Rails/Django repo — or any repo
 * whose backend is a plain source tree — reaches the classifier as a handful of
 * tooling packages, and every decision about the actual system lands in
 * "Repo-wide".
 *
 * Only depth-1 directories are considered, deliberately: it is the level a
 * developer names ("`pkg`", "`public`"), it is bounded by the repo's own shape,
 * and going deeper trades a listing the model can hold for one it has to skim.
 * A directory that is *already* a manifest unit, or that sits inside one, is
 * left to that unit.
 */
export function bulkDirectoryUnits(
  paths: readonly string[],
  units: readonly RepoUnit[],
): RepoUnit[] {
  const fileCount = new Map<string, number>();
  for (const path of paths) {
    const segments = path.split('/');
    if (segments.length < 2) continue; // root-level file — belongs to no directory
    const top = segments[0] as string;
    if (isNoise(segments.slice(0, -1))) continue;
    fileCount.set(top, (fileCount.get(top) ?? 0) + 1);
  }

  const candidates: RepoUnit[] = [];
  for (const [dir, files] of fileCount) {
    if (files < MIN_DIR_FILES) continue;
    // Covered by a manifest at or above this directory.
    if (units.some((u) => u.path === dir || isAncestor(u.path, dir))) continue;
    const contains = units.filter((u) => isAncestor(dir, u.path)).length;
    candidates.push({
      path: dir,
      glob: globFor(dir),
      kind: 'files',
      signals: [],
      files,
      ...(contains > 0 ? { contains } : {}),
    });
  }

  // Biggest first for the cap, then by path so a run is reproducible.
  return candidates
    .sort((a, b) => (b.files ?? 0) - (a.files ?? 0))
    .slice(0, MAX_DIR_UNITS)
    .sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Find the repo's units: every directory holding a recognized package manifest
 * (see {@link ECOSYSTEMS}) no deeper than {@link MAX_DEPTH}, plus the top-level
 * directories that hold code but no manifest. Best-effort throughout — an
 * unreadable or malformed manifest is skipped, never thrown.
 *
 * Discovery is a filter over `source.list()`, so the candidate set is decided
 * from paths alone and only the surviving manifests are actually read. Results
 * are sorted by path so a run is reproducible regardless of listing order.
 */
export async function collectRepoStructure(source: RepoFileSource): Promise<RepoUnit[]> {
  const paths = await source.list();
  const units = await manifestUnits(source, paths);
  return [...units, ...bulkDirectoryUnits(paths, units)].sort((a, b) =>
    a.path.localeCompare(b.path),
  );
}

/** Render the units into the untrusted listing the classifier reads. */
export function renderStructure(units: RepoUnit[]): string {
  return units
    .map((u) => {
      const bits = [`path: ${u.glob}`];
      if (u.name) bits.push(`name: ${u.name}`);
      bits.push(`lang: ${u.kind}`);
      if (u.files !== undefined) bits.push(`files: ${u.files}`);
      if (u.contains !== undefined) bits.push(`contains: ${u.contains} units`);
      if (u.signals.length) bits.push(`signals: ${u.signals.join(', ')}`);
      return `- ${bits.join('; ')}`;
    })
    .join('\n');
}

/**
 * Structural fallback manifest — one service per unit, keyed and labeled by its
 * path. Mirrors the dashboard's historic path grouping so the feature degrades
 * to "never worse" when the LLM is unconfigured or unhelpful.
 *
 * A bulk directory that holds units is dropped: when `apps/` is only how twenty
 * Go modules are filed, the modules are the services and `apps/**` would never
 * be the answer for any decision inside them. A *manifest* unit that nests
 * another is kept — `pkg/plugins` is a real package even though
 * `pkg/plugins/codegen` lives inside it, and the nested glob wins on specificity
 * where they overlap.
 */
export function heuristicManifest(units: RepoUnit[]): ServiceManifest {
  const seen = new Set<string>();
  const manifest: ServiceManifest = [];
  for (const u of units) {
    if (u.path === '.') continue; // the root package spans everything — that's Repo-wide
    if (u.contains !== undefined) continue; // a filing directory, not a unit
    const key = u.path
      .replace(/[^a-z0-9]+/gi, '-')
      .toLowerCase()
      .replace(/^-+|-+$/g, '');
    if (!key || seen.has(key)) continue;
    seen.add(key);
    manifest.push({ key, label: u.path, description: u.name ?? '', globs: [u.glob] });
  }
  return manifest;
}

/**
 * Detect a repo's services from its files. Runs the LLM classifier over the
 * structure listing and falls back to {@link heuristicManifest} when the model
 * returns nothing (no-op/unconfigured model, empty response). Returns `[]` only
 * when the repo has no units at all.
 */
export async function detectServices(args: {
  source: RepoFileSource;
  getModel: GetModel;
  systemPrompt: string;
  attribution?: CallAttribution;
  onError?: (err: unknown) => void;
}): Promise<ServiceManifest> {
  const units = await collectRepoStructure(args.source);
  if (units.length === 0) return [];

  const classified = await classifyServices({
    getModel: args.getModel,
    systemPrompt: args.systemPrompt,
    structure: renderStructure(units),
    attribution: args.attribution,
    onError: args.onError,
  });

  return classified.length > 0 ? classified : heuristicManifest(units);
}
