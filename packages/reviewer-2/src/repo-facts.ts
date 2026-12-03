/**
 * Repo facts the harness gathers before the agent starts, from the diff and the
 * checkout alone (no model call). Each one names something the agent would
 * otherwise have to think to look for:
 *
 * - **Removed names still in use**: identifiers and string literals that appear
 *   only on the diff's removed lines yet still occur in the code after the PR.
 *   A leftover reference to a dropped column, option or export is a regression
 *   the diff itself never shows. A deleted file's exports count, since its lines
 *   are all removed lines.
 * - **Public surface**: changed symbols a published package exports, whose
 *   callers can live outside this repository.
 * - **What the repo supports**: the runtime and module facts its manifests
 *   declare, which decide whether a Node API or a module-format change holds.
 */

import type { ImpactZone, WorkspaceHit, WorkspacePort } from './ports.js';

/** Removed names searched for, longest first; more is noise. */
export const MAX_REMOVED_NAMES = 40;
/** A name the code still uses in more places than this is too common to point at anything. */
export const MAX_NAME_HITS = 25;
/** Results one search may return before common names are dropped and it runs again. */
const SEARCH_CAP = 2000;
/** Names listed in the section, and hits shown per name. */
const MAX_LISTED_NAMES = 10;
const MAX_HITS_PER_NAME = 3;

/** Words that are syntax or ubiquitous, never a meaningful leftover. */
const COMMON = new Set(
  (
    'abstract async await boolean break case catch class const constructor continue debugger ' +
    'declare default delete else enum export extends false finally function implements import ' +
    'infer instanceof interface keyof let module namespace never new null number object ' +
    'package private protected public readonly require return satisfies static string super ' +
    'switch symbol this throw true type typeof undefined unknown void while with yield from ' +
    'void self props state value values data error result response request options config ' +
    'args params index item items name length then else self test expect describe console'
  ).split(' '),
);

/**
 * Removed (`-`) and added (`+`) code lines of a unified diff, headers and comments
 * excluded. Block comments are tracked per side, since a deleted doc comment's
 * prose lines carry no `*` prefix of their own.
 */
function diffSides(diff: string): { removed: string[]; added: string[] } {
  const removed: string[] = [];
  const added: string[] = [];
  const inBlock = { '-': false, '+': false };
  for (const line of diff.split('\n')) {
    if (line.startsWith('---') || line.startsWith('+++')) continue;
    const side = line[0];
    if (side !== '-' && side !== '+') continue;
    const code = codeOf(line.slice(1), inBlock, side);
    if (code.trim()) (side === '-' ? removed : added).push(code);
  }
  return { removed, added };
}

/** The code on a line with comments removed, carrying block-comment state across lines. */
function codeOf(line: string, inBlock: Record<'-' | '+', boolean>, side: '-' | '+'): string {
  let out = '';
  let rest = line;
  while (rest) {
    if (inBlock[side]) {
      const end = rest.indexOf('*/');
      if (end < 0) return out;
      inBlock[side] = false;
      rest = rest.slice(end + 2);
      continue;
    }
    const start = rest.indexOf('/*');
    const lineComment = rest.search(/(^|\s)(\/\/|#)/);
    if (lineComment >= 0 && (start < 0 || lineComment < start))
      return out + rest.slice(0, lineComment);
    if (start < 0) return out + rest;
    out += rest.slice(0, start);
    inBlock[side] = true;
    rest = rest.slice(start + 2);
  }
  return out;
}

/**
 * A name specific enough to search for: camelCase, PascalCase, snake_case, or
 * carrying a digit or `$`. A plain lowercase word (`child`, `hook`) matches prose
 * and unrelated code everywhere.
 */
const isSpecific = (t: string) => /[a-z][A-Z]|_|\d|\$/.test(t) || /^[A-Z][a-z]+[A-Z]/.test(t);

/**
 * Specific identifiers and short string-literal names on a line. A quoted name
 * (`'feature_tags'`) counts as written; words inside prose strings are skipped.
 */
function tokensOf(line: string): string[] {
  const out: string[] = [];
  for (const m of line.matchAll(/(['"`])([A-Za-z_][\w.-]{3,40})\1/g)) if (m[2]) out.push(m[2]);
  const code = line.replace(/(['"`])(?:\\.|(?!\1).)*\1/g, ' ');
  out.push(...(code.match(/[A-Za-z_$][\w$]{3,}/g) ?? []).filter(isSpecific));
  return out;
}

/** Source files a leftover reference can break. */
const SOURCE_FILE =
  /\.(?:[cm]?[jt]sx?|vue|svelte|astro|py|go|rb|java|kt|rs|php|cs|swift|sql|prisma|graphql|gql|json)$/i;

/** A test file (by directory or name), whose uses matter less than production code's. */
export const isTestPath = (p: string) =>
  /(^|\/)(__tests__|__mocks__|tests?|e2e|playwright)\/|\.(test|spec|e2e)\.[cm]?[jt]sx?$/.test(p);

/** Lockfiles and generated release notes: never code a reference lives in. */
const NOT_CODE_FILE =
  /(^|\/)(yarn\.lock|pnpm-lock\.yaml|package-lock\.json|bun\.lockb?|LICENSE[^/]*|CHANGELOG[^/]*)$/i;

/** A hit in code: a source file, not a lockfile, vendored or built file, doc or comment line. */
export function isCodeHit(hit: WorkspaceHit): boolean {
  const p = hit.path;
  if (!SOURCE_FILE.test(p) || NOT_CODE_FILE.test(p)) return false;
  if (hit.text.length > 400) return false; // minified or generated
  if (/^\s*(\/\/|\/?\*|#)/.test(hit.text)) return false; // a comment line
  if (/(^|\/)(\.yarn|vendor|dist|build|out|coverage|\.next|node_modules)\//.test(p)) return false;
  return !/\.(md|mdx|txt|snap|map|min\.js)$/i.test(p);
}

/** Hits worth showing for removed names: code, not tests. */
export const isSourceHit = (hit: WorkspaceHit) => isCodeHit(hit) && !isTestPath(hit.path);

/**
 * Names that occur on removed lines and nowhere on added lines: what the PR took
 * out. Longest first, so specific names win over generic ones.
 */
export function removedNames(diff: string): string[] {
  const { removed, added } = diffSides(diff);
  const kept = new Set(added.flatMap(tokensOf));
  const gone = new Set<string>();
  for (const line of removed) {
    for (const t of tokensOf(line)) {
      if (!kept.has(t) && !COMMON.has(t.toLowerCase())) gone.add(t);
    }
  }
  return [...gone].sort((a, b) => b.length - a.length).slice(0, MAX_REMOVED_NAMES);
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordRegex = (name: string) => new RegExp(`(^|[^\\w$])${escapeRegex(name)}($|[^\\w$])`);

/**
 * The section listing removed names the code still uses, or undefined when there
 * are none (or the workspace cannot search). One search covers every name.
 */
export async function removedNamesStillUsed(
  diff: string,
  workspace: WorkspacePort,
): Promise<string | undefined> {
  const grep = workspace.grep?.bind(workspace);
  if (!grep) return undefined;
  let names = removedNames(diff);
  const byName = new Map<string, WorkspaceHit[]>();
  // One search for every name. If a common name fills the result cap, drop the
  // names already too common to matter and search again for the rest.
  for (let pass = 0; pass < 3 && names.length > 0; pass++) {
    const pattern = `(^|[^\\w$])(${names.map(escapeRegex).join('|')})($|[^\\w$])`;
    let hits: WorkspaceHit[];
    try {
      hits = await grep({ pattern, maxResults: SEARCH_CAP });
    } catch {
      return undefined;
    }
    const common: string[] = [];
    const source = hits.filter(isSourceHit);
    for (const name of names) {
      const re = wordRegex(name);
      const own = source.filter((h) => re.test(h.text));
      if (own.length > MAX_NAME_HITS) common.push(name);
      else if (own.length > 0) byName.set(name, own);
    }
    if (hits.length < SEARCH_CAP) break;
    names = names.filter((n) => !common.includes(n) && !byName.has(n));
  }
  if (byName.size === 0) return undefined;
  const lines = ['## NAMES THIS PR REMOVED THAT THE CODE STILL USES'];
  for (const [name, own] of [...byName].slice(0, MAX_LISTED_NAMES)) {
    const shown = own
      .slice(0, MAX_HITS_PER_NAME)
      .map((h) => `${h.path}:${h.line} \`${h.text.trim().slice(0, 120)}\``);
    const more =
      own.length > MAX_HITS_PER_NAME ? `, and ${own.length - MAX_HITS_PER_NAME} more` : '';
    lines.push(`- \`${name}\`: ${shown.join('; ')}${more}`);
  }
  lines.push(
    'These names appear only on removed (`-`) lines of the diff, yet the code after the PR ' +
      'still uses them. Each is either a reference the PR forgot to update, which breaks, or ' +
      'an unrelated use of the same name; read the line to tell which.',
  );
  return lines.join('\n');
}

/** Parent directories of a repo-relative path, nearest first, ending at the root (''). */
function parentDirs(path: string): string[] {
  const parts = path.split('/').slice(0, -1);
  const dirs: string[] = [];
  for (let i = parts.length; i >= 0; i--) dirs.push(parts.slice(0, i).join('/'));
  return dirs;
}

type Manifest = Record<string, unknown> & { path: string };

/** Reads manifests once per directory. */
class Manifests {
  private readonly cache = new Map<string, Promise<Manifest | undefined>>();
  constructor(private readonly workspace: WorkspacePort) {}

  /** The package.json in `dir`, parsed, or undefined. */
  at(dir: string): Promise<Manifest | undefined> {
    const path = dir ? `${dir}/package.json` : 'package.json';
    let hit = this.cache.get(path);
    if (!hit) {
      hit = this.workspace.readFile(path).then(
        (f) => {
          if (!f.exists || !f.text) return undefined;
          try {
            return { ...(JSON.parse(f.text) as Record<string, unknown>), path };
          } catch {
            return undefined;
          }
        },
        () => undefined,
      );
      this.cache.set(path, hit);
    }
    return hit;
  }

  /** The nearest package.json at or above `filePath`'s directory. */
  async nearest(filePath: string): Promise<Manifest | undefined> {
    for (const dir of parentDirs(filePath)) {
      const m = await this.at(dir);
      if (m) return m;
    }
    return undefined;
  }
}

/** True when `text` exports `name` (a declaration or an export list). */
export function exportsName(text: string, name: string): boolean {
  const n = escapeRegex(name);
  return (
    new RegExp(
      `export\\s+(?:default\\s+)?(?:declare\\s+)?(?:async\\s+)?(?:abstract\\s+)?(?:function\\*?|const|let|var|class|interface|type|enum)\\s+${n}\\b`,
    ).test(text) || new RegExp(`export\\s*(?:type\\s*)?\\{[^}]*\\b${n}\\b[^}]*\\}`).test(text)
  );
}

/**
 * Changed symbols a published package exports, as `path::name` keys. Published
 * means the nearest package.json has a name and is not private.
 */
export async function publicSymbols(
  zone: ImpactZone | undefined,
  workspace: WorkspacePort,
): Promise<Set<string>> {
  const out = new Set<string>();
  if (!zone) return out;
  const manifests = new Manifests(workspace);
  const texts = new Map<string, Promise<string>>();
  const textOf = (path: string) => {
    let t = texts.get(path);
    if (!t) {
      t = workspace.readFile(path).then(
        (f) => f.text ?? '',
        () => '',
      );
      texts.set(path, t);
    }
    return t;
  };
  await Promise.all(
    zone.changed.map(async (n) => {
      if (!n.filePath) return;
      const pkg = await manifests.nearest(n.filePath);
      if (!pkg || pkg.private === true || typeof pkg.name !== 'string') return;
      if (exportsName(await textOf(n.filePath), n.name)) out.add(`${n.filePath}::${n.name}`);
    }),
  );
  return out;
}

const field = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const record = (v: unknown) =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

/** `{ node: ">=18" }` → `node >=18`. */
function enginesOf(m: Manifest): string | undefined {
  const e = record(m.engines);
  if (!e) return undefined;
  const parts = Object.entries(e)
    .filter(([, v]) => typeof v === 'string')
    .map(([k, v]) => `${k} ${v}`);
  return parts.length > 0 ? parts.join(', ') : undefined;
}

/** A tsconfig's compiler setting, read leniently (tsconfig allows comments). */
function tsSetting(text: string, key: string): string | undefined {
  return new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`).exec(text)?.[1];
}

/**
 * The runtime and module facts the repo's manifests declare, for the root and each
 * package the PR changes, or undefined when nothing is declared.
 */
export async function repoSupport(
  paths: string[],
  workspace: WorkspacePort,
): Promise<string | undefined> {
  const manifests = new Manifests(workspace);
  const read = async (path: string) => {
    try {
      const f = await workspace.readFile(path);
      return f.exists ? (f.text ?? '').trim() : undefined;
    } catch {
      return undefined;
    }
  };
  const lines: string[] = [];
  const root = await manifests.at('');
  if (root) {
    const facts = [
      enginesOf(root) && `engines ${enginesOf(root)}`,
      field(root.type) && `type ${field(root.type)}`,
      field(root.packageManager) && `package manager ${field(root.packageManager)}`,
    ].filter(Boolean);
    if (facts.length > 0) lines.push(`- Repository root: ${facts.join('; ')}`);
  }
  const nodeVersion = (await read('.nvmrc')) ?? (await read('.node-version'));
  if (nodeVersion) lines.push(`- Node version file: ${nodeVersion.split('\n')[0]}`);
  const tsconfig = await read('tsconfig.json');
  if (tsconfig) {
    const facts = ['target', 'module', 'moduleResolution']
      .map((k) => tsSetting(tsconfig, k) && `${k} ${tsSetting(tsconfig, k)}`)
      .filter(Boolean);
    if (facts.length > 0) lines.push(`- TypeScript (root tsconfig): ${facts.join(', ')}`);
  }
  const packages = new Map<string, Manifest>();
  for (const p of paths) {
    const m = await manifests.nearest(p);
    if (m && m.path !== 'package.json') packages.set(m.path, m);
    if (packages.size >= 3) break;
  }
  for (const m of packages.values()) {
    const peers = record(m.peerDependencies);
    const facts = [
      m.private === true ? 'private' : 'published',
      enginesOf(m) && `engines ${enginesOf(m)}`,
      field(m.type) && `type ${field(m.type)}`,
      peers &&
        Object.keys(peers).length > 0 &&
        `peer deps ${Object.keys(peers).slice(0, 8).join(', ')}`,
    ].filter(Boolean);
    lines.push(`- Changed package \`${field(m.name) ?? m.path}\`: ${facts.join('; ')}`);
  }
  if (lines.length === 0) return undefined;
  return [
    '## WHAT THIS REPO SUPPORTS (from its manifests)',
    ...lines,
    'Behaviour that depends on the runtime (a Node API, the module format, browser versus ' +
      'server) has to hold for everything declared here.',
  ].join('\n');
}
