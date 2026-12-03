import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Node, SourceFile } from 'typescript-7/unstable/ast';
import type { API, Project, Snapshot } from 'typescript-7/unstable/sync';

/**
 * TypeScript-compiler-backed direct-caller resolver — the secondary resolver
 * behind the CodeGraph SDK engine.
 *
 * The realistic-scale benchmark measured
 * gitnexus at 57.4% caller recall on this monorepo — 17/26 symbols returned 0
 * callers despite real ones, including same-file calls, all self-reported as
 * "exact". The benchmark's ground-truth oracle used the compiler's
 * find-all-references (the engine behind an IDE's Find All References) and
 * found 100% of the same edges. This module is that oracle generalized to any
 * checked-out TypeScript/JavaScript repo, so the graph adapters can union their
 * depth-1 callers with the compiler's (see `union.ts`).
 *
 * It runs on **TypeScript 7** (the Go compiler, `typescript-7` = the npm
 * `typescript@7.0.2` package under an alias, so this monorepo still BUILDS with
 * TypeScript 5). TypeScript 7 has no in-process LanguageService; its API talks
 * synchronously to a `tsc --api` child process. Measured against the 5.x
 * LanguageService on the same corpora: the
 * same call sites found (100%), program build 0.05–0.07s instead of 0.8–1.0s,
 * 1–7ms per query instead of 4–21ms, and ~125–175 MB in the child instead of
 * +290–390 MB in the worker's own heap. The API is published as `unstable/*`,
 * so the version is pinned exactly.
 *
 * Properties that matter here:
 * - **No install required.** The program covers the repo's source files only;
 *   imports of uninstalled external packages simply don't resolve, which does
 *   not stop reference-finding for repo-internal symbols.
 * - **Dependents, not just calls**, attributed to their innermost NAMED
 *   enclosing function/method/initialized variable — the same shape as a
 *   call-graph caller. A call, `new` or JSX use is a `CALLS` hit; a value use —
 *   a constant read, a function passed as a callback or aliased — is a
 *   `REFERENCES` hit: on the coverage benchmark (worker
 *   `scripts/coverage-bench.ts`) those were nearly every dependent the graph
 *   still missed. Imports, re-exports, type positions, doc comments and other
 *   declarations of the same name are not dependents.
 * - **Never throws.** Every failure mode (no TS sources, too many files, the
 *   compiler binary missing or crashing, declaration not found) returns
 *   `ran: false` with a note — the union layer degrades to graph-only. A slower
 *   or absent secondary resolver must never make `impact()` worse.
 * - **One program per checkout.** Starting the compiler and building the
 *   program is the expensive step, so `createTsResolver` memoizes it; each
 *   `resolve()` reuses it. `close()` stops the child process.
 * - **Nothing written into the checkout.** The project config (an explicit file
 *   list plus workspace path mappings) goes to a private temp directory.
 * - The compiler is imported lazily on first use — non-TS repos never start it.
 */

export interface TsCallerHit {
  /**
   * Enclosing caller name; `Class.method` for methods; `(module)` for a call at
   * module scope (a top-level statement, an object literal's method at the top
   * level, a test file's body).
   */
  name: string;
  /** Repo-relative (posix) path of the file containing the call site. */
  filePath: string;
  /** `Method` when the name is qualified, `Module` at module scope, else `Function`. */
  kind: string;
  /** 1-based line of the (first) call site. */
  line?: number;
  /** `CALLS` for a call / `new` / JSX use, `REFERENCES` for a value use. */
  relation?: 'CALLS' | 'REFERENCES';
  /** 1-based span of the enclosing caller — the statement, at module scope. */
  startLine?: number;
  endLine?: number;
}

/** A declaration found by parsing, for symbols the graph engine did not index. */
export interface TsDeclaration {
  name: string;
  kind: 'Function' | 'Method' | 'Class';
  startLine: number;
  endLine: number;
  exported: boolean;
}

export interface TsResolveOutcome {
  hits: TsCallerHit[];
  /** False when the resolver could not run for this query; see `note`. */
  ran: boolean;
  note?: string;
}

export interface TsResolver {
  /**
   * Direct (depth-1) callers of `symbol`. `filePath` (repo-relative) scopes
   * the declaration lookup to one file; without it every source file declaring
   * that name contributes its references.
   */
  resolve(symbol: string, filePath?: string): Promise<TsResolveOutcome>;
  /**
   * Function/method/class declarations in `filePath` whose span intersects any
   * of the 1-based inclusive line `ranges` — a diff's changed hunks. Covers what
   * a tree-sitter graph can miss (generator functions, `export const f = …`).
   * Empty when the file is not in the source set or the session can't build.
   */
  declarationsIn(filePath: string, ranges: Array<[number, number]>): Promise<TsDeclaration[]>;
  /** Stop the compiler process and remove its temp config. Safe to call repeatedly. */
  close(): Promise<void>;
}

export interface TsResolverOptions {
  /** Repo root (the checkout directory). */
  cwd: string;
  /**
   * Refuse to run above this many source files rather than silently analyze a
   * partial set — a partial reference index would report misses as absences.
   */
  maxFiles?: number;
}

const DEFAULT_MAX_FILES = 6000;

/** Sources the resolver reads: TypeScript and JavaScript, not declaration files. */
export const SOURCE_FILE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  '.git',
  '.next',
  '.turbo',
  '.codegraph',
]);

type Ast = typeof import('typescript-7/unstable/ast');

/** The memoized per-checkout analysis session. */
interface Session {
  ast: Ast;
  api: API;
  snapshot: Snapshot;
  project: Project;
  /** Absolute paths of the program's own sources. */
  files: Set<string>;
  configDir: string;
}

export function createTsResolver(opts: TsResolverOptions): TsResolver {
  const maxFiles = opts.maxFiles ?? DEFAULT_MAX_FILES;
  const cwd = path.resolve(opts.cwd);
  // Memoized as an outcome, not a promise that can reject: a failed session
  // build must yield `ran: false` on every resolve, never a thrown error.
  let session: Promise<Session | { error: string }> | null = null;
  let closed = false;

  const getSession = (): Promise<Session | { error: string }> => {
    if (closed) return Promise.resolve({ error: 'ts resolver closed' });
    if (!session) session = buildSession(cwd, maxFiles);
    return session;
  };

  return {
    async resolve(symbol, filePath) {
      try {
        const s = await getSession();
        if ('error' in s) return { hits: [], ran: false, note: s.error };
        return resolveInSession(s, cwd, symbol, filePath);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { hits: [], ran: false, note: `ts resolver error: ${message}` };
      }
    },
    async declarationsIn(filePath, ranges) {
      try {
        const s = await getSession();
        if ('error' in s) return [];
        const abs = path.resolve(cwd, filePath);
        if (!s.files.has(abs)) return [];
        const sf = s.project.program.getSourceFile(abs);
        return sf ? declarationsInRanges(s.ast, sf, ranges) : [];
      } catch {
        return [];
      }
    },
    async close() {
      closed = true;
      const pending = session;
      session = null;
      if (!pending) return;
      const s = await pending;
      if ('error' in s) return;
      disposeSession(s);
    },
  };
}

async function buildSession(cwd: string, maxFiles: number): Promise<Session | { error: string }> {
  const files = new Set<string>();
  const packageJsons: string[] = [];
  collectSources(cwd, files, packageJsons, maxFiles + 1);
  if (files.size === 0) return { error: 'no TypeScript sources found' };
  if (files.size > maxFiles) {
    return { error: `repo exceeds ${maxFiles} TypeScript files; refusing a partial index` };
  }

  let ast: Ast;
  let sync: typeof import('typescript-7/unstable/sync');
  try {
    [ast, sync] = await Promise.all([
      import('typescript-7/unstable/ast'),
      import('typescript-7/unstable/sync'),
    ]);
  } catch {
    return { error: 'typescript-7 module unavailable' };
  }

  const configDir = mkdtempSync(path.join(tmpdir(), 'tently-tsref-'));
  let api: API | undefined;
  try {
    const configPath = path.join(configDir, 'tsconfig.json');
    writeFileSync(configPath, projectConfig(files, workspacePaths(packageJsons)));
    api = new sync.API({ cwd });
    const snapshot = api.updateSnapshot({ openProjects: [configPath] });
    const project = snapshot.getProject(configPath);
    if (!project) throw new Error('project did not load');
    return { ast, api, snapshot, project, files, configDir };
  } catch (err) {
    try {
      api?.close();
    } catch {
      // the child is already gone
    }
    rmSync(configDir, { recursive: true, force: true });
    const message = err instanceof Error ? err.message : String(err);
    return { error: `typescript compiler did not start: ${message}` };
  }
}

function disposeSession(s: Session): void {
  try {
    s.snapshot.dispose();
    s.api.close();
  } catch {
    // Closing must never fail a review.
  }
  rmSync(s.configDir, { recursive: true, force: true });
}

/**
 * Walk the repo collecting TS/JS sources (skipping build output, vendored dirs
 * and minified bundles) plus every `package.json`, for the workspace path map.
 * Stops early once `cap` files are collected (the caller treats over-cap as a
 * refusal, so the exact overage doesn't matter).
 */
function collectSources(
  dir: string,
  files: Set<string>,
  packageJsons: string[],
  cap: number,
): void {
  if (files.size >= cap) return;
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return; // unreadable dir (permissions, dangling symlink) — skip
  }
  for (const entry of entries) {
    if (files.size >= cap) return;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) collectSources(full, files, packageJsons, cap);
      continue;
    }
    if (!entry.isFile()) continue;
    if (entry.name === 'package.json') {
      packageJsons.push(full);
      continue;
    }
    if (entry.name.endsWith('.d.ts') || /\.min\.[cm]?js$/.test(entry.name)) continue;
    // JavaScript too: the compiler resolves references in plain JS (`allowJs`),
    // ES modules precisely. CommonJS `module.exports` consumers it does not follow.
    if (SOURCE_FILE.test(entry.name)) files.add(full);
  }
}

/**
 * Map workspace package names onto their *source* entry so cross-package
 * references resolve to the same declaration as the definition (dist `.d.ts`
 * would split them). Generic over pnpm/npm/yarn workspaces: any package.json
 * with a `name` and a `src/index.ts(x)` gets `{ name: [src entry], name/*:
 * [src/*] }`. Absolute paths — the config lives outside the checkout.
 */
function workspacePaths(packageJsons: string[]): Record<string, string[]> {
  const paths: Record<string, string[]> = {};
  for (const pkgPath of packageJsons) {
    let name: string | undefined;
    try {
      name = (JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: string }).name;
    } catch {
      continue;
    }
    if (!name) continue;
    const pkgDir = path.dirname(pkgPath);
    for (const entry of ['src/index.ts', 'src/index.tsx']) {
      const abs = path.join(pkgDir, entry);
      try {
        readFileSync(abs, 'utf8');
      } catch {
        continue;
      }
      paths[name] = [abs];
      paths[`${name}/*`] = [path.join(pkgDir, 'src', '*')];
      break;
    }
  }
  return paths;
}

/**
 * The project the compiler loads: exactly the collected files. Bundler
 * resolution accepts both NodeNext-style `./x.js` specifiers and extensionless
 * imports. `strict` is off, no `@types` are pulled in and lib checks are
 * skipped — we are reference-finding, not type-checking.
 */
function projectConfig(files: Set<string>, paths: Record<string, string[]>): string {
  return JSON.stringify({
    compilerOptions: {
      module: 'esnext',
      moduleResolution: 'bundler',
      target: 'es2022',
      jsx: 'react-jsx',
      allowJs: true,
      checkJs: false,
      strict: false,
      noEmit: true,
      skipLibCheck: true,
      types: [],
      paths,
    },
    files: [...files],
  });
}

function resolveInSession(
  s: Session,
  cwd: string,
  symbol: string,
  filePath?: string,
): TsResolveOutcome {
  const { ast, project, files } = s;
  const program = project.program;

  // A qualified query (`Class.method`) is looked up by its final segment.
  const bare = symbol.split('.').at(-1) ?? symbol;

  // Candidate declarations: scoped to `filePath` when given, else every source
  // file whose text mentions the name (cheap prefilter — each AST fetched from
  // the compiler costs a round trip).
  const candidates: Array<{ sf: SourceFile; name: Node }> = [];
  if (filePath && !files.has(path.resolve(cwd, filePath))) {
    return { hits: [], ran: false, note: `target file not in the source set: ${filePath}` };
  }
  const searchFiles = filePath ? [path.resolve(cwd, filePath)] : [...files];
  for (const fileName of searchFiles) {
    if (!filePath && !safeRead(fileName)?.includes(bare)) continue;
    const sf = program.getSourceFile(fileName);
    if (!sf) continue;
    const name = findDeclarationName(ast, sf, bare);
    if (name) candidates.push({ sf, name });
  }
  if (candidates.length === 0) {
    return { hits: [], ran: false, note: `declaration of ${symbol} not found` };
  }

  const seen = new Set<string>();
  const hits: TsCallerHit[] = [];
  for (const { sf, name } of candidates) {
    for (const entry of project.checker.getReferencedSymbolsForNode(name, name.getStart(sf))) {
      for (const handle of entry.references) {
        const ref = handle.resolve();
        const relation = ref ? dependencyKind(ast, ref) : null;
        if (!ref || !relation) continue;
        const refSf = ref.getSourceFile();
        if (refSf.fileName.includes('/node_modules/') || refSf.fileName.includes('/dist/')) {
          continue;
        }
        // A call with no named encloser is at MODULE scope — a top-level
        // statement, or a method of a top-level object literal. Still a caller:
        // it runs when the module loads, or whenever that object is used.
        const caller = enclosingCaller(ast, ref);
        const callerName = caller?.name ?? '(module)';
        const spanNode = caller?.node ?? topLevelStatement(ref);
        const relPath = path.relative(cwd, refSf.fileName).split(path.sep).join('/');
        const lineOf = (pos: number) => refSf.getLineAndCharacterOfPosition(pos).line + 1;
        // Keyed by the ENCLOSER, not its name: one file can hold several
        // same-named callers (three handler objects each with a `parse`).
        const key = `${relPath}::${spanNode.getStart(refSf)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        hits.push({
          name: callerName,
          filePath: relPath,
          kind: caller ? (callerName.includes('.') ? 'Method' : 'Function') : 'Module',
          line: lineOf(ref.getStart(refSf)),
          relation,
          startLine: lineOf(spanNode.getStart(refSf)),
          endLine: lineOf(spanNode.getEnd()),
        });
      }
    }
  }
  hits.sort((a, b) => a.filePath.localeCompare(b.filePath) || (a.line ?? 0) - (b.line ?? 0));
  return { hits, ran: true };
}

function safeRead(fileName: string): string | undefined {
  try {
    return readFileSync(fileName, 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * The declaration NAME node for `symbol` in a source file: top-level
 * functions/classes/initialized variables, plus class methods (queried by
 * their bare name).
 */
function findDeclarationName(ast: Ast, sf: SourceFile, symbol: string): Node | null {
  let found: Node | null = null;
  const visit = (node: Node): void => {
    if (found) return;
    if (
      (ast.isFunctionDeclaration(node) || ast.isClassDeclaration(node)) &&
      node.name?.text === symbol
    ) {
      found = node.name;
      return;
    }
    if (ast.isMethodDeclaration(node) && ast.isIdentifier(node.name) && node.name.text === symbol) {
      found = node.name;
      return;
    }
    if (ast.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (ast.isIdentifier(decl.name) && decl.name.text === symbol) {
          found = decl.name;
          return;
        }
      }
    }
    node.forEachChild(visit);
  };
  sf.forEachChild(visit);
  return found;
}

/**
 * How a reference depends on the declaration: `CALLS` (a call, `new`, a JSX
 * element), `REFERENCES` (any other value use), or null for plumbing — an
 * import/export, a type position, a doc comment, or the name of another
 * declaration (a sibling implementation of the same interface member).
 */
function dependencyKind(ast: Ast, ref: Node): 'CALLS' | 'REFERENCES' | null {
  if (isCallReference(ast, ref)) return 'CALLS';
  const parent = ref.parent;
  if (!parent) return null;
  if (
    (ast.isJsxOpeningElement(parent) || ast.isJsxSelfClosingElement(parent)) &&
    parent.tagName === ref
  ) {
    return 'CALLS';
  }
  if (
    (ast.isMethodDeclaration(parent) ||
      ast.isMethodSignatureDeclaration(parent) ||
      ast.isPropertyDeclaration(parent) ||
      ast.isPropertySignatureDeclaration(parent) ||
      ast.isPropertyAssignment(parent) ||
      ast.isGetAccessorDeclaration(parent) ||
      ast.isSetAccessorDeclaration(parent) ||
      ast.isFunctionDeclaration(parent) ||
      ast.isClassDeclaration(parent) ||
      ast.isVariableDeclaration(parent) ||
      ast.isParameterDeclaration(parent)) &&
    (parent as { name?: Node }).name === ref
  ) {
    return null;
  }
  if (ast.isJsxClosingElement(parent)) return null;
  for (let node: Node | undefined = parent; node; node = node.parent) {
    if (
      ast.isImportDeclaration(node) ||
      ast.isImportClause(node) ||
      ast.isImportSpecifier(node) ||
      ast.isNamespaceImport(node) ||
      ast.isExportDeclaration(node) ||
      ast.isExportSpecifier(node) ||
      ast.isJSDoc(node)
    ) {
      return null;
    }
    if (ast.isExpressionWithTypeArguments(node)) {
      // `class A extends B` depends on B's behaviour; `implements I` does not.
      const clause = node.parent;
      return clause &&
        ast.isHeritageClause(clause) &&
        clause.token === ast.SyntaxKind.ExtendsKeyword &&
        clause.parent &&
        ast.isClassDeclaration(clause.parent)
        ? 'REFERENCES'
        : null;
    }
    if (ast.isTypeNode(node)) return null;
  }
  // CommonJS export plumbing (`module.exports = { f }`, `exports.f = f`) — the
  // counterpart of an ES `export`, not a use.
  const sf = ref.getSourceFile();
  const statement = topLevelStatement(ref);
  if (/^(module\.)?exports\b/.test(sf.text.slice(statement.getStart(sf), statement.getEnd()))) {
    return null;
  }
  return 'REFERENCES';
}

/** True for `f(...)`, `o.f(...)`, and `new C(...)` where the ref is the callee. */
function isCallReference(ast: Ast, ref: Node): boolean {
  const parent = ref.parent;
  if (!parent) return false;
  if (ast.isCallExpression(parent) && parent.expression === ref) return true;
  if (ast.isNewExpression(parent) && parent.expression === ref) return true;
  if (ast.isPropertyAccessExpression(parent) && parent.name === ref) {
    const grand = parent.parent;
    if (ast.isCallExpression(grand) && grand.expression === parent) return true;
    if (ast.isNewExpression(grand) && grand.expression === parent) return true;
  }
  return false;
}

/**
 * Innermost NAMED enclosing callable of a reference. Methods report as
 * `ClassName.method`; anonymous functions (callback arguments) walk up to the
 * next named encloser; module-level calls return null.
 */
function enclosingCaller(ast: Ast, ref: Node): { name: string; node: Node } | null {
  let node: Node | undefined = ref.parent;
  while (node) {
    if (ast.isFunctionDeclaration(node) && node.name) return { name: node.name.text, node };
    if (
      (ast.isMethodDeclaration(node) ||
        ast.isGetAccessorDeclaration(node) ||
        ast.isSetAccessorDeclaration(node)) &&
      (ast.isIdentifier(node.name) || ast.isStringLiteral(node.name))
    ) {
      const cls = classNameOf(ast, node.parent);
      return { name: cls ? `${cls}.${node.name.text}` : node.name.text, node };
    }
    if (ast.isConstructorDeclaration(node)) {
      const cls = classNameOf(ast, node.parent);
      return { name: cls ? `${cls}.constructor` : 'constructor', node };
    }
    if (ast.isArrowFunction(node) || ast.isFunctionExpression(node)) {
      const parent = node.parent;
      if (ast.isVariableDeclaration(parent) && ast.isIdentifier(parent.name)) {
        return { name: parent.name.text, node };
      }
      if (
        ast.isPropertyAssignment(parent) &&
        (ast.isIdentifier(parent.name) || ast.isStringLiteral(parent.name))
      ) {
        return { name: parent.name.text, node };
      }
      if (ast.isPropertyDeclaration(parent) && ast.isIdentifier(parent.name)) {
        const cls = classNameOf(ast, parent.parent);
        return { name: cls ? `${cls}.${parent.name.text}` : parent.name.text, node };
      }
      // Anonymous (e.g. a callback argument): keep walking up.
    }
    node = node.parent;
  }
  return null;
}

/** The top-level statement containing `node` — the span of a module-scope call. */
function topLevelStatement(node: Node): Node {
  let current = node;
  while (current.parent?.parent) current = current.parent;
  return current;
}

/** True when a declaration carries the `export` modifier. */
function isExported(ast: Ast, node: Node): boolean {
  const modifiers = (node as { modifiers?: readonly Node[] }).modifiers;
  return modifiers?.some((m) => m.kind === ast.SyntaxKind.ExportKeyword) ?? false;
}

/**
 * Function-like and class declarations whose span intersects a changed range.
 * Walks top-level statements and class members — the granularity a caller
 * depends on — including generator functions and `export const f = () => …`.
 */
function declarationsInRanges(
  ast: Ast,
  sf: SourceFile,
  ranges: Array<[number, number]>,
): TsDeclaration[] {
  const out: TsDeclaration[] = [];
  const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const push = (name: string, kind: TsDeclaration['kind'], node: Node, exported: boolean) => {
    const startLine = lineOf(node.getStart(sf));
    const endLine = lineOf(node.getEnd());
    if (ranges.some(([a, b]) => startLine <= b && endLine >= a)) {
      out.push({ name, kind, startLine, endLine, exported });
    }
  };
  for (const st of sf.statements) {
    if (ast.isFunctionDeclaration(st) && st.name) {
      push(st.name.text, 'Function', st, isExported(ast, st));
    } else if (ast.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (
          ast.isIdentifier(d.name) &&
          d.initializer &&
          (ast.isArrowFunction(d.initializer) || ast.isFunctionExpression(d.initializer))
        ) {
          push(d.name.text, 'Function', st, isExported(ast, st));
        }
      }
    } else if (ast.isClassDeclaration(st) && st.name) {
      const cls = st.name.text;
      for (const m of st.members) {
        if (
          (ast.isMethodDeclaration(m) || ast.isGetAccessorDeclaration(m)) &&
          ast.isIdentifier(m.name)
        ) {
          push(`${cls}.${m.name.text}`, 'Method', m, isExported(ast, st));
        }
      }
    }
  }
  return out;
}

function classNameOf(ast: Ast, node: Node | undefined): string | undefined {
  if (node && (ast.isClassDeclaration(node) || ast.isClassExpression(node))) {
    return node.name?.text;
  }
  return undefined;
}
